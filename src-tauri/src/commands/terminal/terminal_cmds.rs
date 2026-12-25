use super::terminal_output::{READ_SIZE, TerminalOutputState};
use portable_pty::{Child, CommandBuilder, MasterPty, PtySize, native_pty_system};
use std::{
    collections::{HashMap, HashSet},
    io::{Read, Write},
    sync::{Arc, Condvar, Mutex},
    time::Instant,
};
use tauri::{
    Manager, State,
    ipc::{Channel, Response},
};

#[derive(Default)]
struct TerminalLifecycle {
    state: Mutex<LifecycleState>,
    idle: Condvar,
}

#[derive(Default)]
struct LifecycleState {
    closed_windows: HashSet<String>,
    exiting: bool,
    operations: usize,
}

struct LifecycleOperation(Arc<TerminalLifecycle>);

impl TerminalLifecycle {
    fn start(self: &Arc<Self>, owner: &str) -> Result<LifecycleOperation, String> {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if state.exiting || state.closed_windows.contains(owner) {
            return Err("终端窗口已关闭".into());
        }
        state.operations += 1;
        Ok(LifecycleOperation(self.clone()))
    }

    fn cleanup(self: &Arc<Self>) -> LifecycleOperation {
        self.state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .operations += 1;
        LifecycleOperation(self.clone())
    }

    fn wait_for_termination(&self) {
        let state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        drop(
            self.idle
                .wait_while(state, |state| state.operations != 0)
                .unwrap_or_else(|e| e.into_inner()),
        );
    }
}

impl Drop for LifecycleOperation {
    fn drop(&mut self) {
        let mut state = self.0.state.lock().unwrap_or_else(|e| e.into_inner());
        state.operations -= 1;
        self.0.idle.notify_all();
    }
}

struct Session {
    id: String,
    owner: String,
    pid: Option<u32>,
    resources: Option<SessionResources>,
}

struct SessionResources {
    termination: LifecycleOperation,
    master: Arc<Mutex<Box<dyn MasterPty + Send>>>,
    writer: Arc<Mutex<Box<dyn Write + Send>>>,
    child: Box<dyn Child + Send + Sync>,
}

fn watch_terminal_operation(id: &str, operation: &'static str) -> tokio::sync::oneshot::Sender<()> {
    let (finished, mut completion) = tokio::sync::oneshot::channel();
    let id = id.to_owned();
    let began = Instant::now();
    tauri::async_runtime::spawn(async move {
        loop {
            match tokio::time::timeout(std::time::Duration::from_secs(5), &mut completion).await {
                Ok(_) => break,
                Err(_) => {
                    log::warn!(target: "terminal", "session operation stalled id={id} operation={operation} elapsed_ms={}", began.elapsed().as_millis())
                }
            }
        }
    });
    finished
}

impl Drop for Session {
    fn drop(&mut self) {
        let Some(resources) = self.resources.take() else {
            return;
        };
        let id = self.id.clone();
        // 整体转移所有权，保证最后一个 PTY 引用不会在界面线程上析构。
        std::thread::spawn(move || cleanup_session(id, resources));
    }
}

fn cleanup_session(id: String, mut resources: SessionResources) {
    let started_at = Instant::now();
    let pid = resources.child.process_id();
    let _watchdog = watch_terminal_operation(&id, "cleanup");
    log::info!(target: "terminal", "session cleanup worker begin id={id} pid={pid:?}");
    // 回收 PTY 主进程前，先在 Unix 上终止整个进程组，
    // 在 Windows 上终止分配的作业对象。
    #[cfg(windows)]
    if let Some(pid) = pid {
        windows_job::terminate(pid);
    }
    #[cfg(unix)]
    if let Some(pid) = pid {
        let master = resources.master.lock().unwrap_or_else(|e| e.into_inner());
        // 查询仍持有的 PTY，不信任缓存的 PID，
        // 因为 try_wait 可能已回收 shell；仅靠 kill(pid, 0) 无法
        // 区分复用该 PID 的无关进程。
        if let Some(fd) = master.as_raw_fd() {
            let session = unsafe { libc::tcgetsid(fd) };
            let groups = [master.process_group_leader(), Some(pid as libc::pid_t)];
            for group in groups.into_iter().flatten() {
                if session <= 0 || group <= 1 {
                    continue;
                }
                if unsafe { libc::getsid(group) } != session
                    || unsafe { libc::getpgid(group) } != group
                {
                    continue;
                }
                let result = unsafe { libc::kill(-group, libc::SIGKILL) };
                if result != 0 {
                    let error = std::io::Error::last_os_error();
                    if error.raw_os_error() != Some(libc::ESRCH) {
                        log::warn!("Terminal process group cleanup ({group}): {error}");
                    }
                }
            }
        }
    }
    if let Err(error) = resources.child.kill() {
        log::warn!(target: "terminal", "session child termination failed id={id} pid={pid:?}: {error}");
    }
    log::info!(target: "terminal", "session termination requested id={id} pid={pid:?}");
    // 退出只等待进程终止，不等待可能阻塞的 wait 和 PTY 释放。
    drop(resources.termination);
    log::info!(target: "terminal", "session child wait begin id={id} pid={pid:?}");
    if let Err(error) = resources.child.wait() {
        log::warn!(target: "terminal", "Cannot reap terminal process pid={pid:?} elapsed_ms={}: {error}", started_at.elapsed().as_millis());
    }
    log::info!(target: "terminal", "session child wait complete id={id} pid={pid:?} elapsed_ms={}", started_at.elapsed().as_millis());
    log::info!(target: "terminal", "session PTY release begin id={id} pid={pid:?} master_refs={} writer_refs={}", Arc::strong_count(&resources.master), Arc::strong_count(&resources.writer));
    // 先关闭输入，解除 ConPTY 对光标位置等终端响应的等待，再关闭控制句柄。
    drop(resources.writer);
    drop(resources.master);
    drop(resources.child);
    log::info!(target: "terminal", "session cleanup worker complete id={id} pid={pid:?} elapsed_ms={}", started_at.elapsed().as_millis());
}

