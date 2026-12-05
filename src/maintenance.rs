use crate::{
    contracts::{DomainError, ErrorCode},
    error::Result,
    permissions,
    storage::{APPLICATION_ID, SCHEMA_VERSION, Store},
    util,
};
use rusqlite::{
    Connection, OpenFlags, OptionalExtension, TransactionBehavior,
    backup::{Backup, StepResult},
    params,
};
use serde_json::{Value, json};
use std::{
    fs::OpenOptions,
    path::Path,
    time::{Duration, Instant},
};
pub(crate) fn verify(conn: &Connection) -> Result<()> {
    let version: i64 = conn.pragma_query_value(None, "user_version", |r| r.get(0))?;
    let app: i64 = conn.pragma_query_value(None, "application_id", |r| r.get(0))?;
    if !(2..=SCHEMA_VERSION).contains(&version) || app != APPLICATION_ID {
        return Err(DomainError::new(
            ErrorCode::SchemaUnsupported,
            "备份/数据库 schema 不兼容",
        ));
    }
    let check: String = conn.query_row("PRAGMA integrity_check", [], |r| r.get(0))?;
    if check != "ok" {
        return Err(DomainError::new(
            ErrorCode::StorageFailure,
            "SQLite 完整性检查失败",
        ));
    }
    let mut stmt = conn.prepare("PRAGMA foreign_key_check")?;
    if stmt.query([])?.next()?.is_some() {
        return Err(DomainError::new(
            ErrorCode::ReferenceUnavailable,
            "数据库外键完整性检查失败",
        ));
    }
    Ok(())
}
fn copy(src: &Connection, dest: &mut Connection) -> Result<()> {
    let backup = Backup::new(src, dest)?;
    let start = Instant::now();
    loop {
        match backup.step(128)? {
            StepResult::Done => return Ok(()),
            StepResult::More => (),
            StepResult::Busy | StepResult::Locked => std::thread::sleep(Duration::from_millis(10)),
            _ => return Err(DomainError::new(ErrorCode::StorageFailure, "未知备份状态")),
        }
        if start.elapsed() > Duration::from_secs(15) {
            return Err(DomainError::storage(
                "一致性备份超过 15 秒边界，未继续无限等待",
            ));
        }
    }
}
/// Backup paths must stay under directories managed by this user or the system.
/// A private staging directory protects database contents before atomic publication.
fn trusted_backup_parent(path: &Path) -> Result<std::path::PathBuf> {
    let parent = path
        .parent()
        .ok_or_else(|| DomainError::invalid("备份输出路径缺少父目录"))?;
    let parent = std::fs::canonicalize(parent)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let uid = unsafe { libc::geteuid() };
        for ancestor in parent.ancestors() {
            let meta = std::fs::metadata(ancestor)?;
            if (meta.uid() != uid && meta.uid() != 0)
                || (meta.mode() & 0o022 != 0 && meta.mode() & 0o1000 == 0)
            {
                return Err(DomainError::invalid(
                    "备份输出目录及其祖先须由当前用户或系统管理，且不允许其他用户重定向路径",
                ));
            }
        }
    }
    Ok(parent)
}

struct StagingDirCleanup(std::path::PathBuf);
impl Drop for StagingDirCleanup {
    fn drop(&mut self) {
        // Only our known files belong to this operation. Preserve unexpected contents.
        for name in [
            "backup.sqlite3",
            "backup.sqlite3-journal",
            "backup.sqlite3-wal",
            "backup.sqlite3-shm",
        ] {
            let _ = std::fs::remove_file(self.0.join(name));
        }
        let _ = std::fs::remove_dir(&self.0);
    }
}

fn create_private_staging_dir(parent: &Path) -> Result<StagingDirCleanup> {
    let path = parent.join(format!(".retenixa-backup-{}", util::id()));
    #[cfg_attr(not(unix), allow(unused_mut))]
    let mut builder = std::fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(&path)?;
    let cleanup = StagingDirCleanup(path);
    permissions::secure_dir(&cleanup.0)?;
    Ok(cleanup)
}

#[cfg(windows)]
fn publish_no_overwrite(source: &Path, target: &Path) -> Result<()> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::MoveFileExW;
    let src: Vec<u16> = source.as_os_str().encode_wide().chain(Some(0)).collect();
    let dst: Vec<u16> = target.as_os_str().encode_wide().chain(Some(0)).collect();
    // No MOVEFILE_REPLACE_EXISTING: an existing file, directory or symlink is never replaced.
    if unsafe { MoveFileExW(src.as_ptr(), dst.as_ptr(), 0) } == 0 {
        return Err(std::io::Error::last_os_error().into());
    }
    Ok(())
}

