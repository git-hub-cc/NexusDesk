use tauri::Manager;

pub fn start(app: tauri::AppHandle) {
    std::thread::spawn(move || {
        loop {
            #[cfg(windows)]
            sample_pages(&app);
            let mut labels: Vec<_> = app.webviews().into_keys().collect();
            labels.sort();
            log::info!(target: "memory", "snapshot pid={} webviews={} labels={labels:?}", std::process::id(), labels.len());
            #[cfg(windows)]
            if let Err(error) = sample_processes() {
                log::warn!(target: "memory", "process snapshot failed: {error}");
            }
            std::thread::sleep(std::time::Duration::from_secs(15));
        }
    });
}

#[cfg(windows)]
fn sample_pages(app: &tauri::AppHandle) {
    for (label, view) in app.webviews() {
        if !label.contains("-browser-") {
            continue;
        }
        let _ = view.with_webview(move |platform| unsafe {
            let controller = platform.controller();
            let mut visible = windows::core::BOOL::default();
            if controller.IsVisible(&mut visible).is_err() || !visible.as_bool() { return; }
            if let Ok(core) = controller.CoreWebView2() {
                let script = windows::core::HSTRING::from(include_str!("memory_diagnostics.js"));
                let callback = webview2_com::ExecuteScriptCompletedHandler::create(Box::new(move |error, value| {
                    if error.is_ok() {
                        log::info!(target: "memory", "label={label} page={}", value.chars().take(8192).collect::<String>());
                    } else {
                        log::warn!(target: "memory", "label={label} page sample failed: {error:?}");
                    }
                    Ok(())
                }));
                let _ = core.ExecuteScript(&script, &callback);
            }
        });
    }
}

#[cfg(windows)]
fn sample_processes() -> Result<(), String> {
    use windows_sys::Win32::{
        Foundation::{CloseHandle, INVALID_HANDLE_VALUE},
        System::{
            Diagnostics::ToolHelp::{
                CreateToolhelp32Snapshot, PROCESSENTRY32W, Process32FirstW, Process32NextW,
                TH32CS_SNAPPROCESS,
            },
            ProcessStatus::{
                K32GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS, PROCESS_MEMORY_COUNTERS_EX,
            },
            Threading::{OpenProcess, PROCESS_QUERY_INFORMATION, PROCESS_VM_READ},
        },
    };
    unsafe {
        let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if snapshot == INVALID_HANDLE_VALUE {
            return Err(std::io::Error::last_os_error().to_string());
        }
        let mut entry: PROCESSENTRY32W = std::mem::zeroed();
        entry.dwSize = std::mem::size_of_val(&entry) as u32;
        let mut processes = Vec::new();
        let mut more = Process32FirstW(snapshot, &mut entry);
        while more != 0 {
            let length = entry
                .szExeFile
                .iter()
                .position(|&c| c == 0)
                .unwrap_or(entry.szExeFile.len());
            processes.push((
                entry.th32ProcessID,
                entry.th32ParentProcessID,
                String::from_utf16_lossy(&entry.szExeFile[..length]),
            ));
            more = Process32NextW(snapshot, &mut entry);
        }
        CloseHandle(snapshot);
        let mut owned = std::collections::HashSet::from([std::process::id()]);
        loop {
            let before = owned.len();
            for (pid, parent, _) in &processes {
                if owned.contains(parent) {
                    owned.insert(*pid);
                }
            }
            if owned.len() == before {
                break;
            }
        }
        // 工作集包含共享页，跨进程求和不能代表独占物理内存。
        for (pid, parent, name) in processes
            .into_iter()
            .filter(|(pid, _, _)| owned.contains(pid))
        {
            let process = OpenProcess(PROCESS_QUERY_INFORMATION | PROCESS_VM_READ, 0, pid);
            if process.is_null() {
                log::info!(target: "memory", "pid={pid} parent={parent} name={name} unavailable={}", std::io::Error::last_os_error());
                continue;
            }
            let mut counters: PROCESS_MEMORY_COUNTERS_EX = std::mem::zeroed();
            let size = std::mem::size_of_val(&counters) as u32;
            counters.cb = size;
            if K32GetProcessMemoryInfo(
                process,
                &mut counters as *mut _ as *mut PROCESS_MEMORY_COUNTERS,
                size,
            ) != 0
            {
                log::info!(target: "memory", "pid={pid} parent={parent} name={name} working_set_bytes={} private_bytes={} peak_working_set_bytes={}", counters.WorkingSetSize, counters.PrivateUsage, counters.PeakWorkingSetSize);
            } else {
                log::warn!(target: "memory", "pid={pid} memory query failed: {}", std::io::Error::last_os_error());
            }
            CloseHandle(process);
        }
    }
    Ok(())
}
