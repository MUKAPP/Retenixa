use crate::{
    contracts::{
        DomainError, FileObservation, ObservationConsistency, Observed, Sha256, Text, Timestamp,
        WorkspaceObservation,
    },
    error::Result,
    util,
};
use std::{
    fs::{File, OpenOptions},
    io::Read,
    path::{Path, PathBuf},
    process::{Command, Output, Stdio},
    time::{Duration, Instant},
};
const MAX_FILE_BYTES: u64 = 32 * 1024 * 1024;
const MAX_OBSERVATION_BYTES: u64 = 128 * 1024 * 1024;
const MAX_GIT_OUTPUT_BYTES: u64 = 1024 * 1024;
const GIT_TIMEOUT: Duration = Duration::from_secs(10);

#[derive(Clone)]
pub struct Location {
    pub root: String,
    pub identity: String,
    pub git: bool,
}
fn path_text(path: &Path) -> Result<String> {
    path.to_str()
        .map(str::to_owned)
        .ok_or_else(|| DomainError::invalid("路径不能无损表示为 UTF-8"))
}
fn strip_trailing_newline(bytes: &[u8]) -> Result<&str> {
    let text = std::str::from_utf8(bytes)
        .map_err(|_| DomainError::invalid("Git 输出不能无损表示为 UTF-8"))?;
    let text = text.strip_suffix('\n').unwrap_or(text);
    #[cfg(windows)]
    let text = text.strip_suffix('\r').unwrap_or(text);
    Ok(text)
}
fn wait_bounded(child: &mut std::process::Child, budget: Duration) {
    let deadline = Instant::now() + budget;
    while Instant::now() < deadline {
        match child.try_wait() {
            Ok(Some(_)) | Err(_) => return,
            Ok(None) => std::thread::sleep(Duration::from_millis(10)),
        }
    }
}
#[cfg(windows)]
struct ProcessTreeGuard {
    job: windows_sys::Win32::Foundation::HANDLE,
}
#[cfg(windows)]
impl ProcessTreeGuard {
    fn attach_and_resume(child: &mut std::process::Child) -> Result<Self> {
        use std::{os::windows::io::AsRawHandle, ptr};
        use windows_sys::Win32::{
            Foundation::{CloseHandle, INVALID_HANDLE_VALUE},
            System::{
                Diagnostics::ToolHelp::{
                    CreateToolhelp32Snapshot, TH32CS_SNAPTHREAD, THREADENTRY32, Thread32First,
                    Thread32Next,
                },
                JobObjects::{
                    AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
                    JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JobObjectExtendedLimitInformation,
                    SetInformationJobObject,
                },
                Threading::{OpenThread, ResumeThread, THREAD_SUSPEND_RESUME},
            },
        };
        unsafe {
            let job = CreateJobObjectW(ptr::null(), ptr::null());
            if job.is_null() {
                let err = std::io::Error::last_os_error();
                let _ = child.kill();
                wait_bounded(child, Duration::from_millis(500));
                return Err(err.into());
            }
            let guard = Self { job };
            let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            if SetInformationJobObject(
                guard.job,
                JobObjectExtendedLimitInformation,
                (&raw const info).cast(),
                size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            ) == 0
                || AssignProcessToJobObject(guard.job, child.as_raw_handle()) == 0
            {
                let err = std::io::Error::last_os_error();
                guard.terminate();
                let _ = child.kill();
                wait_bounded(child, Duration::from_millis(500));
                return Err(err.into());
            }
            let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0);
            if snapshot == INVALID_HANDLE_VALUE {
                let err = std::io::Error::last_os_error();
                guard.terminate();
                let _ = child.kill();
                wait_bounded(child, Duration::from_millis(500));
                return Err(err.into());
            }
            let pid = child.id();
            let mut entry: THREADENTRY32 = std::mem::zeroed();
            entry.dwSize = size_of::<THREADENTRY32>() as u32;
            let mut resumed = false;
            if Thread32First(snapshot, &mut entry) != 0 {
                loop {
                    if entry.th32OwnerProcessID == pid {
                        let thread = OpenThread(THREAD_SUSPEND_RESUME, 0, entry.th32ThreadID);
                        if !thread.is_null() {
                            if ResumeThread(thread) != u32::MAX {
                                resumed = true;
                            }
                            CloseHandle(thread);
                        }
                    }
                    if Thread32Next(snapshot, &mut entry) == 0 {
                        break;
                    }
                }
            }
            CloseHandle(snapshot);
            if !resumed {
                guard.terminate();
                let _ = child.kill();
                wait_bounded(child, Duration::from_millis(500));
                return Err(DomainError::storage("无法恢复已纳入作业对象的 Git 进程"));
            }
            Ok(guard)
        }
    }
    fn terminate(&self) {
        unsafe {
            let _ = windows_sys::Win32::System::JobObjects::TerminateJobObject(self.job, 1);
        }
    }
}
#[cfg(windows)]
impl Drop for ProcessTreeGuard {
    fn drop(&mut self) {
        unsafe {
            let _ = windows_sys::Win32::Foundation::CloseHandle(self.job);
        }
    }
}
#[cfg(not(windows))]
struct ProcessTreeGuard {
    pgid: u32,
}
#[cfg(not(windows))]
impl ProcessTreeGuard {
    fn attach_and_resume(child: &mut std::process::Child) -> Result<Self> {
        Ok(Self { pgid: child.id() })
    }
    fn terminate(&self) {
        #[cfg(unix)]
        {
            if let Ok(pgid) = i32::try_from(self.pgid) {
                unsafe {
                    let _ = libc::kill(-pgid, libc::SIGKILL);
                }
            }
        }
    }
}
fn terminate_child_tree(child: &mut std::process::Child, guard: &ProcessTreeGuard) {
    guard.terminate();
    let _ = child.kill();
    wait_bounded(child, Duration::from_millis(500));
}
fn git(root: &Path, args: &[&str]) -> Result<Output> {
    let mut cmd = Command::new("git");
    cmd.arg("-C")
        .arg(root)
        .args(args)
        .env_remove("GIT_DIR")
        .env_remove("GIT_WORK_TREE")
        .env_remove("GIT_COMMON_DIR")
        .env_remove("GIT_INDEX_FILE")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_SUSPENDED: u32 = 0x0000_0004;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_SUSPENDED | CREATE_NO_WINDOW);
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    let mut child = cmd.spawn()?;
    let tree_guard = ProcessTreeGuard::attach_and_resume(&mut child)?;
    let mut stdout_pipe = child.stdout.take();
    let mut stderr_pipe = child.stderr.take();
    let (out_tx, out_rx) = std::sync::mpsc::channel();
    let (err_tx, err_rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(pipe) = stdout_pipe.as_mut() {
            let _ = pipe.take(MAX_GIT_OUTPUT_BYTES).read_to_end(&mut buf);
        }
        let _ = out_tx.send(buf);
    });
    let _ = std::thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(pipe) = stderr_pipe.as_mut() {
            let _ = pipe.take(MAX_GIT_OUTPUT_BYTES).read_to_end(&mut buf);
        }
        let _ = err_tx.send(buf);
    });
    let deadline = Instant::now() + GIT_TIMEOUT;
    let status = loop {
        if let Some(status) = child.try_wait()? {
            break status;
        }
        if Instant::now() >= deadline {
            terminate_child_tree(&mut child, &tree_guard);
            return Err(DomainError::storage("Git 命令执行超过 10 秒超时"));
        }
        std::thread::sleep(Duration::from_millis(10));
    };
    let remaining = deadline.saturating_duration_since(Instant::now());
    let stdout = match out_rx.recv_timeout(remaining) {
        Ok(buf) => buf,
        Err(_) => {
            terminate_child_tree(&mut child, &tree_guard);
            return Err(DomainError::storage("Git 输出管道读取超过 10 秒超时"));
        }
    };
    let remaining = deadline.saturating_duration_since(Instant::now());
    let stderr = match err_rx.recv_timeout(remaining) {
        Ok(buf) => buf,
        Err(_) => {
            terminate_child_tree(&mut child, &tree_guard);
            return Err(DomainError::storage("Git 错误管道读取超过 10 秒超时"));
        }
    };
    Ok(Output {
        status,
        stdout,
        stderr,
    })
}
pub fn locate(input: &str) -> Result<Location> {
    let path = PathBuf::from(input);
    if !path.is_absolute() || !path.is_dir() {
        return Err(DomainError::invalid("workspace_path 必须是存在的绝对目录"));
    }
    let input_root = std::fs::canonicalize(&path)?;
    let top = git(&input_root, &["rev-parse", "--show-toplevel"])?;
    if top.status.success() {
        let root_raw = strip_trailing_newline(&top.stdout)?;
        if root_raw.is_empty() {
            return Err(DomainError::invalid("Git 根目录查询结果为空"));
        }
        let root = std::fs::canonicalize(root_raw)?;
        if !input_root.starts_with(&root) {
            return Err(DomainError::invalid("Git 根目录不包含当前工作区"));
        }
        let c = git(
            &root,
            &["rev-parse", "--path-format=absolute", "--git-common-dir"],
        )?;
        if !c.status.success() {
            return Err(DomainError::invalid("Git common directory 查询失败"));
        }
        let common_raw = strip_trailing_newline(&c.stdout)?;
        if common_raw.is_empty() {
            return Err(DomainError::invalid("Git common directory 查询结果为空"));
        }
        let common = std::fs::canonicalize(common_raw)?;
        Ok(Location {
            root: path_text(&root)?,
            identity: format!("git:{}", path_text(&common)?),
            git: true,
        })
    } else {
        if input_root
            .ancestors()
            .any(|p| match std::fs::symlink_metadata(p.join(".git")) {
                Err(error) => error.kind() != std::io::ErrorKind::NotFound,
                Ok(_) => true,
            })
        {
            return Err(DomainError::invalid(
                "Git 现场不可读，不能静默重新登记为非 Git 项目",
            ));
        }
        let root = path_text(&input_root)?;
        Ok(Location {
            identity: format!("path:{root}"),
            root,
            git: false,
        })
    }
}
/// Read-only identity bridge for hosts; preserves core project identity semantics.
pub fn host_identity(input: &Path) -> Result<serde_json::Value> {
    let location = locate(&path_text(input)?)?;
    // Hosts historically use the parent of a conventional .git directory as the legacy
    // binding alias. Preserve that spelling even for separate-git-dir/core.worktree layouts.
    let main_root = location
        .identity
        .strip_prefix("git:")
        .map(Path::new)
        .filter(|common| common.file_name().and_then(|s| s.to_str()) == Some(".git"))
        .and_then(Path::parent)
        .map(path_text)
        .transpose()?;
    let bare_identity = if location.git {
        None
    } else {
        let result = git(
            Path::new(&location.root),
            &[
                "rev-parse",
                "--is-bare-repository",
                "--path-format=absolute",
                "--git-common-dir",
            ],
        )?;
        if result.status.success() {
            let output = strip_trailing_newline(&result.stdout)?;
            let (is_bare, common) = output
                .split_once('\n')
                .ok_or_else(|| DomainError::invalid("Git bare 身份输出格式无效"))?;
            if is_bare.trim_end_matches('\r') == "true" {
                Some(format!(
                    "git:{}",
                    path_text(&std::fs::canonicalize(common)?)?
                ))
            } else {
                None
            }
        } else {
            None
        }
    };
    Ok(serde_json::json!({
        "root": location.root,
        "identity": location.identity,
        "main_root": main_root,
        "bare_identity": bare_identity,
    }))
}