#[cfg(target_os = "linux")]
fn publish_no_overwrite(source: &Path, target: &Path) -> Result<()> {
    use std::{ffi::CString, os::unix::ffi::OsStrExt};
    let src = CString::new(source.as_os_str().as_bytes())
        .map_err(|_| DomainError::invalid("暂存路径含空字节"))?;
    let dst = CString::new(target.as_os_str().as_bytes())
        .map_err(|_| DomainError::invalid("备份输出路径含空字节"))?;
    let result = unsafe {
        libc::syscall(
            libc::SYS_renameat2,
            libc::AT_FDCWD,
            src.as_ptr(),
            libc::AT_FDCWD,
            dst.as_ptr(),
            1u32,
        )
    };
    if result == 0 {
        return Ok(());
    }
    let err = std::io::Error::last_os_error();
    if matches!(
        err.raw_os_error(),
        Some(libc::ENOSYS | libc::EINVAL | libc::EOPNOTSUPP)
    ) {
        std::fs::hard_link(source, target)?;
        return Ok(());
    }
    Err(err.into())
}

#[cfg(target_os = "macos")]
fn publish_no_overwrite(source: &Path, target: &Path) -> Result<()> {
    use std::{ffi::CString, os::unix::ffi::OsStrExt};
    let src = CString::new(source.as_os_str().as_bytes())
        .map_err(|_| DomainError::invalid("暂存路径含空字节"))?;
    let dst = CString::new(target.as_os_str().as_bytes())
        .map_err(|_| DomainError::invalid("备份输出路径含空字节"))?;
    if unsafe { libc::renamex_np(src.as_ptr(), dst.as_ptr(), libc::RENAME_EXCL) } == 0 {
        return Ok(());
    }
    let err = std::io::Error::last_os_error();
    if matches!(err.raw_os_error(), Some(libc::ENOTSUP | libc::EINVAL)) {
        std::fs::hard_link(source, target)?;
        return Ok(());
    }
    Err(err.into())
}

#[cfg(all(unix, not(any(target_os = "linux", target_os = "macos"))))]
fn publish_no_overwrite(source: &Path, target: &Path) -> Result<()> {
    std::fs::hard_link(source, target)?;
    Ok(())
}