#[cfg(windows)]
mod windows_job {
    use std::{ffi::c_void, mem, sync::Mutex};
    use windows_sys::Win32::{
        Foundation::{CloseHandle, HANDLE},
        System::{
            JobObjects::{
                AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_BREAKAWAY_OK,
                JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
                JobObjectExtendedLimitInformation, SetInformationJobObject, TerminateJobObject,
            },
            Threading::{
                OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SET_QUOTA,
                PROCESS_TERMINATE,
            },
        },
    };

    static JOBS: Mutex<Vec<(u32, usize)>> = Mutex::new(Vec::new());

    pub fn assign(pid: u32) {
        unsafe {
            let process = OpenProcess(
                PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE | PROCESS_SET_QUOTA,
                0,
                pid,
            );
            if process.is_null() {
                log::warn!(
                    "Cannot open terminal process {pid} for Job Object: {}",
                    std::io::Error::last_os_error()
                );
                return;
            }
            let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
            if job.is_null() {
                CloseHandle(process);
                log::warn!(
                    "Cannot create terminal Job Object: {}",
                    std::io::Error::last_os_error()
                );
                return;
            }
            let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = mem::zeroed();
            limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            // 仅单独启动的项目请求脱离作业；shell 及其
            // 后代仍继承此作业，以便崩溃时清理。
            if pid == std::process::id() {
                limits.BasicLimitInformation.LimitFlags |= JOB_OBJECT_LIMIT_BREAKAWAY_OK;
            }
            let configured = SetInformationJobObject(
                job,
                JobObjectExtendedLimitInformation,
                &limits as *const _ as *const c_void,
                mem::size_of_val(&limits) as u32,
            ) != 0;
            let assigned = configured && AssignProcessToJobObject(job, process) != 0;
            CloseHandle(process);
            if assigned {
                JOBS.lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .push((pid, job as usize));
            } else {
                CloseHandle(job);
                log::warn!(
                    "Cannot assign terminal process {pid} to Job Object: {}",
                    std::io::Error::last_os_error()
                );
            }
        }
    }

    pub fn terminate(pid: u32) {
        let job = {
            let mut jobs = JOBS.lock().unwrap_or_else(|e| e.into_inner());
            jobs.iter()
                .position(|(job_pid, _)| *job_pid == pid)
                .map(|index| jobs.remove(index).1)
        };
        if let Some(job) = job {
            let job = job as HANDLE;
            unsafe {
                if TerminateJobObject(job, 1) == 0 {
                    log::warn!(target: "terminal", "session job termination failed pid={pid} error={}", std::io::Error::last_os_error());
                }
                CloseHandle(job);
            }
        } else {
            use std::os::windows::process::CommandExt;
            match std::process::Command::new("taskkill.exe")
                .args(["/PID", &pid.to_string(), "/T", "/F"])
                .creation_flags(0x08000000)
                .output()
            {
                Ok(output) if output.status.success() => {}
                Ok(output) => log::warn!(
                    "Terminal process tree cleanup ({pid}): {}",
                    String::from_utf8_lossy(&output.stderr)
                ),
                Err(error) => log::warn!("Terminal process tree cleanup ({pid}): {error}"),
            }
        }
    }
}

#[derive(Clone)]
pub struct TerminalState(Arc<Mutex<HashMap<String, Session>>>, Arc<TerminalLifecycle>);

impl Default for TerminalState {
    fn default() -> Self {
        // 创建 shell 前先绑定宿主，确保子进程即使在
        // 分配会话作业之前也能继承崩溃清理机制。
        #[cfg(windows)]
        windows_job::assign(std::process::id());
        Self(Arc::default(), Arc::default())
    }
}

impl TerminalState {
    fn register(&self, session: Session) -> Result<(), Session> {
        let lifecycle = self.1.state.lock().unwrap_or_else(|e| e.into_inner());
        if lifecycle.exiting || lifecycle.closed_windows.contains(&session.owner) {
            return Err(session);
        }
        self.0
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(session.id.clone(), session);
        Ok(())
    }

    pub fn close_window(&self, owner: &str) {
        // 与启动登记共用锁，关闭标记发布后不允许再登记此窗口的会话。
        let mut lifecycle = self.1.state.lock().unwrap_or_else(|e| e.into_inner());
        lifecycle.closed_windows.insert(owner.into());
        let removed = {
            let mut sessions = self.0.lock().unwrap_or_else(|error| error.into_inner());
            let ids: Vec<_> = sessions
                .iter()
                .filter(|(_, session)| session.owner == owner)
                .map(|(id, _)| id.clone())
                .collect();
            ids.into_iter()
                .filter_map(|id| sessions.remove(&id))
                .collect::<Vec<_>>()
        };
        drop(lifecycle);
        drop(removed);
    }
    pub fn shutdown(&self) {
        log::info!(target: "terminal", "terminal shutdown begin");
        self.1
            .state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .exiting = true;
        // Tauri 退出时可能不会释放其托管状态。
        let sessions =
            std::mem::take(&mut *self.0.lock().unwrap_or_else(|error| error.into_inner()));
        drop(sessions);
        self.1.wait_for_termination();
        log::info!(target: "terminal", "terminal shutdown termination complete");
    }
}

