use crate::{
    contracts::{DomainError, ErrorCode},
    error::Result,
    storage, util,
};
use rusqlite::{Connection, OpenFlags, Params, params, types::ValueRef};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    fs::{File, OpenOptions},
    path::{Path, PathBuf},
    sync::Arc,
    time::{Duration, Instant},
};

// 与 MCP 共用维护协议，但不会初始化、迁移或重建数据库。
#[derive(Clone)]
pub(crate) struct ReadStore {
    root: PathBuf,
    _gate: Arc<File>,
}
impl ReadStore {
    pub fn open(root: &Path) -> Result<Option<Self>> {
        match std::fs::metadata(root.join("retenixa.sqlite3")) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(e.into()),
            Ok(meta) if !meta.is_file() => return Err(DomainError::invalid("数据库路径不是文件")),
            Ok(_) => (),
        }
        let gate = OpenOptions::new()
            .read(true)
            .write(true)
            .open(root.join("maintenance.lock"))?;
        gate.try_lock_shared()
            .map_err(|_| DomainError::storage("数据目录正在排他维护"))?;
        let store = Self {
            root: std::fs::canonicalize(root)?,
            _gate: Arc::new(gate),
        };
        store.connect()?;
        Ok(Some(store))
    }
    pub fn connect(&self) -> Result<Connection> {
        let mut conn = Connection::open_with_flags(
            self.root.join("retenixa.sqlite3"),
            OpenFlags::SQLITE_OPEN_READ_ONLY,
        )?;
        conn.busy_timeout(Duration::from_millis(750))?;
        conn.pragma_update(None, "query_only", true)?;
        let start = Instant::now();
        conn.progress_handler(1000, Some(move || start.elapsed() > Duration::from_secs(5)))?;
        conn.execute_batch("BEGIN")?;
        storage::assert_schema(&conn)?;
        Ok(conn)
    }
}