pub(crate) fn new_backup(src: &Connection, path: &Path) -> Result<()> {
    if !path.is_absolute() {
        return Err(DomainError::invalid("备份输出必须绝对路径"));
    }
    let parent = trusted_backup_parent(path)?;
    let name = path
        .file_name()
        .ok_or_else(|| DomainError::invalid("备份输出缺少文件名"))?;
    let target = parent.join(name);
    match std::fs::symlink_metadata(&target) {
        Ok(_) => return Err(DomainError::invalid("备份输出路径已存在")),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => (),
        Err(e) => return Err(e.into()),
    }
    let staging = create_private_staging_dir(&parent)?;
    let source_path = staging.0.join("backup.sqlite3");
    let file = permissions::create_secure_file(&source_path)?;
    let mut dest = Connection::open_with_flags(&source_path, OpenFlags::SQLITE_OPEN_READ_WRITE)?;
    copy(src, &mut dest)?;
    verify(&dest)?;
    dest.close().map_err(|(_, e)| DomainError::from(e))?;
    file.sync_all()?;
    drop(file);
    // Publication is the commit point. Cleanup afterwards cannot turn success into failure.
    publish_no_overwrite(&source_path, &target)?;
    Ok(())
}
pub fn backup(store: &Store, path: &Path) -> Result<Value> {
    let source = store.connect()?;
    source.execute_batch("BEGIN")?;
    crate::storage::assert_schema(&source)?;
    new_backup(&source, path)?;
    Ok(json!({"backup_path":path,"schema_version":SCHEMA_VERSION,"consistent":true}))
}
pub fn restore(root: &Path, source_path: &Path) -> Result<Value> {
    if !root.is_absolute() || !source_path.is_absolute() {
        return Err(DomainError::invalid("恢复路径必须绝对路径"));
    }
    let source = Connection::open_with_flags(source_path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    source.execute_batch("BEGIN")?;
    verify(&source)?;
    permissions::secure_dir(root)?;
    let root = std::fs::canonicalize(root)?;
    let gate_path = root.join("maintenance.lock");
    let gate = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(&gate_path)?;
    permissions::secure_file(&gate_path)?;
    gate.try_lock()
        .map_err(|_| DomainError::storage("仍有 Retenixa 进程使用该数据目录；先停止所有使用者"))?;
    let path = root.join("retenixa.sqlite3");
    if path.exists() && std::fs::canonicalize(&path)? == std::fs::canonicalize(source_path)? {
        return Err(DomainError::invalid("不能从数据库自身恢复自身"));
    }
    let mut previous = None;
    if path.exists() {
        let old = Connection::open(&path)?;
        let before = root.join(format!("pre-restore-{}.sqlite3", util::id()));
        new_backup(&old, &before)?;
        previous = Some(before);
    }
    let mut target = Connection::open(&path)?;
    permissions::secure_file(&path)?;
    copy(&source, &mut target)?;
    verify(&target)?;
    target.pragma_update(None, "journal_mode", "WAL")?;
    target.execute_batch("PRAGMA wal_checkpoint(TRUNCATE)")?;
    let restored_version: i64 = target.pragma_query_value(None, "user_version", |r| r.get(0))?;
    Ok(
        json!({"restored_from":source_path,"pre_restore_backup":previous,"schema_version":restored_version,"integrity":"ok","reconnect_required":true}),
    )
}
#[derive(serde::Serialize, schemars::JsonSchema)]
pub struct DoctorOutput {
    #[serde(flatten)]
    engine: crate::diagnostics::EngineReport,
    #[serde(flatten)]
    database: Option<DatabaseReport>,
}

#[derive(serde::Serialize, schemars::JsonSchema)]
struct DatabaseReport {
    schema_version: i64,
    integrity: &'static str,
    journal_mode: String,
    workflows: Vec<WorkflowReport>,
    reference_gaps: i64,
    tokenizer_version: Option<String>,
    index_compatible: bool,
}

#[derive(serde::Serialize, schemars::JsonSchema)]
struct WorkflowReport {
    project_id: String,
    workflow_id: String,
    writer_generation: i64,
}

pub fn doctor(root: &Path) -> Result<Value> {
    doctor_with_timeout(root, None)
}

pub fn doctor_with_timeout(root: &Path, timeout: Option<Duration>) -> Result<Value> {
    let mut engine = crate::diagnostics::inspect(root.to_path_buf())
        .map_err(|e| DomainError::new(ErrorCode::StorageFailure, e.to_string()))?;
    let path = root.join("retenixa.sqlite3");
    if !path.is_file() {
        return util::json(&DoctorOutput {
            engine,
            database: None,
        });
    }
    let gate = OpenOptions::new()
        .read(true)
        .write(true)
        .open(root.join("maintenance.lock"))?;
    gate.try_lock_shared()
        .map_err(|_| DomainError::storage("数据目录正在排他维护"))?;
    let mut conn = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    conn.busy_timeout(Duration::from_millis(750))?;
    conn.pragma_update(None, "query_only", true)?;
    if let Some(limit) = timeout {
        let start = Instant::now();
        conn.progress_handler(1000, Some(move || start.elapsed() > limit))?;
    }
    conn.pragma_update(None, "foreign_keys", true)?;
    conn.execute_batch("BEGIN")?;
    verify(&conn)?;
    engine.persistent_database_initialized = true;
    let schema_version = conn.pragma_query_value(None, "user_version", |r| r.get(0))?;
    let journal_mode = conn.pragma_query_value(None, "journal_mode", |r| r.get(0))?;
    let mut stmt =
        conn.prepare("SELECT project_id,id,generation FROM workflows ORDER BY project_id,id")?;
    let workflows = stmt
        .query_map([], |r| {
            Ok(WorkflowReport {
                project_id: r.get(0)?,
                workflow_id: r.get(1)?,
                writer_generation: r.get(2)?,
            })
        })?
        .collect::<std::result::Result<Vec<_>, _>>()?;
    let reference_gaps = conn.query_row("SELECT (SELECT count(*) FROM checkpoint_knowledge_refs r LEFT JOIN knowledge_revisions k ON r.project_id=k.project_id AND r.object_id=k.id AND r.revision=k.revision WHERE k.claim IS NULL)+(SELECT count(*) FROM checkpoint_evidence_refs r LEFT JOIN evidence e ON r.project_id=e.project_id AND r.object_id=e.id AND r.revision=e.revision WHERE e.observation IS NULL)",[],|r|r.get(0))?;
    let tokenizer_version: Option<String> = conn
        .query_row(
            "SELECT value FROM search_meta WHERE key='tokenizer_version'",
            [],
            |r| r.get(0),
        )
        .optional()?;
    let index_compatible = tokenizer_version.as_deref() == Some(crate::search::TOKENIZER_VERSION);
    util::json(&DoctorOutput {
        engine,
        database: Some(DatabaseReport {
            schema_version,
            integrity: "ok",
            journal_mode,
            workflows,
            reference_gaps,
            tokenizer_version,
            index_compatible,
        }),
    })
}
#[derive(Clone, serde::Serialize, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct TransferInput {
    pub project_id: crate::contracts::Identifier,
    pub task_id: crate::contracts::Identifier,
    pub target_workflow_id: crate::contracts::Identifier,
    pub expected_revision: crate::contracts::Revision,
    pub expected_epoch: crate::contracts::Revision,
    pub request_id: crate::contracts::Identifier,
    pub reason: crate::contracts::Text,
}
pub fn preview_transfer(
    root: &Path,
    project: String,
    task: String,
    target: String,
    reason: String,
) -> Result<(TransferInput, Value)> {
    let conn = Connection::open_with_flags(
        root.join("retenixa.sqlite3"),
        OpenFlags::SQLITE_OPEN_READ_ONLY,
    )?;
    conn.busy_timeout(Duration::from_millis(750))?;
    let app: i64 = conn.pragma_query_value(None, "application_id", |r| r.get(0))?;
    let version: i64 = conn.pragma_query_value(None, "user_version", |r| r.get(0))?;
    if app != APPLICATION_ID || !(2..=SCHEMA_VERSION).contains(&version) {
        return Err(DomainError::new(
            ErrorCode::SchemaUnsupported,
            "数据库不兼容",
        ));
    }
    let (rev, epoch, owner, status, goal, target_exists): (i64, i64, Option<String>, String, String, bool) = conn.query_row(
        "SELECT revision,ownership_epoch,owner_workflow_id,status,goal,EXISTS(SELECT 1 FROM workflows WHERE project_id=?1 AND id=?3) FROM tasks WHERE project_id=?1 AND id=?2",
        params![project, task, target], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?)),
    ).optional()?.ok_or_else(|| DomainError::new(ErrorCode::NotFound, "当前项目不存在该任务"))?;
    if !target_exists {
        return Err(DomainError::new(
            ErrorCode::ProjectScopeMismatch,
            "目标 workflow 不属于该项目",
        ));
    }
    check_transferable(rev, epoch, &status)?;
    if reason.trim().is_empty() {
        return Err(DomainError::invalid("转交原因不能为空"));
    }
    let input = util::parse(json!({
        "project_id":project,"task_id":task,"target_workflow_id":target,
        "expected_revision":rev,"expected_epoch":epoch,"request_id":util::id(),"reason":reason
    }))?;
    let summary = json!({"goal":goal,"status":status,"owner_workflow_id":owner,"new_revision":rev+1,"new_epoch":epoch+1,"request":input});
    Ok((input, summary))
}