fn read_history(conn: &rusqlite::Connection) -> Result<Vec<String>, String> {
    let mut statement = conn
        .prepare_cached("SELECT command FROM terminal_history ORDER BY position")
        .map_err(|error| error.to_string())?;
    statement
        .query_map([], |row| row.get(0))
        .map_err(|error| error.to_string())?
        .collect::<Result<Vec<String>, _>>()
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub fn load_terminal_history() -> Result<Vec<String>, String> {
    crate::core::db::with_global_db(|conn| read_history(conn))
}

#[tauri::command]
pub fn delete_terminal_history(command: String) -> Result<Vec<String>, String> {
    crate::core::db::with_global_db(|conn| {
        conn.execute("DELETE FROM terminal_history WHERE command=?1", [command])
            .map_err(|error| error.to_string())?;
        read_history(conn)
    })
}

#[tauri::command]
pub fn save_terminal_history(command: String) -> Result<Vec<String>, String> {
    crate::core::db::with_global_db(|conn| save_history(conn, command.trim()))
}

fn save_history(conn: &mut rusqlite::Connection, command: &str) -> Result<Vec<String>, String> {
    if command.is_empty() || command.contains(['\r', '\n', '\0']) {
        return read_history(conn);
    }
    let tx = conn
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(|error| error.to_string())?;
    let mut history = read_history(&tx)?;
    history.retain(|entry| entry != command);
    history.insert(0, command.to_owned());
    history.truncate(2000);
    tx.execute("DELETE FROM terminal_history", [])
        .map_err(|e| e.to_string())?;
    {
        let mut insert = tx
            .prepare_cached("INSERT INTO terminal_history(command,position) VALUES (?1,?2)")
            .map_err(|error| error.to_string())?;
        for (position, command) in history.iter().enumerate() {
            insert
                .execute(rusqlite::params![command, position as i64])
                .map_err(|error| error.to_string())?;
        }
    }
    tx.commit().map_err(|e| e.to_string())?;
    Ok(history)
}

#[cfg(windows)]
fn canonicalize_launcher(path: &std::path::Path) -> std::io::Result<std::path::PathBuf> {
    // 遍历每个重解析点前先解析它；直接打开整个路径
    // 可能因目录联接而报 ERROR_UNTRUSTED_MOUNT_POINT。
    let mut path = std::path::absolute(path)?;
    for _ in 0..64 {
        let mut prefix = std::path::PathBuf::new();
        let mut components = path.components();
        let mut redirected = false;
        while let Some(component) = components.next() {
            prefix.push(component);
            if std::fs::symlink_metadata(&prefix)?.file_type().is_symlink() {
                let target = std::fs::read_link(&prefix)?;
                prefix.pop();
                path = prefix.join(target).join(components.as_path());
                redirected = true;
                break;
            }
        }
        if !redirected {
            return std::fs::canonicalize(path);
        }
    }
    Err(std::io::Error::new(
        std::io::ErrorKind::InvalidData,
        "启动程序路径包含过多链接或循环链接",
    ))
}

fn resolve_terminal_command(command: &str, cwd: Option<&str>) -> Result<String, String> {
    if command.trim().is_empty() {
        return Ok(command.into());
    }
    // 解析首个命令，不执行已配置的启动命令。
    #[cfg(windows)]
    let mut probe = {
        use std::os::windows::process::CommandExt;
        let mut probe = std::process::Command::new("powershell.exe");
        probe.creation_flags(0x08000000);
        probe.args(["-NoLogo", "-NonInteractive", "-Command", r#"
            chcp 65001 > $null
            [Console]::InputEncoding = New-Object System.Text.UTF8Encoding($false)
            [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
            $OutputEncoding = New-Object System.Text.UTF8Encoding($false)
            $tokens = $null; $errors = $null
            $ast = [System.Management.Automation.Language.Parser]::ParseInput($env:NEXUSDESK_STARTUP_COMMAND, [ref]$tokens, [ref]$errors)
            if ($errors.Count) { [Console]::Error.Write('启动命令语法错误'); exit 2 }
            $first = $ast.Find({ param($node) $node -is [System.Management.Automation.Language.CommandAst] }, $true)
            if ($null -eq $first) { exit 0 }
            $name = $first.GetCommandName()
            if (-not $name) { [Console]::Error.Write('无法检测动态命令，请使用明确的工具名称或路径'); exit 2 }
            $resolved = Get-Command -Name $name -ErrorAction SilentlyContinue | Select-Object -First 1
            if ($name -eq 'codex' -and $env:NEXUSDESK_BUNDLED_CODEX) {
                $resolved = Get-Item -LiteralPath $env:NEXUSDESK_BUNDLED_CODEX
            }
            if (-not $resolved -and $name -eq 'codex') {
                $resolved = Get-Command -Name 'codex-*-pc-windows-msvc.exe' -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
            }
            if (-not $resolved) {
                [Console]::Error.Write(('未找到命令 {0}。请先安装对应 CLI 并将其加入 PATH，或在命令行工具设置中修改启动命令。安装后请重启 NexusDesk。' -f $name)); exit 1
            }
            if ($resolved.CommandType -eq 'Application' -and $resolved.Path.EndsWith('.exe', [StringComparison]::OrdinalIgnoreCase)) {
                $shim = [IO.Path]::ChangeExtension($resolved.Path, '.shim')
                if (Test-Path -LiteralPath $shim -PathType Leaf) {
                    $metadata = Get-Content -LiteralPath $shim -Raw
                    $target = [regex]::Match($metadata, '(?m)^\s*path\s*=\s*"([^"\r\n]+)"\s*$')
                    $arguments = [regex]::Match($metadata, '(?m)^\s*args\s*=\s*(.+)$')
                    # 带有自身参数的垫片程序必须保留其包装语义。
                    if ($target.Success -and (-not $arguments.Success -or $arguments.Groups[1].Value.Trim() -eq '""')) {
                        $path = [Environment]::ExpandEnvironmentVariables($target.Groups[1].Value)
                        if (-not [IO.Path]::IsPathRooted($path)) { $path = Join-Path (Split-Path $shim) $path }
                        $element = $first.CommandElements[0].Extent
                        $prefix = $env:NEXUSDESK_STARTUP_COMMAND.Substring(0, $element.StartOffset)
                        if ($first.InvocationOperator.ToString() -eq 'Unknown') { $prefix += '& ' }
                        @{ path = $path; prefix = $prefix; suffix = $env:NEXUSDESK_STARTUP_COMMAND.Substring($element.EndOffset) } | ConvertTo-Json -Compress
                    }
                }
            }
        "#]);
        probe.env("NEXUSDESK_STARTUP_COMMAND", command);
        if is_codex_command(command) {
            crate::commands::desktop::software_manager::configure_codex_probe(&mut probe)?;
        }
        configure_windows_utf8_command(&mut probe);
        probe
    };
    #[cfg(not(windows))]
    let mut probe = {
        // 保留带引号的可执行文件路径，检测期间绝不求值展开表达式。
        let mut executable = String::new();
        let mut quote = None;
        for ch in command.trim().chars() {
            if let Some(delimiter) = quote {
                if ch == delimiter {
                    quote = None;
                } else {
                    executable.push(ch);
                }
            } else if ch == '\'' || ch == '"' {
                quote = Some(ch);
            } else if ch.is_whitespace() || matches!(ch, ';' | '|' | '&') {
                break;
            } else {
                executable.push(ch);
            }
        }
        if quote.is_some() || executable.is_empty() {
            return Err("请使用明确的工具名称或路径作为启动命令".into());
        }
        let mut probe =
            std::process::Command::new(std::env::var("SHELL").unwrap_or_else(|_| "/bin/sh".into()));
        probe.args([
            "-c",
            "command -v -- \"$1\" >/dev/null 2>&1",
            "nexusdesk-check",
            &executable,
        ]);
        probe
    };
    if let Some(path) = cwd {
        probe.current_dir(path);
    }
    let output = probe
        .output()
        .map_err(|error| format!("无法检测启动命令：{error}"))?;
    if output.status.success() {
        #[cfg(windows)]
        if !output.stdout.is_empty() {
            #[derive(serde::Deserialize)]
            struct ShimTarget {
                path: String,
                prefix: String,
                suffix: String,
            }
            let target: ShimTarget = serde_json::from_slice(&output.stdout)
                .map_err(|error| format!("无法解析启动程序：{error}"))?;
            let path =
                canonicalize_launcher(std::path::Path::new(&target.path)).map_err(|error| {
                    format!(
                        "启动程序目标不可用：{}：{error}。请修复或重新安装对应 CLI。",
                        target.path
                    )
                })?;
            // PowerShell 需要普通 DOS 或 UNC 路径，而非逐字路径。
            let path = path.to_string_lossy();
            let path = path
                .strip_prefix(r"\\?\UNC\")
                .map(|p| format!(r"\\{p}"))
                .unwrap_or_else(|| path.strip_prefix(r"\\?\").unwrap_or(&path).to_owned());
            return Ok(format!(
                "{}'{}'{}",
                target.prefix,
                path.replace("'", "''"),
                target.suffix
            ));
        }
        return Ok(command.into());
    }
    let detail = String::from_utf8_lossy(&output.stderr).trim().to_owned();
    Err(if detail.is_empty() {
        "未找到启动命令。请安装对应 CLI 并将其加入 PATH，或在命令行工具设置中修改启动命令。安装后请重启 NexusDesk。".into()
    } else {
        detail
    })
}

fn validate_terminal_command(command: &str, cwd: Option<&str>) -> Result<(), String> {
    resolve_terminal_command(command, cwd).map(|_| ())
}

#[tauri::command]
pub async fn check_terminal_command(command: String, cwd: Option<String>) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        validate_terminal_command(&command, cwd.as_deref())
    })
    .await
    .map_err(|error| error.to_string())?
}

#[cfg(windows)]
fn configure_windows_utf8_command(cmd: &mut std::process::Command) {
    cmd.env("LANG", "en_US.UTF-8");
    cmd.env("LC_ALL", "en_US.UTF-8");
    cmd.env("PYTHONUTF8", "1");
    cmd.env("PYTHONIOENCODING", "utf-8");
    cmd.env("NODE_CLI_FORCE_UTF8", "1");
    cmd.env("NEXUSDESK_UTF8", "1");
}

#[cfg(windows)]
fn configure_windows_utf8_builder(cmd: &mut CommandBuilder) {
    cmd.env("LANG", "en_US.UTF-8");
    cmd.env("LC_ALL", "en_US.UTF-8");
    cmd.env("PYTHONUTF8", "1");
    cmd.env("PYTHONIOENCODING", "utf-8");
    cmd.env("NODE_CLI_FORCE_UTF8", "1");
    cmd.env("NEXUSDESK_UTF8", "1");
}

#[cfg(windows)]
fn enforce_utf8_console() {
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn SetConsoleCP(code_page: u32) -> i32;
        fn SetConsoleOutputCP(code_page: u32) -> i32;
    }
    const CP_UTF8: u32 = 65001;
    // 尽力设置编码：GUI 进程可能没有附加控制台；
    // 子 shell 也会在 ConPTY 创建后初始化自身编码。
    unsafe {
        SetConsoleCP(CP_UTF8);
        SetConsoleOutputCP(CP_UTF8);
    }
}

// 在进程外解析字面形式的原生命令调用，避免在将控制权
// 交给 TUI 前让 shell 在 PTY 中渲染；复杂 shell 表达式保留原有语义。
#[cfg(windows)]
#[derive(serde::Deserialize)]
pub(in crate::commands) struct WindowsInvocation {
    pub path: String,
    pub arguments: Vec<String>,
}

#[cfg(windows)]
pub(in crate::commands) fn resolve_windows_invocation(
    command: &str,
    cwd: Option<&str>,
) -> Result<Option<WindowsInvocation>, String> {
    use std::os::windows::process::CommandExt;
    if command.trim().is_empty() {
        return Ok(None);
    }
    let mut probe = std::process::Command::new("powershell.exe");
    probe.creation_flags(0x08000000);
    probe.args(["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", r#"
        chcp 65001 > $null
        [Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
        [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
        $OutputEncoding = [Text.UTF8Encoding]::new($false)
        $tokens = $null; $errors = $null
        $ast = [Management.Automation.Language.Parser]::ParseInput($env:NEXUSDESK_STARTUP_COMMAND, [ref]$tokens, [ref]$errors)
        if ($errors.Count -or $ast.EndBlock.Statements.Count -ne 1) { exit 0 }
        $pipeline = $ast.EndBlock.Statements[0]
        if ($pipeline -isnot [Management.Automation.Language.PipelineAst] -or $pipeline.PipelineElements.Count -ne 1) { exit 0 }
        $call = $pipeline.PipelineElements[0]
        if ($call -isnot [Management.Automation.Language.CommandAst] -or $call.Redirections.Count -or $call.InvocationOperator.ToString() -eq 'Dot') { exit 0 }
        $values = @()
        foreach ($element in $call.CommandElements) {
            if ($element -is [Management.Automation.Language.StringConstantExpressionAst]) { $values += $element.Value }
            elseif ($element -is [Management.Automation.Language.CommandParameterAst] -and $null -eq $element.Argument) { $values += $element.Extent.Text }
            else { exit 0 }
        }
        $arguments = @($values | Select-Object -Skip 1)
        if ($values[0] -eq 'codex' -and $env:NEXUSDESK_BUNDLED_CODEX) {
            @{ path = $env:NEXUSDESK_BUNDLED_CODEX; arguments = @($arguments) } | ConvertTo-Json -Compress
            exit 0
        }
        $resolved = Get-Command -Name $values[0] -ErrorAction SilentlyContinue | Select-Object -First 1
        if (-not $resolved -and $values[0] -eq 'codex') {
            $resolved = Get-Command -Name 'codex-*-pc-windows-msvc.exe' -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
        }
        if (-not $resolved) { exit 0 }
        $path = $resolved.Path
        if ($path -and [IO.Path]::GetExtension($path) -in @('.ps1', '.cmd')) {
            # npm 的 Codex 启动器在垫片程序旁有固定的 JS 入口。
            $entry = Join-Path (Split-Path $path) 'node_modules/@openai/codex/bin/codex.js'
            if ([IO.Path]::GetFileNameWithoutExtension($path) -ne 'codex' -or -not (Test-Path -LiteralPath $entry -PathType Leaf)) { exit 0 }
            $node = Get-Command node.exe -ErrorAction SilentlyContinue | Select-Object -First 1
            if (-not $node) { exit 0 }
            $path = $node.Path; $arguments = @($entry) + $arguments
        }
        if (-not $path -or -not $path.EndsWith('.exe', [StringComparison]::OrdinalIgnoreCase)) { exit 0 }
        # 让下方的 shell 引导逻辑初始化 PowerShell 编码，
        # 否则直接创建的 PowerShell 会继承系统代码页（通常为 GBK），
        # 其文本被终端按 UTF-8 解码后将产生乱码。
        if ([IO.Path]::GetFileName($path) -match '^(powershell|pwsh)\.exe$') { exit 0 }
        @{ path = $path; arguments = @($arguments) } | ConvertTo-Json -Compress
    "#]);
    configure_windows_utf8_command(&mut probe);
    if is_codex_command(command) {
        crate::commands::desktop::software_manager::configure_codex_probe(&mut probe)?;
    }
    probe.env("NEXUSDESK_STARTUP_COMMAND", command);
    if let Some(cwd) = cwd {
        probe.current_dir(cwd);
    }
    let output = probe.output().map_err(|error| error.to_string())?;
    if !output.status.success() {
        return Err(String::from_utf8_lossy(&output.stderr).into_owned());
    }
    if output.stdout.is_empty() {
        return Ok(None);
    }
    serde_json::from_slice(&output.stdout).map_err(|error| error.to_string())
}

#[cfg(windows)]
fn direct_terminal_command(
    command: &str,
    cwd: Option<&str>,
    overrides: &[String],
) -> Result<Option<CommandBuilder>, String> {
    let Some(invocation) = resolve_windows_invocation(command, cwd)? else {
        return Ok(None);
    };
    let mut cmd = CommandBuilder::new(invocation.path);
    let mut arguments = invocation.arguments;
    let offset = usize::from(arguments.first().is_some_and(|arg| {
        arg.replace('\\', "/")
            .ends_with("/@openai/codex/bin/codex.js")
    }));
    arguments.splice(offset..offset, overrides.iter().cloned());
    cmd.args(arguments);
    Ok(Some(cmd))
}

#[cfg(windows)]
fn load_bundled_conpty() -> Result<(), String> {
    use std::{os::windows::ffi::OsStrExt, sync::OnceLock};
    use windows_sys::Win32::System::LibraryLoader::{
        LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR, LOAD_LIBRARY_SEARCH_SYSTEM32, LoadLibraryExW,
    };

    static LOADED: OnceLock<Result<(), String>> = OnceLock::new();
    LOADED
        .get_or_init(|| {
            let executable = std::env::current_exe().map_err(|error| error.to_string())?;
            let dll = if cfg!(dev) {
                executable.with_file_name("conpty.dll")
            } else {
                executable
                    .with_file_name("runtime")
                    .join("conpty/conpty.dll")
            };
            let path: Vec<u16> = dll.as_os_str().encode_wide().chain(Some(0)).collect();
            // 预加载随应用分发的 DLL，使 portable-pty 按模块名加载时复用同一实例。
            let module = unsafe {
                LoadLibraryExW(
                    path.as_ptr(),
                    std::ptr::null_mut(),
                    LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR | LOAD_LIBRARY_SEARCH_SYSTEM32,
                )
            };
            if module.is_null() {
                return Err(format!(
                    "无法加载 ConPTY 运行库 {}：{}",
                    dll.display(),
                    std::io::Error::last_os_error()
                ));
            }
            Ok(())
        })
        .clone()
}

#[tauri::command]
#[expect(
    clippy::too_many_arguments,
    reason = "保留 Tauri 命令参数协议，避免改变前端调用及注入状态"
)]
pub async fn start_terminal(
    window: tauri::Window,
    id: String,
    cwd: Option<String>,
    command: String,
    cols: u16,
    rows: u16,
    pixel_width: Option<u16>,
    pixel_height: Option<u16>,
    on_event: Channel<Response>,
    state: State<'_, TerminalState>,
    output_state: State<'_, TerminalOutputState>,
    proxy_state: State<'_, crate::commands::codex::codex_proxy::CodexProxyState>,
    workspace_root: Option<String>,
    browser_automation: Option<bool>,
) -> Result<(), String> {
    let state = state.inner().clone();
    let output_state = output_state.inner().clone();
    let startup = state.1.start(window.label())?;
    let is_codex = is_codex_command(&command);
    let command = if command.trim().eq_ignore_ascii_case("codex") {
        "codex --no-alt-screen".to_owned()
    } else {
        command
    };
    let overrides = if is_codex {
        crate::commands::codex::codex_proxy::prepare_launch(
            window.app_handle().clone(),
            id.clone(),
            cwd.clone().or_else(|| workspace_root.clone()),
            workspace_root.clone(),
            &proxy_state,
            browser_automation.unwrap_or(false),
        )
        .await?
    } else {
        Vec::new()
    };
    tauri::async_runtime::spawn_blocking(move || {
        let _startup = startup;
        let started_at = Instant::now();
        let _watchdog = watch_terminal_operation(&id, "startup");
        log::info!(target: "terminal", "session startup begin id={id} owner={}", window.label());

        if is_codex {
            crate::commands::codex::codex_diagnostics::event("terminal.codex_launch", serde_json::json!({
                "terminalId": id, "owner": window.label(), "cwd": cwd,
                "codexHome": std::env::var_os("CODEX_HOME").map(std::path::PathBuf::from),
            }));
        }
        let command = resolve_terminal_command(&command, cwd.as_deref())?;
        #[cfg(windows)]
        {
            load_bundled_conpty()?;
            enforce_utf8_console();
        }
        let pair = native_pty_system()
            .openpty(PtySize {
                rows: rows.max(1),
                cols: cols.max(1),
                pixel_width: pixel_width.unwrap_or(0),
                pixel_height: pixel_height.unwrap_or(0),
            })
            .map_err(|e| e.to_string())?;
        #[cfg(windows)]
        let mut cmd = if let Some(cmd) = direct_terminal_command(&command, cwd.as_deref(), &overrides)? {
            cmd
        } else {
            if is_codex { return Err("Codex 捕获会话需要字面形式的可执行文件和参数".into()); }

            let mut cmd = CommandBuilder::new("powershell.exe");
            cmd.arg("-NoLogo");
            // 让 Windows 控制台代码页与现代命令行工具的
            // UTF-8 输出保持一致；设置 .NET 编码也可使 PowerShell 自身的
            // 标准输入输出处理与 PTY 字节流一致。
            // 保持脚本固定，通过环境变量传递启动命令，避免 PowerShell 二次解析引号。
            let initialize_utf8 = "chcp 65001 > $null; [Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false); [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); $OutputEncoding = [System.Text.UTF8Encoding]::new($false); $env:PYTHONUTF8 = '1'; $env:PYTHONIOENCODING = 'utf-8'; $env:NEXUSDESK_UTF8 = '1'";
            let run_startup = "if ($env:NEXUSDESK_STARTUP_COMMAND) { & ([scriptblock]::Create($env:NEXUSDESK_STARTUP_COMMAND)) }";
            let report_working_directory = r#"$global:NEXUSDESK_ORIGINAL_PROMPT = $function:prompt; function global:prompt { $prompt = & $global:NEXUSDESK_ORIGINAL_PROMPT; $location = Get-Location; if ($location.Provider.Name -eq 'FileSystem') { $uri = [System.Uri]::new($location.ProviderPath).AbsoluteUri; [Console]::Write("$([char]27)]7;$uri$([char]7)") }; $prompt }"#;
            cmd.arg("-NoExit");
            cmd.arg("-Command");
            cmd.arg(format!("{initialize_utf8}; {run_startup}; {report_working_directory}"));
            cmd
        };
        #[cfg(not(windows))]
        let mut cmd = if is_codex {
            let values = literal_arguments(&command)?;
            let mut cmd = CommandBuilder::new(&values[0]);
            cmd.args(&overrides);
            cmd.args(&values[1..]);
            cmd
        } else {
            let mut cmd =
                CommandBuilder::new(std::env::var("SHELL").unwrap_or_else(|_| "/bin/sh".into()));
            if !command.trim().is_empty() {
                cmd.arg("-c");
                cmd.arg(&command);
            } else {
                cmd.arg("-l");
            }
            cmd
        };
        if let Some(path) = cwd {
            cmd.cwd(path);
        }
        if let Some(endpoint) = crate::cli::desktop_endpoint() {
            cmd.env("NEXUSDESK_CLI_ENDPOINT", endpoint);
            cmd.env("NEXUSDESK_CLI_WINDOW", window.label());
            if let Ok(executable) = std::env::current_exe() {
                cmd.env("NEXUSDESK_CLI", &executable);
                if let Some(directory) = executable.parent() {
                    let inherited = std::env::var_os("PATH").unwrap_or_default();
                    if let Ok(path) = std::env::join_paths(
                        std::iter::once(directory.to_path_buf()).chain(std::env::split_paths(&inherited)),
                    ) {
                        cmd.env("PATH", path);
                    }
                }
            }
        }
        cmd.env("TERM", "xterm-256color");
        cmd.env("COLORTERM", "truecolor");
        #[cfg(windows)]
        configure_windows_utf8_builder(&mut cmd);
        // 即使 Windows 系统区域设置使用 GBK，也让常见运行时保持 UTF-8。
        #[cfg(not(windows))]
        cmd.env("LANG", "en_US.UTF-8");
        #[cfg(not(windows))]
        cmd.env("LC_ALL", "en_US.UTF-8");
        #[cfg(not(windows))]
        cmd.env("PYTHONUTF8", "1");
        #[cfg(not(windows))]
        cmd.env("PYTHONIOENCODING", "utf-8");
        #[cfg(not(windows))]
        cmd.env("NODE_CLI_FORCE_UTF8", "1");
        #[cfg(windows)]
        cmd.env("WT_SESSION", "1");
        #[cfg(windows)]
        if !command.trim().is_empty() {
            // 将命令作为数据传递，避免把引号和转义符拼入固定的 PowerShell 启动脚本。
            cmd.env("NEXUSDESK_STARTUP_COMMAND", &command);
        }
        let writer = pair.master.take_writer().map_err(|e| e.to_string())?;
        let mut reader = pair.master.try_clone_reader().map_err(|e| e.to_string())?;
        if is_codex && let Some(root) = workspace_root.as_deref() {
            crate::core::fs::prepare_workspace_history(
                root,
                window.app_handle().clone(),
                &window.state::<crate::core::fs::WatcherState>(),
            )?;
        }
        let output = output_state.open(window.label(), &id, on_event)?;
        let child = match pair.slave.spawn_command(cmd) {
            Ok(child) => child,
            Err(error) => {
                output_state.close(window.label(), &id);
                return Err(error.to_string());
            }
        };
        drop(pair.slave);
        #[cfg(windows)]
        if let Some(pid) = child.process_id() {
            windows_job::assign(pid);
        }
        let sessions = state.0.clone();
        let pid = child.process_id();
        log::info!(target: "terminal", "session started id={id} owner={} kind={} pid={pid:?} cols={} rows={} startup_ms={}", window.label(), if is_codex { "codex" } else { "shell" }, cols.max(1), rows.max(1), started_at.elapsed().as_millis());
        let session = Session {
            id: id.clone(),
            owner: window.label().into(),
            pid,
            resources: Some(SessionResources {
                termination: state.1.cleanup(),
                master: Arc::new(Mutex::new(pair.master)),
                writer: Arc::new(Mutex::new(writer)),
                child,
            }),
        };
        let rejected = state.register(session).err();
        if rejected.is_some() {
            output_state.close(window.label(), &id);
        }
        // shell 可能在后代进程仍持有 PTY 输出时退出。
        // 独立于读取端 EOF 轮询主进程，确保这种情况下
        // 也能回收句柄和后代进程。
        let monitor_sessions = Arc::downgrade(&sessions);
        let monitor_id = id.clone();
        std::thread::spawn(move || {
            loop {
                std::thread::sleep(std::time::Duration::from_millis(100));
                let Some(sessions) = monitor_sessions.upgrade() else {
                    break;
                };
                let removed = {
                    let mut sessions = sessions.lock().unwrap_or_else(|e| e.into_inner());
                    let Some(session) = sessions.get_mut(&monitor_id) else {
                        break;
                    };
                    if session.pid != pid {
                        break;
                    }
                    let Some(resources) = session.resources.as_mut() else {
                        break;
                    };
                    match resources.child.try_wait() {
                        Ok(Some(status)) => {
                            log::info!(target: "terminal", "session process exited id={monitor_id} pid={pid:?} status={status} lifetime_ms={}", started_at.elapsed().as_millis());
                            sessions.remove(&monitor_id)
                        }
                        Ok(None) => None,
                        Err(error) => {
                            log::warn!("Cannot poll terminal process: {error}");
                            sessions.remove(&monitor_id)
                        }
                    }
                };
                if removed.is_some() {
                    drop(removed);
                    break;
                }
            }
        });
        std::thread::spawn(move || {
            pump_terminal_output(&mut *reader, output, &id, started_at, || {
                drop(detach_session(&sessions, &id, pid));
            });
            drop(detach_session(&sessions, &id, pid));
        });
        // 先启动读取线程排空输出，再清理被窗口关闭取消的启动。
        if let Some(session) = rejected {
            drop(session);
            return Err("终端窗口已关闭".into());
        }
        Ok(())
    }).await.map_err(|error| error.to_string())?
}

fn detach_session(
    sessions: &Mutex<HashMap<String, Session>>,
    id: &str,
    pid: Option<u32>,
) -> Option<Session> {
    let mut sessions = sessions.lock().unwrap_or_else(|e| e.into_inner());
    if sessions.get(id).is_some_and(|session| session.pid == pid) {
        sessions.remove(id)
    } else {
        None
    }
}

fn pump_terminal_output(
    reader: &mut dyn Read,
    output: tokio::sync::mpsc::Sender<Vec<u8>>,
    id: &str,
    started_at: Instant,
    on_disconnect: impl FnOnce(),
) {
    let mut on_disconnect = Some(on_disconnect);
    let mut buffer = [0u8; READ_SIZE];
    let mut total_bytes = 0u64;
    let mut last_report = Instant::now();
    let mut draining = false;
    let mut discarded_bytes = 0u64;
    loop {
        match reader.read(&mut buffer) {
            Ok(0) => break,
            Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(error) => {
                log::info!(target: "terminal", "session output read ended id={id} draining={draining} kind={:?} os={:?}", error.kind(), error.raw_os_error());
                break;
            }
            Ok(count) => {
                total_bytes += count as u64;
                if draining {
                    discarded_bytes += count as u64;
                    continue;
                }
                if last_report.elapsed() >= std::time::Duration::from_secs(10) {
                    log::info!(target: "terminal", "session output id={id} bytes_total={total_bytes} interval_ms={}", last_report.elapsed().as_millis());
                    last_report = Instant::now();
                }
                let send_started = Instant::now();
                if output.blocking_send(buffer[..count].to_vec()).is_err() {
                    // 关闭前端通道后继续排空管道，否则 ClosePseudoConsole 可能等待输出而挂起。
                    log::info!(target: "terminal", "session output drain begin id={id} bytes_total={total_bytes}");
                    if let Some(disconnect) = on_disconnect.take() {
                        disconnect();
                    }
                    draining = true;
                    discarded_bytes += count as u64;
                    continue;
                }
                let blocked_ms = send_started.elapsed().as_millis();
                if blocked_ms >= 500 {
                    log::warn!(target: "terminal", "session output backpressure id={id} blocked_ms={blocked_ms} bytes_total={total_bytes}");
                }
            }
        }
    }
    log::info!(target: "terminal", "session output ended id={id} bytes_total={total_bytes} discarded_bytes={discarded_bytes} draining={draining} lifetime_ms={}", started_at.elapsed().as_millis());
}

#[tauri::command]
pub async fn write_terminal(
    id: String,
    data: String,
    input_batch: Option<u32>,
    state: State<'_, TerminalState>,
) -> Result<(), String> {
    let sessions = Arc::clone(&state.0);
    tauri::async_runtime::spawn_blocking(move || {
        let started_at = Instant::now();
        let _watchdog = watch_terminal_operation(&id, "input");
        let (writer, _master) = {
            let sessions = sessions.lock().map_err(|e| e.to_string())?;
            let resources = sessions
                .get(&id)
                .and_then(|session| session.resources.as_ref())
                .ok_or("终端会话已关闭")?;
            (resources.writer.clone(), resources.master.clone())
        };
        #[cfg(unix)]
        reset_terminal_after_interruption(&**_master.lock().map_err(|e| e.to_string())?);
        let mut writer = writer.lock().map_err(|e| e.to_string())?;
        let result = writer
            .write_all(data.as_bytes())
            .and_then(|_| writer.flush())
            .map_err(|e| e.to_string());
        let elapsed_ms = started_at.elapsed().as_millis();
        let interrupt = data.contains('\x03');
        if input_batch.is_some() || elapsed_ms >= 500 || result.is_err() || interrupt {
            log::info!(
                target: "terminal",
                "session input complete id={id} batch={input_batch:?} bytes={} interrupt={interrupt} elapsed_ms={elapsed_ms} error={:?}",
                data.len(),
                result.as_ref().err()
            );
        }
        result
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(unix)]
fn reset_terminal_after_interruption(master: &dyn MasterPty) {
    let Some(fd) = master.as_raw_fd() else {
        return;
    };
    let foreground = unsafe { libc::tcgetpgrp(fd) };
    let Some(shell_group) = master.process_group_leader() else {
        return;
    };
    if foreground != shell_group {
        return;
    }

    let mut attributes = unsafe { std::mem::zeroed::<libc::termios>() };
    if unsafe { libc::tcgetattr(fd, &mut attributes) } != 0 {
        return;
    }
    if attributes.c_lflag & libc::ISIG != 0 && attributes.c_lflag & libc::ICANON != 0 {
        return;
    }

    unsafe { libc::cfmakeraw(&mut attributes) };
    attributes.c_iflag |= libc::ICRNL | libc::IXON;
    attributes.c_oflag |= libc::OPOST;
    attributes.c_lflag |= libc::ISIG | libc::ICANON | libc::ECHO | libc::IEXTEN;
    attributes.c_cc[libc::VMIN] = 1;
    attributes.c_cc[libc::VTIME] = 0;
    if unsafe { libc::tcsetattr(fd, libc::TCSANOW, &attributes) } != 0 {
        log::debug!(
            "Cannot restore terminal attributes after interrupted foreground process: {}",
            std::io::Error::last_os_error()
        );
    }
}

#[tauri::command]
pub async fn resize_terminal(
    id: String,
    cols: u16,
    rows: u16,
    pixel_width: Option<u16>,
    pixel_height: Option<u16>,
    state: State<'_, TerminalState>,
) -> Result<(), String> {
    let sessions = Arc::clone(&state.0);
    tauri::async_runtime::spawn_blocking(move || {
        let _watchdog = watch_terminal_operation(&id, "resize");
        let master = {
            let sessions = sessions.lock().map_err(|e| e.to_string())?;
            sessions
                .get(&id)
                .and_then(|session| session.resources.as_ref())
                .ok_or("终端会话已关闭")?
                .master
                .clone()
        };
        let started_at = Instant::now();
        log::info!(target: "terminal", "session resize begin id={id} cols={cols} rows={rows}");
        let result = master.lock().map_err(|e| e.to_string())?
            .resize(PtySize {
                cols: cols.max(1),
                rows: rows.max(1),
                pixel_width: pixel_width.unwrap_or(0),
                pixel_height: pixel_height.unwrap_or(0),
            })
            .map_err(|e| e.to_string());
        log::info!(target: "terminal", "session resize complete id={id} elapsed_ms={} error={:?}", started_at.elapsed().as_millis(), result.as_ref().err());
        result
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn close_terminal(
    window: tauri::Window,
    id: String,
    state: State<'_, TerminalState>,
    output_state: State<'_, TerminalOutputState>,
) -> Result<(), String> {
    let started_at = Instant::now();
    output_state.close(window.label(), &id);
    let session = state.0.lock().map_err(|e| e.to_string())?.remove(&id);
    log::info!(target: "terminal", "session cleanup begin id={id} owner={} found={}", window.label(), session.is_some());
    drop(session);
    log::info!(target: "terminal", "session detached id={id} owner={} elapsed_ms={}", window.label(), started_at.elapsed().as_millis());
    Ok(())
}

#[cfg(not(windows))]
fn literal_arguments(command: &str) -> Result<Vec<String>, String> {
    let mut values = Vec::new();
    let mut value = String::new();
    let mut quote = None;
    let mut escaped = false;
    let mut active = false;
    for c in command.chars() {
        if escaped {
            value.push(c);
            escaped = false;
            continue;
        }
        if c == '\\' && quote != Some('\'') {
            escaped = true;
            active = true;
            continue;
        }
        if let Some(delimiter) = quote {
            if c == delimiter {
                quote = None;
            } else if delimiter == '"' && matches!(c, '$' | '`') {
                return Err("Codex 启动参数不支持 shell 展开".into());
            } else {
                value.push(c);
            }
        } else if c == '\'' || c == '"' {
            quote = Some(c);
            active = true;
        } else if c.is_whitespace() {
            if active {
                values.push(std::mem::take(&mut value));
                active = false;
            }
        } else if matches!(
            c,
            ';' | '|' | '&' | '<' | '>' | '$' | '`' | '*' | '?' | '(' | ')'
        ) {
            return Err("Codex 捕获会话需要字面形式的可执行文件和参数".into());
        } else {
            value.push(c);
            active = true;
        }
    }
    if quote.is_some() || escaped {
        return Err("Codex 启动参数引号或转义不完整".into());
    }
    if active {
        values.push(value);
    }
    if values.is_empty() {
        return Err("Codex 启动命令为空".into());
    }
    Ok(values)
}

fn is_codex_command(command: &str) -> bool {
    let launch =
        regex::Regex::new(r#"^\s*(?:&\s+)?(?:"([^"]+)"|'([^']+)'|([^\s;&|<>]+))(?:\s|$)"#).unwrap();
    let Some(captures) = launch.captures(command) else {
        return false;
    };
    let executable = (1..=3).find_map(|i| captures.get(i)).unwrap().as_str();
    regex::Regex::new(r"(?i)(?:^|[\\/])codex(?:-[\w-]+-pc-windows-msvc)?(?:\.(?:exe|cmd|ps1))?$")
        .unwrap()
        .is_match(executable)
}
