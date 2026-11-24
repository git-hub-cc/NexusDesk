use super::terminal_output::{READ_SIZE, TerminalOutputState};
use portable_pty::{Child, CommandBuilder, MasterPty, PtySize, native_pty_system};
use std::{
    collections::{HashMap, HashSet},
    io::{Read, Write},
    sync::{Arc, Condvar, Mutex},
    time::Instant,
};
use tauri::{
    State,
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
    termination: Option<LifecycleOperation>,
    id: String,
    owner: String,
    pid: Option<u32>,
    resources: Option<SessionResources>,
}

struct SessionResources {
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
        let termination = self.termination.take().expect("会话终止跟踪已存在");
        std::thread::spawn(move || cleanup_session(id, resources, termination));
    }
}

fn cleanup_session(id: String, mut resources: SessionResources, termination: LifecycleOperation) {
    let started_at = Instant::now();
    let pid = resources.child.process_id();
    let _watchdog = watch_terminal_operation(&id, "cleanup");
    log::info!(target: "terminal", "session cleanup worker begin id={id} pid={pid:?}");
    // Kill the entire process group on Unix and the assigned Job Object on
    // Windows before reaping the PTY leader.
    #[cfg(windows)]
    if let Some(pid) = pid {
        windows_job::terminate(pid);
    }
    #[cfg(unix)]
    if let Some(pid) = pid {
        let master = resources.master.lock().unwrap_or_else(|e| e.into_inner());
        // Query the still-owned PTY, rather than trusting a cached PID after
        // try_wait may have reaped the shell. kill(pid, 0) alone cannot
        // distinguish an unrelated process that reused that PID.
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
    drop(termination);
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
            // Only separately launched projects request breakaway. Shells and
            // their descendants still inherit this job for crash cleanup.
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
        // Bind the host before spawning shells: children inherit crash cleanup
        // even during the interval before their per-session job is assigned.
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
        // Tauri may exit without dropping its managed state.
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
    // Resolve each reparse point before traversing it. Opening the whole path
    // first can fail with ERROR_UNTRUSTED_MOUNT_POINT for Scoop's current junction.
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
    // Resolve the first command without executing the configured startup command.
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
                    # Shims with their own arguments must retain their wrapper semantics.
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
        configure_windows_utf8_command(&mut probe);
        probe
    };
    #[cfg(not(windows))]
    let mut probe = {
        // Preserve quoted executable paths; never evaluate expansions during detection.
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
            // PowerShell expects a regular DOS/UNC path rather than a verbatim path.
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
    // Best effort: GUI processes may have no attached console. The child shell
    // also initializes its own encodings after ConPTY has been created.
    unsafe {
        SetConsoleCP(CP_UTF8);
        SetConsoleOutputCP(CP_UTF8);
    }
}

// Parse literal native invocations out of process; never render a shell in PTY
// before handing control to a TUI. Complex shell expressions retain shell semantics.
#[cfg(windows)]
fn direct_terminal_command(
    command: &str,
    cwd: Option<&str>,
) -> Result<Option<CommandBuilder>, String> {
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
        $resolved = Get-Command -Name $values[0] -ErrorAction SilentlyContinue | Select-Object -First 1
        if (-not $resolved -and $values[0] -eq 'codex') {
            $resolved = Get-Command -Name 'codex-*-pc-windows-msvc.exe' -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
        }
        if (-not $resolved) { exit 0 }
        $path = $resolved.Path
        $arguments = @($values | Select-Object -Skip 1)
        if ($path -and [IO.Path]::GetExtension($path) -in @('.ps1', '.cmd')) {
            # npm's Codex launcher has a stable JS entry point beside its shim.
            $entry = Join-Path (Split-Path $path) 'node_modules/@openai/codex/bin/codex.js'
            if ([IO.Path]::GetFileNameWithoutExtension($path) -ne 'codex' -or -not (Test-Path -LiteralPath $entry -PathType Leaf)) { exit 0 }
            $node = Get-Command node.exe -ErrorAction SilentlyContinue | Select-Object -First 1
            if (-not $node) { exit 0 }
            $path = $node.Path; $arguments = @($entry) + $arguments
        }
        if (-not $path -or -not $path.EndsWith('.exe', [StringComparison]::OrdinalIgnoreCase)) { exit 0 }
        # Let the shell bootstrap below initialize PowerShell's encodings. A
        # directly spawned PowerShell otherwise inherits the system (often GBK)
        # code page and its text is decoded as garbled UTF-8 by the terminal.
        if ([IO.Path]::GetFileName($path) -match '^(powershell|pwsh)\.exe$') { exit 0 }
        @{ path = $path; arguments = @($arguments) } | ConvertTo-Json -Compress
    "#]);
    configure_windows_utf8_command(&mut probe);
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
    #[derive(serde::Deserialize)]
    struct Invocation {
        path: String,
        arguments: Vec<String>,
    }
    let invocation: Invocation =
        serde_json::from_slice(&output.stdout).map_err(|error| error.to_string())?;
    let mut cmd = CommandBuilder::new(invocation.path);
    cmd.args(invocation.arguments);
    Ok(Some(cmd))
}

#[tauri::command]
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
) -> Result<(), String> {
    let state = state.inner().clone();
    let output_state = output_state.inner().clone();
    let startup = state.1.start(window.label())?;
    tauri::async_runtime::spawn_blocking(move || {
        let _startup = startup;
        let started_at = Instant::now();
        let _watchdog = watch_terminal_operation(&id, "startup");
        log::info!(target: "terminal", "session startup begin id={id} owner={}", window.label());
        let is_codex = command.to_ascii_lowercase().contains("codex");
        let command = resolve_terminal_command(&command, cwd.as_deref())?;
        #[cfg(windows)]
        enforce_utf8_console();
        let pair = native_pty_system()
            .openpty(PtySize {
                rows: rows.max(1),
                cols: cols.max(1),
                pixel_width: pixel_width.unwrap_or(0),
                pixel_height: pixel_height.unwrap_or(0),
            })
            .map_err(|e| e.to_string())?;
        #[cfg(windows)]
        let mut cmd = if let Some(cmd) = direct_terminal_command(&command, cwd.as_deref())? {
            cmd
        } else {
            let mut cmd = CommandBuilder::new("powershell.exe");
            cmd.arg("-NoLogo");
            // Keep Windows console code pages aligned with UTF-8 output from modern
            // CLI tools. Setting the .NET encodings also makes PowerShell's own
            // stdin/stdout handling consistent with the PTY byte stream.
            // 保持脚本固定，通过环境变量传递启动命令，避免 PowerShell 二次解析引号。
            let initialize_utf8 = "chcp 65001 > $null; [Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false); [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); $OutputEncoding = [System.Text.UTF8Encoding]::new($false); $env:PYTHONUTF8 = '1'; $env:PYTHONIOENCODING = 'utf-8'; $env:NEXUSDESK_UTF8 = '1'";
            let run_startup = "if ($env:NEXUSDESK_STARTUP_COMMAND) { & ([scriptblock]::Create($env:NEXUSDESK_STARTUP_COMMAND)) }";
            cmd.arg("-NoExit");
            cmd.arg("-Command");
            cmd.arg(format!("{initialize_utf8}; {run_startup}"));
            cmd
        };
        #[cfg(not(windows))]
        let mut cmd = {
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
        cmd.env("TERM", "xterm-256color");
        cmd.env("COLORTERM", "truecolor");
        #[cfg(windows)]
        configure_windows_utf8_builder(&mut cmd);
        // Keep common runtimes on UTF-8 even when Windows uses a GBK system locale.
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
            termination: Some(state.1.cleanup()),
            id: id.clone(),
            owner: window.label().into(),
            pid,
            resources: Some(SessionResources {
                master: Arc::new(Mutex::new(pair.master)),
                writer: Arc::new(Mutex::new(writer)),
                child,
            }),
        };
        let rejected = state.register(session).err();
        if rejected.is_some() {
            output_state.close(window.label(), &id);
        }
        // The shell may exit while a descendant still holds the PTY output open.
        // Poll the leader independently of reader EOF so handles and descendants
        // are reclaimed even in that case.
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
                    match session.resources.as_mut().unwrap().child.try_wait() {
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
    state: State<'_, TerminalState>,
) -> Result<(), String> {
    let sessions = Arc::clone(&state.0);
    tauri::async_runtime::spawn_blocking(move || {
        let started_at = Instant::now();
        let _watchdog = watch_terminal_operation(&id, "input");
        let (writer, _master) = {
            let sessions = sessions.lock().map_err(|e| e.to_string())?;
            let session = sessions.get(&id).ok_or("终端会话已关闭")?;
            let resources = session.resources.as_ref().unwrap();
            (resources.writer.clone(), resources.master.clone())
        };
        #[cfg(unix)]
        reset_terminal_after_interruption(&**_master.lock().map_err(|e| e.to_string())?);
        let mut writer = writer.lock().map_err(|e| e.to_string())?;
        let result = writer
            .write_all(data.as_bytes())
            .and_then(|_| writer.flush())
            .map_err(|e| e.to_string());
        if started_at.elapsed().as_millis() >= 500 || result.is_err() || data.contains('\x03') {
            log::info!(target: "terminal", "session input complete id={id} bytes={} interrupt={} elapsed_ms={} error={:?}", data.len(), data.contains('\x03'), started_at.elapsed().as_millis(), result.as_ref().err());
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
            sessions.get(&id).ok_or("终端会话已关闭")?.resources.as_ref().unwrap().master.clone()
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

#[cfg(test)]
mod tests {
    use super::validate_terminal_command;

    #[test]
    fn closed_window_rejects_an_already_pending_startup() {
        let state = super::TerminalState(Default::default(), Default::default());
        let startup = state.1.start("project").unwrap();
        state.close_window("project");
        let session = super::Session {
            termination: Some(state.1.cleanup()),
            id: "pending".into(),
            owner: "project".into(),
            pid: None,
            resources: None,
        };
        assert!(state.register(session).is_err());
        assert!(state.0.lock().unwrap().is_empty());
        assert!(state.1.start("project").is_err());
        assert!(state.1.start("another-project").is_ok());
        drop(startup);
        state.shutdown();
    }

    #[test]
    fn shutdown_waits_for_pending_startup_and_detached_termination() {
        use std::{sync::mpsc, time::Duration};
        let state = super::TerminalState(Default::default(), Default::default());
        let startup = state.1.start("project").unwrap();
        let termination = state.1.cleanup();
        let (finished, completion) = mpsc::channel();
        let shutdown_state = state.clone();
        let worker = std::thread::spawn(move || {
            shutdown_state.shutdown();
            finished.send(()).unwrap();
        });
        assert!(completion.recv_timeout(Duration::from_millis(50)).is_err());
        drop(startup);
        assert!(completion.recv_timeout(Duration::from_millis(50)).is_err());
        drop(termination);
        completion.recv_timeout(Duration::from_secs(5)).unwrap();
        worker.join().unwrap();
        assert!(state.1.start("project").is_err());
    }

    #[test]
    fn closed_frontend_keeps_draining_pty_until_eof() {
        let bytes = vec![42; super::READ_SIZE * 40];
        let mut reader = std::io::Cursor::new(bytes);
        let (output, receiver) = tokio::sync::mpsc::channel(1);
        drop(receiver);
        let mut disconnected = false;
        super::pump_terminal_output(
            &mut reader,
            output,
            "drain-test",
            std::time::Instant::now(),
            || disconnected = true,
        );
        assert!(disconnected);
        assert_eq!(reader.position(), reader.get_ref().len() as u64);
    }

    #[cfg(windows)]
    #[tokio::test(flavor = "multi_thread")]
    async fn closing_live_conpty_detaches_promptly_and_drains_to_eof() {
        use super::*;
        let pair = native_pty_system().openpty(PtySize::default()).unwrap();
        let mut command = CommandBuilder::new("powershell.exe");
        command.args([
            "-NoLogo",
            "-NoProfile",
            "-Command",
            "[Console]::Write(('x' * 1048576)); Start-Sleep -Seconds 30",
        ]);
        let child = pair.slave.spawn_command(command).unwrap();
        drop(pair.slave);
        if let Some(pid) = child.process_id() {
            windows_job::assign(pid);
        }
        let mut reader = pair.master.try_clone_reader().unwrap();
        let writer = pair.master.take_writer().unwrap();
        let session = Session {
            termination: Some(Arc::new(TerminalLifecycle::default()).cleanup()),
            id: "live-conpty-test".into(),
            owner: "test".into(),
            pid: child.process_id(),
            resources: Some(SessionResources {
                master: Arc::new(Mutex::new(pair.master)),
                writer: Arc::new(Mutex::new(writer)),
                child,
            }),
        };
        let (output, mut receiver) = tokio::sync::mpsc::channel(1);
        let (finished, completion) = tokio::sync::oneshot::channel();
        std::thread::spawn(move || {
            pump_terminal_output(
                &mut *reader,
                output,
                "live-conpty-test",
                Instant::now(),
                || {},
            );
            let _ = finished.send(());
        });
        let first = tokio::time::timeout(std::time::Duration::from_secs(10), receiver.recv()).await;
        // 模拟终端完成 ConPTY 启动时的光标查询，再验证运行期间关闭。
        session
            .resources
            .as_ref()
            .unwrap()
            .writer
            .lock()
            .unwrap()
            .write_all(b"\x1b[1;1R")
            .unwrap();
        let running =
            tokio::time::timeout(std::time::Duration::from_secs(10), receiver.recv()).await;
        drop(receiver);
        let began = Instant::now();
        drop(session);
        assert!(began.elapsed() < std::time::Duration::from_secs(1));
        assert!(first.unwrap().is_some());
        assert!(running.unwrap().is_some());
        tokio::time::timeout(std::time::Duration::from_secs(10), completion)
            .await
            .unwrap()
            .unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn launcher_resolves_directory_junction_before_traversing() {
        let root = std::env::temp_dir().join(format!("nexusdesk-junction-{}", std::process::id()));
        let version = root.join("1.0");
        std::fs::create_dir_all(version.join("bin")).unwrap();
        std::fs::write(version.join("bin/tool.exe"), []).unwrap();
        let junction = root.join("current");
        let result = std::process::Command::new("cmd.exe")
            .args(["/D", "/C", "mklink", "/J"])
            .arg(&junction)
            .arg(&version)
            .output()
            .unwrap();
        assert!(result.status.success(), "{result:?}");
        let resolved = super::canonicalize_launcher(&junction.join("bin/tool.exe")).unwrap();
        assert_eq!(
            resolved,
            std::fs::canonicalize(version.join("bin/tool.exe")).unwrap()
        );
        assert!(super::canonicalize_launcher(&junction.join("bin/missing.exe")).is_err());
        // Remove only the junction itself, never its target recursively.
        std::fs::remove_dir(&junction).unwrap();
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn scoop_shim_resolves_target_and_preserves_arguments() {
        let root = std::env::temp_dir().join(format!("nexusdesk-shim-{}", std::process::id()));
        std::fs::create_dir_all(&root).unwrap();
        let shim = root.join("tool.exe");
        std::fs::write(&shim, []).unwrap();
        let target = std::env::current_exe().unwrap();
        std::fs::write(
            shim.with_extension("shim"),
            format!("path = \"{}\"\n", target.display()),
        )
        .unwrap();
        let command = format!("& '{}' --message '中文 参数'", shim.display());
        let resolved = super::resolve_terminal_command(&command, None).unwrap();
        assert!(resolved.starts_with("& '"), "{resolved}");
        assert!(
            resolved.contains(target.file_name().unwrap().to_str().unwrap()),
            "{resolved}"
        );
        assert!(resolved.ends_with(" --message '中文 参数'"), "{resolved}");
        std::fs::write(shim.with_extension("shim"), "path = \"missing.exe\"\n").unwrap();
        assert!(
            super::resolve_terminal_command(&command, None)
                .unwrap_err()
                .contains("missing.exe")
        );
        std::fs::remove_dir_all(root).unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn native_launch_preserves_literal_arguments_and_rejects_shell_expressions() {
        let cmd = super::direct_terminal_command("cmd.exe /D /C 'exit 73'", None)
            .unwrap()
            .unwrap();
        let argv = cmd.get_argv();
        assert_eq!(argv[1], "/D");
        assert_eq!(argv[3], "exit 73");
        assert!(
            super::direct_terminal_command("powershell.exe; Write-Output dirty", None)
                .unwrap()
                .is_none()
        );
        assert!(
            super::direct_terminal_command("powershell.exe $env:PATH", None)
                .unwrap()
                .is_none()
        );
    }

    #[test]
    fn default_shell_needs_no_custom_command() {
        assert!(validate_terminal_command("  ", None).is_ok());
    }

    #[test]
    fn missing_tool_returns_installation_guidance() {
        let error =
            validate_terminal_command("nexusdesk_missing_tool_9f3c71 --version", None).unwrap_err();
        assert!(error.contains("PATH"), "{error}");
    }

    #[test]
    fn detection_does_not_execute_startup_arguments() {
        #[cfg(windows)]
        let command = "& 'powershell.exe' -Command 'exit 73'";
        #[cfg(not(windows))]
        let command = "'/bin/sh' -c 'exit 73'";
        assert!(validate_terminal_command(command, None).is_ok());
    }
}