fn check_transferable(rev: i64, epoch: i64, status: &str) -> Result<()> {
    if matches!(status, "completed" | "abandoned")
        || rev >= 9007199254740991
        || epoch >= 9007199254740991
    {
        return Err(DomainError::invalid("终态或版本上限不允许转交"));
    }
    Ok(())
}

pub fn transfer(store: &Store, input: TransferInput, confirmed: bool) -> Result<Value> {
    if !confirmed {
        return Err(DomainError::new(
            ErrorCode::ClaimDenied,
            "任务转交需要本地管理确认",
        ));
    }
    let hash = util::hash(util::canonical(&util::json(&input)?)?);
    let mut conn = store.connect()?;
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    crate::storage::assert_schema(&tx)?;
    let merged_target: Option<String> = tx.query_row(
        "SELECT target_project_id FROM project_merges WHERE source_project_id=?1 ORDER BY merged_at DESC,id DESC LIMIT 1",
        [&input.project_id.0], |r| r.get(0),
    ).optional()?;
    let receipt_project = merged_target.as_deref().unwrap_or(&input.project_id.0);
    if let Some((h, body, origin)) = tx.query_row(
        "SELECT payload_hash,result_json,hash_project_id FROM request_dedup WHERE project_id=?1 AND workflow_id=?2 AND request_id=?3",
        params![receipt_project,input.target_workflow_id.0,input.request_id.0],
        |r| Ok((r.get::<_,String>(0)?,r.get::<_,Option<String>>(1)?,r.get::<_,Option<String>>(2)?)),
    ).optional()? {
        if merged_target.is_some() && origin.as_deref() != Some(&input.project_id.0) {
            return Err(DomainError::new(ErrorCode::ProjectScopeMismatch,"原项目命名空间不属于该管理回执"));
        }
        let mut payload=util::json(&input)?;
        if let Some(origin)=origin { payload["project_id"]=json!(origin); }
        let replay_hash=util::hash(util::canonical(&payload)?);
        if h!=replay_hash { return Err(DomainError::new(ErrorCode::RequestIdReused,"管理请求 ID 用于不同载荷")); }
        let Some(body)=body else { return Ok(json!({"status":"result_purged","request_id":input.request_id,"reason":"原管理回执已清除"})); };
        let mut v:Value=serde_json::from_str(&body)?;v["replayed"]=json!(true);return Ok(v);
    }
    if merged_target.is_some() {
        return Err(DomainError::new(
            ErrorCode::ProjectScopeMismatch,
            "旧项目命名空间仅可确认迁移前的管理回执；新转交使用当前项目 ID",
        ));
    }
    let exists: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM workflows WHERE project_id=?1 AND id=?2)",
        params![input.project_id.0, input.target_workflow_id.0],
        |r| r.get(0),
    )?;
    if !exists {
        return Err(DomainError::new(
            ErrorCode::ProjectScopeMismatch,
            "目标 workflow 不属于该项目",
        ));
    }
    let (rev, epoch, status, owner): (i64, i64, String, Option<String>) = tx
        .query_row(
            "SELECT revision,ownership_epoch,status,owner_workflow_id FROM tasks WHERE project_id=?1 AND id=?2",
            params![input.project_id.0, input.task_id.0],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .optional()?
        .ok_or_else(|| DomainError::new(ErrorCode::NotFound, "任务不存在"))?;
    if epoch != input.expected_epoch.0 {
        return Err(DomainError::ownership_changed(
            "管理转交 epoch 冲突",
            &input.task_id.0,
            rev,
            epoch,
            owner.as_deref(),
        ));
    }
    if rev != input.expected_revision.0 {
        return Err(DomainError::new(
            ErrorCode::VersionConflict,
            "管理转交 revision 冲突",
        ));
    }
    check_transferable(rev, epoch, &status)?;
    let n=tx.execute("UPDATE tasks SET owner_workflow_id=?1,revision=?2,ownership_epoch=?3 WHERE project_id=?4 AND id=?5 AND revision=?6 AND ownership_epoch=?7",params![input.target_workflow_id.0,rev+1,epoch+1,input.project_id.0,input.task_id.0,rev,epoch])?;
    if n != 1 {
        return Err(DomainError::new(
            ErrorCode::VersionConflict,
            "管理转交 CAS 未命中",
        ));
    }
    let at = util::now();
    let versions = json!([{"entity_id":input.task_id,"revision":rev+1}]);
    let result = json!({"task_id":input.task_id,"revision":rev+1,"ownership_epoch":epoch+1,"owner_workflow_id":input.target_workflow_id});
    let receipt = json!({"status":"committed","request_id":input.request_id,"committed_at":at,"committed_versions":versions,"result":result,"replayed":false});
    tx.execute("INSERT INTO events(project_id,entity_id,revision,actor,request_id,kind,data_json,created_at) VALUES(?1,?2,?3,'local_management',?4,'task_transfer',?5,?6)",params![input.project_id.0,input.task_id.0,rev+1,input.request_id.0,serde_json::to_string(&input)?,at])?;
    tx.execute(
        "INSERT INTO request_dedup(project_id,workflow_id,request_id,payload_hash,result_json,committed_at,versions_json) VALUES(?1,?2,?3,?4,?5,?6,?7)",
        params![
            input.project_id.0,
            input.target_workflow_id.0,
            input.request_id.0,
            hash,
            serde_json::to_string(&receipt)?,
            at,
            serde_json::to_string(&versions)?
        ],
    )?;
    tx.commit()?;
    Ok(receipt)
}
