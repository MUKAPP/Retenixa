use crate::{
    contracts::{DomainError, ErrorCode},
    error::Result,
    storage, util,
};
use rusqlite::{
    Connection, OpenFlags, OptionalExtension, Params, functions::FunctionFlags, params,
    types::ValueRef,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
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
        Ok(Some(store))
    }
    pub fn connect(&self) -> Result<Connection> {
        let mut conn = Connection::open_with_flags(
            self.root.join("retenixa.sqlite3"),
            OpenFlags::SQLITE_OPEN_READ_ONLY,
        )?;
        conn.busy_timeout(Duration::from_millis(750))?;
        conn.pragma_update(None, "query_only", true)?;
        conn.create_scalar_function(
            "utc_sort_key",
            1,
            FunctionFlags::SQLITE_UTF8 | FunctionFlags::SQLITE_DETERMINISTIC,
            |ctx| {
                let raw: Option<String> = ctx.get(0)?;
                raw.map(|raw| {
                    chrono::DateTime::parse_from_rfc3339(&raw)
                        .map(|time| {
                            let seconds = time
                                .with_timezone(&chrono::Utc)
                                .to_rfc3339_opts(chrono::SecondsFormat::Secs, true);
                            // Chrono truncates beyond nanoseconds. Preserve the original exact
                            // decimal and use a terminator below '0', so .1 sorts before .11.
                            let fraction = raw
                                .get(19..)
                                .and_then(|s| s.strip_prefix('.'))
                                .and_then(|s| s.split(|c: char| !c.is_ascii_digit()).next())
                                .unwrap_or("")
                                .trim_end_matches('0');
                            format!("{}.{fraction}/", seconds.trim_end_matches('Z'))
                        })
                        .map_err(|e| rusqlite::Error::UserFunctionError(Box::new(e)))
                })
                .transpose()
            },
        )?;
        conn.create_scalar_function(
            "bounded_text",
            3,
            FunctionFlags::SQLITE_UTF8 | FunctionFlags::SQLITE_DETERMINISTIC,
            |ctx| {
                let raw = ctx
                    .get_raw(0)
                    .as_str()
                    .map_err(|e| rusqlite::Error::UserFunctionError(Box::new(e)))?;
                let start: i64 = ctx.get(1)?;
                let count: i64 = ctx.get(2)?;
                Ok(raw
                    .chars()
                    .skip(start.saturating_sub(1).max(0) as usize)
                    .take(count.clamp(0, 4256) as usize)
                    .collect::<String>())
            },
        )?;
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
    pub sort: String,
    pub limit: Option<usize>,
    pub cursor: Option<String>,
}
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Cursor {
    filter: String,
    saved_at: String,
    project: String,
    id: String,
    revision: i64,
}
impl ListQuery {
    fn normalized_sort(&self) -> Result<&'static str> {
        match self.sort.as_str() {
            "" | "recent" => Ok("recent"),
            "id" => Ok("id"),
            _ => Err(DomainError::invalid("未知排序方式")),
        }
    }
    fn page(&self) -> Result<(usize, String, Option<Cursor>)> {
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
        let sort = self.normalized_sort()?;
        let mut filter = self.clone();
        filter.sort = sort.into();
        filter.cursor = None;
        let filter = util::hash(format!("readstore-v4:{}", serde_json::to_string(&filter)?));
        let after = match &self.cursor {
            Some(raw) => {
                let cursor: Cursor = serde_json::from_value(util::decode_cursor(raw)?)?;
                if cursor.filter != filter
                    || cursor.revision < 0
                    || cursor.saved_at.len() > 64
                    || cursor.project.len() > 128
                    || cursor.id.len() > 128
                {
                    return Err(DomainError::invalid("分页游标与当前查询不匹配"));
                }
                Some(cursor)
            }
            None => None,
        };
        Ok((limit, filter, after))
    }
}
fn page(mut items: Vec<Value>, limit: usize, filter: String, cursor_time: bool) -> Result<Value> {
    let has_more = items.len() > limit;
    items.truncate(limit);
    let next = if has_more {
        let last = items.last().expect("非空分页");
        Some(util::cursor(&serde_json::to_value(Cursor {
            filter,
            saved_at: if cursor_time {
                last["sort_at"].as_str().unwrap_or("").into()
            } else {
                String::new()
            },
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
    for item in &mut items {
        if let Some(map) = item.as_object_mut() {
            map.remove("sort_at");
            map.remove("match_source");
        }
    }
    Ok(json!({"items": items, "has_more": has_more, "next_cursor": next}))
}

fn clean_fs_path(raw: &str) -> String {
    let normalized = raw.replace('\\', "/");
    let stripped = if let Some(unc) = normalized.strip_prefix("//?/UNC/") {
        format!("//{unc}")
    } else {
        normalized
            .strip_prefix("//?/")
            .unwrap_or(&normalized)
            .to_owned()
    };
    let trimmed = stripped.trim_end_matches('/');
    if trimmed.len() == 2 && trimmed.ends_with(':') {
        format!("{trimmed}/")
    } else {
        trimmed.to_owned()
    }
}
fn clean_location_key(identity_key: &str) -> (&'static str, String) {
    if let Some(raw) = identity_key.strip_prefix("git:") {
        let cleaned = clean_fs_path(raw);
        let repo = cleaned.strip_suffix("/.git").unwrap_or(&cleaned);
        ("git", repo.to_owned())
    } else if let Some(raw) = identity_key.strip_prefix("path:") {
        ("path", clean_fs_path(raw))
    } else {
        ("other", clean_fs_path(identity_key))
    }
}
fn project_name_from_path(path: &str, fallback: &str) -> String {
    for marker in ["/.agents/worktrees/", "/worktrees/"] {
        if let Some((repo, wt)) = path.rsplit_once(marker) {
            let repo_name = repo.rsplit('/').find(|s| !s.is_empty()).unwrap_or("");
            let wt_name = wt.split('/').find(|s| !s.is_empty()).unwrap_or("");
            if !repo_name.is_empty() && !wt_name.is_empty() {
                return format!("{repo_name} / {wt_name}");
            }
        }
    }
    let name = path.rsplit('/').find(|s| !s.is_empty()).unwrap_or("");
    if name.is_empty() {
        fallback.to_owned()
    } else {
        name.to_owned()
    }
}
fn strip_path_prefix<'a>(path: &'a str, prefix: &str) -> Option<&'a str> {
    if prefix.is_empty() || path.len() < prefix.len() || !path.is_char_boundary(prefix.len()) {
        return None;
    }
    let (head, tail) = path.split_at(prefix.len());
    if !(if cfg!(windows) {
        head.eq_ignore_ascii_case(prefix)
    } else {
        head == prefix
    }) {
        return None;
    }
    if tail.is_empty() {
        Some("")
    } else {
        tail.strip_prefix('/')
    }
}
fn workspace_label(display_root: &str, project_location: &str, project_name: &str) -> String {
    if let Some(rel) = strip_path_prefix(display_root, project_location) {
        if rel.is_empty() {
            return format!("{project_name}（主工作区）");
        }
        if let Some(wt) = rel
            .strip_prefix(".agents/worktrees/")
            .or_else(|| rel.strip_prefix("worktrees/"))
            && !wt.is_empty()
        {
            return format!("worktree / {wt}");
        }
        return rel.to_owned();
    }
    let parts: Vec<&str> = display_root.split('/').filter(|s| !s.is_empty()).collect();
    if parts.len() >= 2 {
        format!("{}/{}", parts[parts.len() - 2], parts[parts.len() - 1])
    } else {
        display_root.to_owned()
    }
}

pub(crate) fn summary(conn: &Connection) -> Result<Value> {
    let counts = one(
        conn,
        "SELECT
            (SELECT count(*) FROM projects p WHERE NOT EXISTS(SELECT 1 FROM project_merges m WHERE m.source_project_id = p.id)) AS projects,
            (SELECT count(*) FROM tasks) AS tasks,
            (SELECT count(*) FROM checkpoints) AS checkpoints,
            (SELECT count(*) FROM knowledge) AS knowledge,
            (SELECT count(*) FROM evidence) AS evidence",
        [],
    )?;
    let task_statuses = rows(
        conn,
        "SELECT status,count(*) AS count FROM tasks GROUP BY status ORDER BY status",
        [],
    )?;
    Ok(json!({
        "counts": counts,
        "task_statuses": task_statuses,
    }))
}

pub(crate) fn projects(conn: &Connection, query: &ListQuery) -> Result<Value> {
    let (limit, filter, after) = query.page()?;
    let (has_cursor, after_at, after_id) = match &after {
        Some(c) => (1_i64, c.saved_at.as_str(), c.id.as_str()),
        None => (0_i64, "", ""),
    };
    let mut items = rows(
        conn,
        "WITH proj AS (
            SELECT
                p.id,
                p.id AS project_id,
                0 AS revision,
                p.created_at,
                (SELECT max(created_at) FROM checkpoints c WHERE c.project_id = p.id) AS latest_checkpoint_at
            FROM projects p
            WHERE NOT EXISTS(SELECT 1 FROM project_merges m WHERE m.source_project_id = p.id)
              AND (
                  ?1 = ''
                  OR instr(lower(p.id), lower(?1)) > 0
                  OR EXISTS(
                      SELECT 1 FROM project_locations l
                      WHERE l.project_id = p.id
                        AND instr(lower(replace(l.identity_key, char(92), '/')), lower(replace(?1, char(92), '/'))) > 0
                  )
              )
        ),
        ordered AS (
            SELECT
                *,
                CASE
                    WHEN latest_checkpoint_at IS NOT NULL AND latest_checkpoint_at > created_at
                    THEN latest_checkpoint_at
                    ELSE created_at
                END AS sort_at
            FROM proj
        ), selected AS MATERIALIZED (
            SELECT * FROM ordered
            WHERE (?2 = 0 OR sort_at < ?3 OR (sort_at = ?3 AND id > ?4))
            ORDER BY sort_at DESC, id ASC
            LIMIT ?5
        )
        SELECT selected.*,
            (SELECT count(*) FROM workspaces w WHERE w.project_id=selected.id) AS workspace_count,
            (SELECT count(*) FROM tasks t WHERE t.project_id=selected.id) AS task_count
        FROM selected ORDER BY sort_at DESC, id ASC",
        params![query.q, has_cursor, after_at, after_id, (limit + 1) as i64],
    )?;
    let ids: Vec<&str> = items
        .iter()
        .filter_map(|item| item["id"].as_str())
        .collect();
    let locations = rows(
        conn,
        "SELECT project_id,identity_key FROM project_locations WHERE project_id IN (SELECT value FROM json_each(?1)) ORDER BY project_id,CASE WHEN identity_key LIKE 'git:%' THEN 0 ELSE 1 END,identity_key",
        [serde_json::to_string(&ids)?],
    )?;
    let mut by_project: HashMap<String, Vec<Value>> = HashMap::new();
    for mut location in locations {
        let id = location["project_id"].as_str().unwrap_or("").to_owned();
        location.as_object_mut().unwrap().remove("project_id");
        by_project.entry(id).or_default().push(location);
    }
    for item in &mut items {
        let locations = by_project
            .remove(item["id"].as_str().unwrap_or(""))
            .unwrap_or_default();
        set_locations(item, locations);
    }
    page(items, limit, filter, true)
}
fn add_locations(conn: &Connection, item: &mut Value) -> Result<()> {
    let locations = rows(
        conn,
        "SELECT identity_key FROM project_locations WHERE project_id=?1 ORDER BY CASE WHEN identity_key LIKE 'git:%' THEN 0 ELSE 1 END,identity_key",
        params![item["id"].as_str()],
    )?;
    set_locations(item, locations);
    Ok(())
}
fn set_locations(item: &mut Value, mut locations: Vec<Value>) {
    for loc in &mut locations {
        let key = loc["identity_key"].as_str().unwrap_or("");
        let (kind, path) = clean_location_key(key);
        loc["kind"] = json!(kind);
        loc["path"] = json!(path);
    }
    let path = locations
        .first()
        .and_then(|v| v["path"].as_str())
        .unwrap_or("")
        .to_owned();
    let fallback = item["id"].as_str().unwrap_or("");
    item["name"] = json!(project_name_from_path(&path, fallback));
    item["location"] = json!(path);
    item["locations"] = json!(locations);
}
pub(crate) fn project(conn: &Connection, id: &str) -> Result<Value> {
    let mut item = one(
        conn,
        "SELECT id,created_at FROM projects WHERE id=?1",
        params![id],
    )?;
    add_locations(conn, &mut item)?;
    let project_location = item["location"].as_str().unwrap_or("").to_owned();
    let project_name = item["name"].as_str().unwrap_or("").to_owned();
    let mut workspaces = rows(
        conn,
        "SELECT id,root,identity_key FROM workspaces WHERE project_id=?1 ORDER BY root,id",
        params![id],
    )?;
    for ws in &mut workspaces {
        let display_root = clean_fs_path(ws["root"].as_str().unwrap_or(""));
        let label = workspace_label(&display_root, &project_location, &project_name);
        ws["display_root"] = json!(display_root);
        ws["label"] = json!(label);
    }
    item["workspaces"] = json!(workspaces);
    // project-merge 保留来源项目的空壳；直接访问时给出合并去向。
    item["merged_into"] = json!(
        rows(
            conn,
            "SELECT target_project_id,merged_at FROM project_merges WHERE source_project_id=?1 ORDER BY merged_at DESC LIMIT 1",
            params![id]
        )?
        .into_iter()
        .next()
    );
    item["task_statuses"] = json!(rows(
        conn,
        "SELECT status,count(*) AS count FROM tasks WHERE project_id=?1 GROUP BY status ORDER BY status",
        params![id]
    )?);
    item["counts"] = one(
        conn,
        "SELECT
            (SELECT count(*) FROM tasks WHERE project_id=?1) AS tasks,
            (SELECT count(*) FROM checkpoints WHERE project_id=?1) AS checkpoints,
            (SELECT count(*) FROM knowledge WHERE project_id=?1) AS knowledge,
            (SELECT count(*) FROM evidence WHERE project_id=?1) AS evidence",
        params![id],
    )?;
    Ok(item)
}

fn collapse_ws(text: &str) -> String {
    let mut out = String::with_capacity(text.len().min(512));
    let mut prev_space = true;
    for ch in text.chars() {
        if ch.is_whitespace() {
            if !prev_space {
                out.push(' ');
                prev_space = true;
            }
        } else {
            out.push(ch);
            prev_space = false;
        }
    }
    if out.ends_with(' ') {
        out.pop();
    }
    out
}
fn find_ascii_ci(haystack: &str, needle: &str) -> Option<(usize, usize)> {
    if needle.is_empty() || needle.len() > haystack.len() {
        return None;
    }
    let hay = haystack.as_bytes();
    let ndl = needle.as_bytes();
    for (idx, _) in haystack.char_indices() {
        let end = idx + ndl.len();
        if end > hay.len() {
            break;
        }
        if haystack.is_char_boundary(end) && hay[idx..end].eq_ignore_ascii_case(ndl) {
            return Some((idx, end));
        }
    }
    None
}
fn truncate_chars(text: &str, max_chars: usize) -> String {
    let mut iter = text.chars();
    let mut out = String::new();
    for _ in 0..max_chars {
        match iter.next() {
            Some(ch) => out.push(ch),
            None => return out,
        }
    }
    if iter.next().is_some() {
        out.push('…');
    }
    out
}
fn snippet_around(
    text: &str,
    needle: &str,
    before_chars: usize,
    total_chars: usize,
) -> Option<String> {
    let clean = collapse_ws(text);
    let (target, start_byte, end_byte) = if let Some((s, e)) = find_ascii_ci(text, needle) {
        (text, s, e)
    } else if let Some((s, e)) = find_ascii_ci(&clean, needle) {
        (clean.as_str(), s, e)
    } else {
        return None;
    };
    let chars: Vec<char> = target.chars().collect();
    if chars.len() <= total_chars {
        return Some(target.to_owned());
    }
    let match_start = target[..start_byte].chars().count();
    let match_end = target[..end_byte].chars().count();
    let mut win_start = match_start.saturating_sub(before_chars);
    let mut win_end = (win_start + total_chars).min(chars.len());
    if win_end < match_end {
        win_end = match_end.min(match_start + total_chars).min(chars.len());
    }
    if win_end - win_start < total_chars && win_start > 0 {
        win_start = win_end.saturating_sub(total_chars);
    }
    let mut out = String::new();
    if win_start > 0 {
        out.push('…');
    }
    out.extend(&chars[win_start..win_end]);
    if win_end < chars.len() {
        out.push('…');
    }
    Some(out)
}
fn apply_search_snippets(items: &mut [Value], query: &str) {
    let snippet_chars = 200.max(query.chars().count() + 96);
    for item in items {
        let title = item["title"].as_str().unwrap_or("");
        let preview = item["preview"].as_str().unwrap_or("");
        let match_source = item["match_source"].as_str().unwrap_or("");
        let next_preview = if let Some(s) = snippet_around(preview, query, 48, snippet_chars) {
            s
        } else if find_ascii_ci(title, query).is_some() {
            truncate_chars(&collapse_ws(preview), 200)
        } else if let Some(s) = snippet_around(match_source, query, 48, snippet_chars) {
            s
        } else {
            truncate_chars(&collapse_ws(preview), 200)
        };
        item["preview"] = json!(next_preview);
    }
}

pub(crate) fn records(conn: &Connection, query: &ListQuery) -> Result<Value> {
    let (limit, filter, after) = query.page()?;
    let sort = query.normalized_sort()?;
    if (!query.status.is_empty()
        && !matches!(query.kind.as_str(), "tasks" | "knowledge" | "evidence"))
        || (!query.workspace_id.is_empty() && query.kind == "evidence")
    {
        return Err(DomainError::invalid("该记录类型不支持此筛选"));
    }
    let searching = !query.q.is_empty();
    let base = match query.kind.as_str() {
        "tasks" => {
            if searching {
                "SELECT t.project_id,t.id,0 AS revision,t.goal AS title,t.scope AS preview,t.status,t.workspace_id,'' AS parent_id,\
                (SELECT c.created_at FROM checkpoints c WHERE c.project_id=t.project_id AND c.task_id=t.id ORDER BY c.created_at DESC LIMIT 1) AS saved_at,\
                t.goal||' '||t.scope AS search_text FROM tasks t"
            } else {
                "SELECT t.project_id,t.id,0 AS revision,t.goal AS title,substr(t.scope,1,240) AS preview,t.status,t.workspace_id,'' AS parent_id,\
                (SELECT c.created_at FROM checkpoints c WHERE c.project_id=t.project_id AND c.task_id=t.id ORDER BY c.created_at DESC LIMIT 1) AS saved_at,\
                '' AS search_text FROM tasks t"
            }
        }
        "checkpoints" => {
            if searching {
                "SELECT c.project_id,c.id,c.sequence AS revision,coalesce(json_extract(c.snapshot_json,'$.goal'),'检查点') AS title,\
                CASE \
                    WHEN coalesce(json_extract(c.snapshot_json,'$.next_steps[0]'),'')<>'' THEN '下一步：'||json_extract(c.snapshot_json,'$.next_steps[0]') \
                    WHEN coalesce(json_extract(c.snapshot_json,'$.progress[#-1].description'),'')<>'' THEN '进展：'||json_extract(c.snapshot_json,'$.progress[#-1].description') \
                    WHEN coalesce(json_extract(c.snapshot_json,'$.blockers[0]'),'')<>'' THEN '阻碍：'||json_extract(c.snapshot_json,'$.blockers[0]') \
                    ELSE coalesce(json_extract(c.snapshot_json,'$.scope'),'') \
                END AS preview,\
                coalesce(json_extract(c.snapshot_json,'$.stage'),'') AS status,\
                coalesce(json_extract(c.snapshot_json,'$.workspace.workspace_id'),'') AS workspace_id,c.task_id AS parent_id,c.created_at AS saved_at,\
                coalesce((SELECT group_concat(atom,' ') FROM json_tree(c.snapshot_json) WHERE atom IS NOT NULL),'')||' '||coalesce((SELECT group_concat(atom,' ') FROM json_tree(c.service_observation_json) WHERE atom IS NOT NULL),'') AS search_text \
                FROM checkpoints c"
            } else {
                "SELECT c.project_id,c.id,c.sequence AS revision,coalesce(json_extract(c.snapshot_json,'$.goal'),'检查点') AS title,\
                substr(CASE \
                    WHEN coalesce(json_extract(c.snapshot_json,'$.next_steps[0]'),'')<>'' THEN '下一步：'||json_extract(c.snapshot_json,'$.next_steps[0]') \
                    WHEN coalesce(json_extract(c.snapshot_json,'$.progress[#-1].description'),'')<>'' THEN '进展：'||json_extract(c.snapshot_json,'$.progress[#-1].description') \
                    WHEN coalesce(json_extract(c.snapshot_json,'$.blockers[0]'),'')<>'' THEN '阻碍：'||json_extract(c.snapshot_json,'$.blockers[0]') \
                    ELSE coalesce(json_extract(c.snapshot_json,'$.scope'),'') \
                END,1,240) AS preview,\
                coalesce(json_extract(c.snapshot_json,'$.stage'),'') AS status,\
                coalesce(json_extract(c.snapshot_json,'$.workspace.workspace_id'),'') AS workspace_id,c.task_id AS parent_id,c.created_at AS saved_at,\
                '' AS search_text FROM checkpoints c"
            }
        }
        "knowledge" => {
            if searching {
                if query.history {
                    "SELECT k.project_id,k.id,v.revision,k.key AS title,coalesce(v.claim,'正文已清除') AS preview,v.status,\
                    coalesce(json_extract(k.scope_json,'$.workspace_id'),'') AS workspace_id,k.id AS parent_id,v.created_at AS saved_at,\
                    k.key||' '||coalesce((SELECT group_concat(atom,' ') FROM json_tree(k.scope_json) WHERE atom IS NOT NULL),'')||' '||coalesce(v.claim,'')||' '||coalesce((SELECT group_concat(atom,' ') FROM json_tree(v.metadata_json) WHERE atom IS NOT NULL),'') AS search_text \
                    FROM knowledge k JOIN knowledge_revisions v ON v.project_id=k.project_id AND v.id=k.id"
                } else {
                    "SELECT k.project_id,k.id,v.revision,k.key AS title,coalesce(v.claim,'正文已清除') AS preview,v.status,\
                    coalesce(json_extract(k.scope_json,'$.workspace_id'),'') AS workspace_id,k.id AS parent_id,v.created_at AS saved_at,\
                    k.key||' '||coalesce((SELECT group_concat(atom,' ') FROM json_tree(k.scope_json) WHERE atom IS NOT NULL),'')||' '||coalesce(v.claim,'')||' '||coalesce((SELECT group_concat(atom,' ') FROM json_tree(v.metadata_json) WHERE atom IS NOT NULL),'') AS search_text \
                    FROM knowledge k JOIN knowledge_revisions v ON v.project_id=k.project_id AND v.id=k.id AND v.revision=k.current_revision"
                }
            } else if query.history {
                "SELECT k.project_id,k.id,v.revision,k.key AS title,substr(coalesce(v.claim,'正文已清除'),1,240) AS preview,v.status,\
                coalesce(json_extract(k.scope_json,'$.workspace_id'),'') AS workspace_id,k.id AS parent_id,v.created_at AS saved_at,\
                '' AS search_text \
                FROM knowledge k JOIN knowledge_revisions v ON v.project_id=k.project_id AND v.id=k.id"
            } else {
                "SELECT k.project_id,k.id,v.revision,k.key AS title,substr(coalesce(v.claim,'正文已清除'),1,240) AS preview,v.status,\
                coalesce(json_extract(k.scope_json,'$.workspace_id'),'') AS workspace_id,k.id AS parent_id,v.created_at AS saved_at,\
                '' AS search_text \
                FROM knowledge k JOIN knowledge_revisions v ON v.project_id=k.project_id AND v.id=k.id AND v.revision=k.current_revision"
            }
        }
        "evidence" => {
            if searching {
                "SELECT e.project_id,e.id,e.revision,coalesce(json_extract(e.source_json,'$.source'),e.id) AS title,\
                coalesce(e.observation,'正文已清除') AS preview,CASE WHEN e.observation IS NULL THEN 'purged' ELSE 'available' END AS status,\
                '' AS workspace_id,e.id AS parent_id,json_extract(e.source_json,'$.observed_at') AS saved_at,\
                coalesce((SELECT group_concat(atom,' ') FROM json_tree(e.source_json) WHERE atom IS NOT NULL),'')||' '||coalesce(e.observation,'') AS search_text FROM evidence e"
            } else {
                "SELECT e.project_id,e.id,e.revision,coalesce(json_extract(e.source_json,'$.source'),e.id) AS title,\
                substr(coalesce(e.observation,'正文已清除'),1,240) AS preview,CASE WHEN e.observation IS NULL THEN 'purged' ELSE 'available' END AS status,\
                '' AS workspace_id,e.id AS parent_id,json_extract(e.source_json,'$.observed_at') AS saved_at,\
                '' AS search_text FROM evidence e"
            }
        }
        _ => return Err(DomainError::invalid("未知记录类型")),
    };

    let recent_mode = query.parent_id.is_empty() && sort == "recent";
    let (has_cursor, after_at, after_project, after_id, after_rev) = match &after {
        Some(c) => (
            1_i64,
            c.saved_at.as_str(),
            c.project.as_str(),
            c.id.as_str(),
            c.revision,
        ),
        None => (0_i64, "", "", "", 0_i64),
    };
    // Evidence revisions retain their original time. Anchor by immutable identity instead
    // of placing an arbitrarily precise timestamp into a bounded URL cursor.
    let exact_after = if recent_mode && query.kind == "evidence" {
        after.as_ref().map(|cursor| {
            conn.query_row("SELECT coalesce(utc_sort_key(json_extract(source_json,'$.observed_at')),'') FROM evidence WHERE project_id=?1 AND id=?2 AND revision=?3",
                params![cursor.project,cursor.id,cursor.revision], |row| row.get::<_,String>(0))
                .optional()?.ok_or_else(|| DomainError::invalid("证据分页锚点已不可用"))
        }).transpose()?
    } else {
        None
    };
    let after_at = exact_after.as_deref().unwrap_or(after_at);
    let mut clauses = Vec::new();
    if !query.project_id.is_empty() {
        clauses.push("project_id=?1");
    } else {
        clauses.push("?1=''");
    }
    if !query.status.is_empty() {
        clauses.push("status=?3");
    } else {
        clauses.push("?3=''");
    }
    if !query.workspace_id.is_empty() {
        clauses.push("workspace_id=?4");
    } else {
        clauses.push("?4=''");
    }
    if !query.parent_id.is_empty() {
        clauses.push("parent_id=?5");
    } else {
        clauses.push("?5=''");
    }
    let conditions = clauses.join(" AND ");
    let indexed_checkpoint_recent =
        recent_mode && query.kind == "checkpoints" && !query.project_id.is_empty();
    let sort_at = if query.kind == "evidence" {
        "coalesce(utc_sort_key(saved_at),'')"
    } else if indexed_checkpoint_recent {
        "saved_at"
    } else {
        "coalesce(saved_at,'')"
    };
    // The correlated constant-row subquery evaluates the search body once per hit window.
    // It remains bounded to one row, so large JSON bodies are never materialized for the list.
    let projection = if searching {
        "project_id,id,revision,order_id,sort_at,bounded_text(title,1,240) AS title,bounded_text(preview,1,240) AS preview,(SELECT bounded_text(body,max(1,instr(lower(body),lower(?2))-80),max(200,length(CAST(?2 AS BLOB))+160)) FROM (SELECT search_text AS body)) AS match_source,status,workspace_id,parent_id,saved_at"
    } else {
        "project_id,id,revision,order_id,sort_at,bounded_text(title,1,240) AS title,preview,'' AS match_source,status,workspace_id,parent_id,saved_at"
    };

    let search_condition = if searching {
        "instr(lower(search_text),lower(?2))>0"
    } else {
        "?2=''"
    };

    let mut items = if indexed_checkpoint_recent {
        let sql = format!(
            "WITH source AS ({base}), records AS (\
                SELECT *, id AS order_id, {sort_at} AS sort_at FROM source\
            ) \
            SELECT {projection} \
            FROM records \
            WHERE {conditions} \
              AND (?6=0 OR sort_at<?7 OR (sort_at=?7 AND order_id>?8)) \
              AND {search_condition} \
            ORDER BY sort_at DESC, order_id ASC \
            LIMIT ?9"
        );
        rows(
            conn,
            &sql,
            params![
                query.project_id,
                query.q,
                query.status,
                query.workspace_id,
                query.parent_id,
                has_cursor,
                after_at,
                after_id,
                (limit + 1) as i64,
            ],
        )?
    } else if recent_mode {
        let sql = format!(
            "WITH source AS ({base}), records AS (\
                SELECT *, id AS order_id, {sort_at} AS sort_at FROM source\
            ) \
            SELECT {projection} \
            FROM records \
            WHERE {conditions} \
              AND (?6=0 OR sort_at<?7 OR (sort_at=?7 AND project_id>?8) OR (sort_at=?7 AND project_id=?8 AND order_id>?9) OR (sort_at=?7 AND project_id=?8 AND order_id=?9 AND revision<?10)) \
              AND {search_condition} \
            ORDER BY sort_at DESC, project_id ASC, order_id ASC, revision DESC \
            LIMIT ?11"
        );
        rows(
            conn,
            &sql,
            params![
                query.project_id,
                query.q,
                query.status,
                query.workspace_id,
                query.parent_id,
                has_cursor,
                after_at,
                after_project,
                after_id,
                after_rev,
                (limit + 1) as i64,
            ],
        )?
    } else {
        let sql = format!(
            "WITH source AS ({base}), records AS (\
                SELECT *, CASE WHEN ?5<>'' THEN parent_id ELSE id END AS order_id, '' AS sort_at FROM source\
            ) \
            SELECT {projection} \
            FROM records \
            WHERE {conditions} \
              AND (?6=0 OR project_id>?7 OR (project_id=?7 AND order_id>?8) OR (project_id=?7 AND order_id=?8 AND revision<?9)) \
              AND {search_condition} \
            ORDER BY project_id ASC, order_id ASC, revision DESC \
            LIMIT ?10"
        );
        rows(
            conn,
            &sql,
            params![
                query.project_id,
                query.q,
                query.status,
                query.workspace_id,
                query.parent_id,
                has_cursor,
                after_project,
                after_id,
                after_rev,
                (limit + 1) as i64,
            ],
        )?
    };

    if searching {
        let count = items.len().min(limit);
        apply_search_snippets(&mut items[..count], &query.q);
    }
    page(items, limit, filter, query.kind != "evidence")
}

fn lookup_workspace_meta(
    conn: &Connection,
    project: &str,
    workspace_id: &str,
) -> Result<Option<(String, String)>> {
    if workspace_id.is_empty() {
        return Ok(None);
    }
    let root: Option<String> = conn
        .query_row(
            "SELECT root FROM workspaces WHERE project_id=?1 AND id=?2",
            params![project, workspace_id],
            |row| row.get(0),
        )
        .optional()?;
    let Some(root) = root else {
        return Ok(None);
    };
    let primary_key: Option<String> = conn
        .query_row(
            "SELECT identity_key FROM project_locations WHERE project_id=?1 ORDER BY CASE WHEN identity_key LIKE 'git:%' THEN 0 ELSE 1 END,identity_key LIMIT 1",
            params![project],
            |row| row.get(0),
        )
        .optional()?;
    let project_location = primary_key
        .as_deref()
        .map(|k| clean_location_key(k).1)
        .unwrap_or_default();
    let project_name = project_name_from_path(&project_location, project);
    let display_root = clean_fs_path(&root);
    let label = workspace_label(&display_root, &project_location, &project_name);
    Ok(Some((label, display_root)))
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
            "SELECT k.project_id,k.id,k.key,k.scope_json,k.current_revision,k.status AS current_status,v.revision,v.claim,v.status,v.content_hash,v.metadata_json,v.created_at \
             FROM knowledge k JOIN knowledge_revisions v ON k.project_id=v.project_id AND k.id=v.id AND v.revision=coalesce(?3,k.current_revision) \
             WHERE k.project_id=?1 AND k.id=?2",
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
    if kind == "tasks" {
        if let Some(ws_id) = item["workspace_id"].as_str()
            && let Some((label, display_root)) = lookup_workspace_meta(conn, project, ws_id)?
        {
            item["workspace_label"] = json!(label);
            item["workspace_display_root"] = json!(display_root);
        }
        if let Some(parent_id) = item["parent_task_id"].as_str().filter(|s| !s.is_empty())
            && let Some(parent) = rows(
                conn,
                "SELECT id,goal,status FROM tasks WHERE project_id=?1 AND id=?2",
                params![project, parent_id],
            )?
            .into_iter()
            .next()
        {
            item["parent_task"] = parent;
        }
        item["child_tasks"] = json!(rows(
            conn,
            "SELECT id,goal,status,revision,workspace_id,latest_checkpoint_id FROM tasks WHERE project_id=?1 AND parent_task_id=?2 ORDER BY id ASC LIMIT 100",
            params![project, id],
        )?);
        if let Some(cp_id) = item["latest_checkpoint_id"].as_str().filter(|s| !s.is_empty())
            && let Some(cp) = rows(
                conn,
                "SELECT id,sequence,created_at,coalesce(json_extract(snapshot_json,'$.stage'),'') AS stage,\
                 json_extract(snapshot_json,'$.blockers') AS blockers_json,\
                 json_extract(snapshot_json,'$.next_steps') AS next_steps_json \
                 FROM checkpoints WHERE project_id=?1 AND id=?2",
                params![project, cp_id],
            )?
            .into_iter()
            .next()
        {
            item["latest_checkpoint"] = cp;
        }
    }
    if kind == "knowledge"
        && let Some(ws_id) = item["scope"]["workspace_id"].as_str()
        && let Some((label, display_root)) = lookup_workspace_meta(conn, project, ws_id)?
    {
        item["workspace_label"] = json!(label);
        item["workspace_display_root"] = json!(display_root);
    }
    if kind == "checkpoints" {
        item["knowledge_refs"] = json!(knowledge_refs(conn, project, id)?);
        item["evidence_refs"] = json!(evidence_refs(conn, project, id)?);
        let task = one(
            conn,
            "SELECT revision,owner_workflow_id,ownership_epoch,goal,status FROM tasks WHERE project_id=?1 AND id=?2",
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
        "SELECT r.object_id,r.revision,r.ref_json,v.claim,v.content_hash,v.status AS saved_status,k.key AS knowledge_key,k.current_revision,k.status AS current_status \
         FROM checkpoint_knowledge_refs r LEFT JOIN knowledge_revisions v ON v.project_id=r.project_id AND v.id=r.object_id AND v.revision=r.revision \
         LEFT JOIN knowledge k ON k.project_id=r.project_id AND k.id=r.object_id WHERE r.project_id=?1 AND r.checkpoint_id=?2 ORDER BY r.object_id,r.revision",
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
        "SELECT r.object_id,r.revision,r.ref_json,e.content_hash,e.observation IS NULL AS purged,\
         json_extract(e.source_json,'$.source') AS source_title,\
         json_extract(e.source_json,'$.source_kind') AS source_kind,\
         json_extract(e.source_json,'$.observed_at') AS observed_at \
         FROM checkpoint_evidence_refs r LEFT JOIN evidence e ON e.project_id=r.project_id AND e.id=r.object_id AND e.revision=r.revision \
         WHERE r.project_id=?1 AND r.checkpoint_id=?2 ORDER BY r.object_id,r.revision",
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