/// Only the ordinary <main root>/.git layout proves a main-worktree path.
pub(crate) fn standard_main_root(location: &Location) -> Result<Option<String>> {
    let Some(common) = location.identity.strip_prefix("git:").map(Path::new) else {
        return Ok(None);
    };
    if common.file_name().and_then(|s| s.to_str()) != Some(".git") || !common.is_dir() {
        return Ok(None);
    }
    let Some(parent) = common.parent() else {
        return Ok(None);
    };
    if parent == Path::new(&location.root) {
        return Ok(Some(location.root.clone()));
    }
    // Separate git-dir/core.worktree layouts do not prove that this parent is a worktree.
    let top = git(parent, &["rev-parse", "--show-toplevel"])?;
    if !top.status.success()
        || std::fs::canonicalize(strip_trailing_newline(&top.stdout)?)? != parent
    {
        return Ok(None);
    }
    let candidate = locate(&path_text(parent)?)?;
    if candidate.identity == location.identity && Path::new(&candidate.root) == parent {
        Ok(Some(candidate.root))
    } else {
        Ok(None)
    }
}
fn observation_git(root: &Path, args: &[&str], reason: &str) -> Observed<String> {
    match git(root, args) {
        Ok(o) if o.status.success() => match strip_trailing_newline(&o.stdout) {
            Ok(value) if !value.is_empty() => Observed::Known {
                value: value.into(),
            },
            _ => Observed::Unknown {
                reason: Text(reason.into()),
            },
        },
        _ => Observed::Unknown {
            reason: Text(reason.into()),
        },
    }
}
fn open_regular_nonblocking(path: &Path) -> Result<File> {
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NONBLOCK | libc::O_NOFOLLOW);
    }
    let file = options.open(path)?;
    if !file.metadata()?.is_file() {
        return Err(DomainError::invalid("只观测普通文件"));
    }
    Ok(file)
}
fn file_observation(root: &Path, relative: &str, remaining: &mut u64) -> FileObservation {
    let at = Timestamp(util::now());
    let mut inspect = || -> Result<Observed<Sha256>> {
        let path = PathBuf::from(relative);
        if path.is_absolute()
            || path
                .components()
                .any(|c| !matches!(c, std::path::Component::Normal(_)))
        {
            return Err(DomainError::invalid("相关文件必须为项目内相对路径"));
        }
        let root = std::fs::canonicalize(root)?;
        let full = std::fs::canonicalize(root.join(path))?;
        if !full.starts_with(&root) {
            return Err(DomainError::invalid("文件真实路径越出工作区"));
        }
        let mut f = open_regular_nonblocking(&full)?;
        let before = f.metadata()?;
        if !before.is_file() {
            return Err(DomainError::invalid("只观测普通文件"));
        }
        if before.len() > MAX_FILE_BYTES {
            return Ok(Observed::Unknown {
                reason: Text("文件超过单文件哈希预算（32 MiB）".into()),
            });
        }
        if before.len() > *remaining {
            return Ok(Observed::Unknown {
                reason: Text("单次观测的文件哈希预算不足".into()),
            });
        }
        // Probe one byte beyond the hash budget to distinguish EOF from a truncated read.
        let mut reader = (&mut f).take(MAX_FILE_BYTES.min(*remaining) + 1);
        use sha2::{Digest, Sha256 as Hasher};
        let mut h = Hasher::new();
        let mut buf = [0u8; 65536];
        loop {
            let n = reader.read(&mut buf)?;
            if n == 0 {
                break;
            }
            *remaining = remaining.saturating_sub(n as u64);
            if reader.limit() == 0 {
                return Ok(Observed::Unknown {
                    reason: Text("读取期间文件超过哈希预算".into()),
                });
            }
            h.update(&buf[..n]);
        }
        let after = f.metadata()?;
        if before.len() != after.len() || before.modified().ok() != after.modified().ok() {
            return Ok(Observed::Unknown {
                reason: Text("读取期间文件变化".into()),
            });
        }
        Ok(Observed::Known {
            value: Sha256(h.finalize().iter().map(|b| format!("{b:02x}")).collect()),
        })
    };
    FileObservation {
        path: Text(relative.into()),
        observed_at: at,
        sha256: inspect().unwrap_or_else(|e| Observed::Unknown {
            reason: Text(e.message.0),
        }),
    }
}
pub fn observe(root: &str, mut snapshot: WorkspaceObservation) -> Result<WorkspaceObservation> {
    let root = Path::new(root);
    for file in &snapshot.related_files {
        let p = Path::new(&file.path.0);
        if p.is_absolute()
            || p.components()
                .any(|c| !matches!(c, std::path::Component::Normal(_)))
        {
            return Err(DomainError::invalid("相关路径不允许绝对路径、..或越界"));
        }
    }
    if let Observed::Known { value } = &snapshot.base_commit
        && (!matches!(value.len(), 40 | 64) || !value.bytes().all(|b| b.is_ascii_hexdigit()))
    {
        return Err(DomainError::invalid(
            "base_commit 必须是完整提交哈希或明确未知",
        ));
    }
    snapshot.branch = observation_git(
        root,
        &["symbolic-ref", "--quiet", "--short", "HEAD"],
        "非 Git 或 detached HEAD",
    );
    snapshot.head = observation_git(
        root,
        &["rev-parse", "--verify", "HEAD"],
        "非 Git 或空仓库，没有可观测 HEAD",
    );
    let mut remaining = MAX_OBSERVATION_BYTES;
    snapshot.related_files = snapshot
        .related_files
        .iter()
        .map(|f| file_observation(root, &f.path.0, &mut remaining))
        .collect();
    snapshot.observed_at = Timestamp(util::now());
    snapshot.consistency = if snapshot
        .related_files
        .iter()
        .all(|f| matches!(f.sha256, Observed::Known { .. }))
    {
        ObservationConsistency::ConsistentForObservedFiles
    } else {
        ObservationConsistency::Unknown
    };
    Ok(snapshot)
}