// 保留完整字段；SQL 中的 *_json 列在响应中作为结构化对象提供。
fn rows(conn: &Connection, sql: &str, params: impl Params) -> Result<Vec<Value>> {
    let mut stmt = conn.prepare(sql)?;
    let names: Vec<String> = stmt.column_names().map(|s| s.to_string()).collect();
    let mut cursor = stmt.query(params)?;
    let mut out = Vec::new();
    while let Some(row) = cursor.next()? {
        let mut object = serde_json::Map::new();
        for (i, name) in names.iter().enumerate() {
            let value = match row.get_ref(i)? {
                ValueRef::Null => Value::Null,
                ValueRef::Integer(n) => json!(n),
                ValueRef::Real(n) => json!(n),
                ValueRef::Text(s) => {
                    let text = std::str::from_utf8(s)
                        .map_err(|_| DomainError::storage("数据库文本不是 UTF-8"))?;
                    if name.ends_with("_json") {
                        serde_json::from_str(text)?
                    } else {
                        json!(text)
                    }
                }
                ValueRef::Blob(_) => return Err(DomainError::storage("记忆字段包含非文本数据")),
            };
            object.insert(name.strip_suffix("_json").unwrap_or(name).into(), value);
        }
        out.push(Value::Object(object));
    }
    Ok(out)
}
fn one(conn: &Connection, sql: &str, params: impl Params) -> Result<Value> {
    rows(conn, sql, params)?
        .into_iter()
        .next()
        .ok_or_else(|| DomainError::new(ErrorCode::ReferenceUnavailable, "记录不存在"))
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub(crate) struct ListQuery {
    pub kind: String,
    pub project_id: String,
    pub q: String,
    pub status: String,
    pub workspace_id: String,
    pub parent_id: String,
    pub history: bool,
    pub limit: Option<usize>,
    pub cursor: Option<String>,
}
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Cursor {
    filter: String,
    project: String,
    id: String,
    revision: i64,
}
impl ListQuery {
    fn page(&self) -> Result<(usize, String, Cursor)> {
        let limit = self.limit.unwrap_or(50);
        if !(1..=100).contains(&limit) || self.q.len() > 4096 {
            return Err(DomainError::invalid(
                "每页条数必须为 1–100，关键词不能超过 4096 字节",
            ));
        }
        for id in [&self.project_id, &self.workspace_id, &self.parent_id] {
            if id.len() > 128 {
                return Err(DomainError::invalid("标识符过长"));
            }
        }
        let mut filter = self.clone();
        filter.cursor = None;
        let filter = util::hash(&serde_json::to_string(&filter)?);
        let after = match &self.cursor {
            Some(raw) => {
                let cursor: Cursor = serde_json::from_value(util::decode_cursor(raw)?)?;
                if cursor.filter != filter
                    || cursor.revision < 0
                    || cursor.project.len() > 128
                    || cursor.id.len() > 128
                {
                    return Err(DomainError::invalid("分页游标与当前查询不匹配"));
                }
                cursor
            }
            None => Cursor {
                filter: filter.clone(),
                project: String::new(),
                id: String::new(),
                revision: i64::MAX,
            },
        };
        Ok((limit, filter, after))
    }
}
fn page(mut items: Vec<Value>, limit: usize, filter: String) -> Result<Value> {
    let has_more = items.len() > limit;
    items.truncate(limit);
    let next = if has_more {
        let last = items.last().expect("非空分页");
        Some(util::cursor(&serde_json::to_value(Cursor {
            filter,
            project: last["project_id"].as_str().unwrap_or("").into(),
            id: last
                .get("order_id")
                .unwrap_or(&last["id"])
                .as_str()
                .unwrap_or("")
                .into(),
            revision: last["revision"].as_i64().unwrap_or(0),
        })?)?)
    } else {
        None
    };
    Ok(json!({"items":items,"has_more":has_more,"next_cursor":next}))
}

pub(crate) fn projects(conn: &Connection, query: &ListQuery) -> Result<Value> {
    let (limit, filter, after) = query.page()?;
    let mut items = rows(
        conn,
        "SELECT p.id,p.id AS project_id,0 AS revision,p.created_at,        (SELECT count(*) FROM workspaces w WHERE w.project_id=p.id) AS workspace_count,        (SELECT count(*) FROM tasks t WHERE t.project_id=p.id) AS task_count,        (SELECT max(created_at) FROM checkpoints c WHERE c.project_id=p.id) AS latest_checkpoint_at         FROM projects p WHERE p.id>?1         AND NOT EXISTS(SELECT 1 FROM project_merges m WHERE m.source_project_id=p.id)         AND (?2='' OR instr(lower(p.id),lower(?2))>0 OR EXISTS(        SELECT 1 FROM project_locations l WHERE l.project_id=p.id AND instr(lower(l.identity_key),lower(?2))>0))         ORDER BY p.id LIMIT ?3",
        params![after.id, query.q, (limit + 1) as i64],
    )?;
    for item in &mut items {
        add_locations(conn, item)?;
    }
    page(items, limit, filter)
}
fn add_locations(conn: &Connection, item: &mut Value) -> Result<()> {
    let locations = rows(
        conn,
        "SELECT identity_key FROM project_locations WHERE project_id=?1 ORDER BY CASE WHEN identity_key LIKE 'git:%' THEN 0 ELSE 1 END,identity_key",
        params![item["id"].as_str()],
    )?;
    let location = locations
        .first()
        .and_then(|v| v["identity_key"].as_str())
        .unwrap_or("");
    let path = location
        .strip_prefix("git:")
        .or_else(|| location.strip_prefix("path:"))
        .unwrap_or(location)
        .replace('\\', "/");
    // 项目身份使用 Windows 扩展长度路径，显示时去掉 //?/ 前缀。
    let path = path.strip_prefix("//?/").unwrap_or(&path);
    let path = path.trim_end_matches('/');
    let path = path.strip_suffix("/.git").unwrap_or(path);
    let name = path.rsplit('/').find(|s| !s.is_empty()).unwrap_or("");
    item["name"] = json!(if name.is_empty() {
        item["id"].as_str().unwrap_or("")
    } else {
        name
    });
    item["location"] = json!(path);
    item["locations"] = json!(locations);
    Ok(())
}
pub(crate) fn project(conn: &Connection, id: &str) -> Result<Value> {
    let mut item = one(
        conn,
        "SELECT id,created_at FROM projects WHERE id=?1",
        params![id],
    )?;
    add_locations(conn, &mut item)?;
    item["workspaces"] = json!(rows(
        conn,
        "SELECT id,root,identity_key FROM workspaces WHERE project_id=?1 ORDER BY root,id",
        params![id]
    )?);
    // project-merge 保留来源项目的空壳；直接访问时给出合并去向。
    item["merged_into"] = json!(rows(
        conn,
        "SELECT target_project_id,merged_at FROM project_merges WHERE source_project_id=?1 ORDER BY merged_at DESC LIMIT 1",
        params![id]
    )?
    .into_iter()
    .next());
    item["task_statuses"] = json!(rows(
        conn,
        "SELECT status,count(*) AS count FROM tasks WHERE project_id=?1 GROUP BY status ORDER BY status",
        params![id]
    )?);
    Ok(item)
}

pub(crate) fn records(conn: &Connection, query: &ListQuery) -> Result<Value> {
    let (limit, filter, after) = query.page()?;
    let base = match query.kind.as_str() {
        "tasks" => {
            "SELECT t.project_id,t.id,0 AS revision,t.goal AS title,t.scope AS preview,t.status,t.workspace_id,'' AS parent_id,            (SELECT max(c.created_at) FROM checkpoints c WHERE c.project_id=t.project_id AND c.task_id=t.id) AS saved_at,            t.goal||' '||t.scope AS search_text FROM tasks t"
        }
        "checkpoints" => {
            "SELECT c.project_id,c.id,c.sequence AS revision,coalesce(json_extract(c.snapshot_json,'$.goal'),'检查点') AS title,            coalesce(json_extract(c.snapshot_json,'$.stage'),'') AS preview,coalesce(json_extract(c.snapshot_json,'$.stage'),'') AS status,            coalesce(json_extract(c.snapshot_json,'$.workspace.workspace_id'),'') AS workspace_id,c.task_id AS parent_id,c.created_at AS saved_at,            coalesce((SELECT group_concat(atom,' ') FROM json_tree(c.snapshot_json) WHERE atom IS NOT NULL),'')||' '||coalesce((SELECT group_concat(atom,' ') FROM json_tree(c.service_observation_json) WHERE atom IS NOT NULL),'') AS search_text FROM checkpoints c"
        }
        "knowledge" => {
            "SELECT k.project_id,k.id,v.revision,k.key AS title,coalesce(v.claim,'正文已清除') AS preview,v.status,            coalesce(json_extract(k.scope_json,'$.workspace_id'),'') AS workspace_id,k.id AS parent_id,v.created_at AS saved_at,            k.key||' '||coalesce((SELECT group_concat(atom,' ') FROM json_tree(k.scope_json) WHERE atom IS NOT NULL),'')||' '||coalesce(v.claim,'')||' '||coalesce((SELECT group_concat(atom,' ') FROM json_tree(v.metadata_json) WHERE atom IS NOT NULL),'') AS search_text             FROM knowledge k JOIN knowledge_revisions v ON v.project_id=k.project_id AND v.id=k.id             WHERE (?10 OR v.revision=k.current_revision)"
        }
        "evidence" => {
            "SELECT e.project_id,e.id,e.revision,coalesce(json_extract(e.source_json,'$.source'),e.id) AS title,            coalesce(e.observation,'正文已清除') AS preview,CASE WHEN e.observation IS NULL THEN 'purged' ELSE 'available' END AS status,            '' AS workspace_id,e.id AS parent_id,NULL AS saved_at,coalesce((SELECT group_concat(atom,' ') FROM json_tree(e.source_json) WHERE atom IS NOT NULL),'')||' '||coalesce(e.observation,'') AS search_text FROM evidence e"
        }
        _ => return Err(DomainError::invalid("未知记录类型")),
    };
    if (!query.status.is_empty()
        && !matches!(query.kind.as_str(), "tasks" | "knowledge" | "evidence"))
        || (!query.workspace_id.is_empty() && query.kind == "evidence")
    {
        return Err(DomainError::invalid("该记录类型不支持此筛选"));
    }
    let sql = format!(
        "WITH source AS ({base}), records AS (SELECT *,CASE WHEN ?5<>'' THEN parent_id ELSE id END AS order_id FROM source) SELECT project_id,id,revision,order_id,title,substr(preview,1,240) AS preview,status,workspace_id,parent_id,saved_at FROM records         WHERE (?1='' OR project_id=?1) AND (?2='' OR instr(lower(search_text),lower(?2))>0)         AND (?3='' OR status=?3) AND (?4='' OR workspace_id=?4) AND (?5='' OR parent_id=?5)         AND (project_id>?6 OR (project_id=?6 AND order_id>?7) OR (project_id=?6 AND order_id=?7 AND revision<?8))         AND (?10 OR 1) ORDER BY project_id,order_id,revision DESC LIMIT ?9"
    );
    let items = rows(
        conn,
        &sql,
        params![
            query.project_id,
            query.q,
            query.status,
            query.workspace_id,
            query.parent_id,
            after.project,
            after.id,
            after.revision,
            (limit + 1) as i64,
            query.history
        ],
    )?;
    page(items, limit, filter)
}

pub(crate) fn detail(
    conn: &Connection,
    project: &str,
    kind: &str,
    id: &str,
    revision: Option<i64>,
) -> Result<Value> {
    if project.is_empty()
        || project.len() > 128
        || id.is_empty()
        || id.len() > 128
        || revision.is_some_and(|v| v < 1)
    {
        return Err(DomainError::invalid("项目、记录或版本参数无效"));
    }
    let mut item = match kind {
        "tasks" => one(
            conn,
            "SELECT * FROM tasks WHERE project_id=?1 AND id=?2",
            params![project, id],
        )?,
        "checkpoints" => one(
            conn,
            "SELECT * FROM checkpoints WHERE project_id=?1 AND id=?2",
            params![project, id],
        )?,
        "knowledge" => one(
            conn,
            "SELECT k.project_id,k.id,k.key,k.scope_json,k.current_revision,k.status AS current_status,v.revision,v.claim,v.status,v.content_hash,v.metadata_json,v.created_at             FROM knowledge k JOIN knowledge_revisions v ON k.project_id=v.project_id AND k.id=v.id AND v.revision=coalesce(?3,k.current_revision)             WHERE k.project_id=?1 AND k.id=?2",
            params![project, id, revision],
        )?,
        "evidence" => one(
            conn,
            "SELECT * FROM evidence WHERE project_id=?1 AND id=?2 AND revision=coalesce(?3,(SELECT max(revision) FROM evidence WHERE project_id=?1 AND id=?2))",
            params![project, id, revision],
        )?,
        _ => return Err(DomainError::invalid("未知记录类型")),
    };
    item["kind"] = json!(kind);
    if kind == "knowledge" || kind == "evidence" {
        let field = if kind == "knowledge" {
            "claim"
        } else {
            "observation"
        };
        item["availability"] = json!(if item[field].is_null() {
            "purged"
        } else {
            "available"
        });
        if kind == "knowledge"
            && let Some(text) = item["claim"].as_str()
            && util::hash(text) != item["content_hash"].as_str().unwrap_or("")
        {
            item["availability"] = json!("unknown");
        }
    }
    if kind == "checkpoints" {
        item["knowledge_refs"] = json!(knowledge_refs(conn, project, id)?);
        item["evidence_refs"] = json!(evidence_refs(conn, project, id)?);
        let task = one(
            conn,
            "SELECT revision,owner_workflow_id,ownership_epoch FROM tasks WHERE project_id=?1 AND id=?2",
            params![project, item["task_id"].as_str()],
        )?;
        item["task_change"] = json!(if task["owner_workflow_id"] != item["owner_workflow_id"]
            || task["ownership_epoch"] != item["ownership_epoch"]
        {
            "ownership_changed"
        } else if task["revision"] != item["task_revision"] {
            "changed"
        } else {
            "unchanged"
        });
        item["current_task"] = task;
    }
    Ok(item)
}
fn knowledge_refs(conn: &Connection, project: &str, checkpoint: &str) -> Result<Vec<Value>> {
    let mut refs = rows(
        conn,
        "SELECT r.object_id,r.revision,r.ref_json,v.claim,v.content_hash,v.status AS saved_status,k.current_revision,k.status AS current_status         FROM checkpoint_knowledge_refs r LEFT JOIN knowledge_revisions v ON v.project_id=r.project_id AND v.id=r.object_id AND v.revision=r.revision         LEFT JOIN knowledge k ON k.project_id=r.project_id AND k.id=r.object_id WHERE r.project_id=?1 AND r.checkpoint_id=?2 ORDER BY r.object_id,r.revision",
        params![project, checkpoint],
    )?;
    for r in &mut refs {
        let state = if r["content_hash"].is_null() {
            "missing"
        } else if r["claim"].is_null() {
            "purged"
        } else {
            let hash = r["content_hash"].as_str().unwrap_or("");
            if util::hash(r["claim"].as_str().unwrap_or("")) != hash
                || r["ref"]["content_sha256"]
                    .as_str()
                    .is_some_and(|expected| expected != hash)
            {
                "unknown"
            } else {
                "available"
            }
        };
        r["availability"] = json!(state);
        r["current_change"] = json!(match r["current_status"].as_str() {
            Some("retracted") => "retracted",
            Some("disputed") => "disputed",
            None => "missing",
            _ if r["revision"] != r["current_revision"] => "changed",
            _ => "unchanged",
        });
        // 列表只给引用元数据，完整正文通过精确版本详情读取。
        r.as_object_mut().unwrap().remove("claim");
    }
    Ok(refs)
}
fn evidence_refs(conn: &Connection, project: &str, checkpoint: &str) -> Result<Vec<Value>> {
    let mut refs = rows(
        conn,
        "SELECT r.object_id,r.revision,r.ref_json,e.content_hash,e.observation IS NULL AS purged         FROM checkpoint_evidence_refs r LEFT JOIN evidence e ON e.project_id=r.project_id AND e.id=r.object_id AND e.revision=r.revision         WHERE r.project_id=?1 AND r.checkpoint_id=?2 ORDER BY r.object_id,r.revision",
        params![project, checkpoint],
    )?;
    for r in &mut refs {
        r["availability"] = json!(if r["content_hash"].is_null() {
            "missing"
        } else if r["content_hash"] != r["ref"]["content_sha256"] {
            "unknown"
        } else if r["purged"] == json!(1) {
            "purged"
        } else {
            "available"
        });
        r.as_object_mut().unwrap().remove("purged");
    }
    Ok(refs)
}
