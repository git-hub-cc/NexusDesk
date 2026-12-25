mod music;
mod protocol;
mod runtime;

pub(crate) use runtime::{cleanup_desktop, desktop_endpoint, start_desktop};

use protocol::{Error, Request, Result};
use runtime::{Endpoint, Response};
use serde_json::{Map, Value, json};
use std::{
    io::{Read, Write},
    path::{Path, PathBuf},
    time::Duration,
};

const MAX_INPUT: u64 = 2 * 1024 * 1024;
const SERVICE_FLAG: &str = "--nexusdesk-cli-service";

#[tauri::command]
pub(crate) fn cli_music_reply(window: tauri::Webview, id: String, result: Value) {
    runtime::cli_music_reply(window, id, result);
}

#[derive(Default)]
struct Input {
    machine: bool,
    select: Option<String>,
}

enum Command {
    Help(String),
    Request(Request),
}

fn stdin_bytes() -> Result<String> {
    read_input(std::io::stdin().lock())
}

fn read_input(reader: impl Read) -> Result<String> {
    let mut bytes = Vec::new();
    reader
        .take(MAX_INPUT + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| Error::invalid(e.to_string()))?;
    if bytes.len() as u64 > MAX_INPUT {
        return Err(Error::invalid("请求超过 2 MiB"));
    }
    String::from_utf8(bytes).map_err(|e| Error::invalid(e.to_string()))
}

fn absolute_import_paths(args: &mut Map<String, Value>, cwd: &Path) {
    if let Some(paths) = args.get_mut("paths").and_then(Value::as_array_mut) {
        for value in paths {
            if let Some(path) = value.as_str() {
                let path = Path::new(path);
                if !path.is_absolute() {
                    *value = json!(cwd.join(path));
                }
            }
        }
    }
}

fn parse(values: &[String]) -> Result<Command> {
    let module = values
        .first()
        .filter(|value| !value.starts_with("--"))
        .map(String::as_str)
        .unwrap_or_default();
    let mut options = values.iter().skip(usize::from(!module.is_empty()));
    let mut action = None;
    let mut file = None;
    let mut stdin = false;
    let mut bind = Map::new();
    let mut flags = Vec::new();
    let mut timeout_ms = None;
    let mut select = None;
    let mut machine = false;
    let mut help = false;
    while let Some(flag) = options.next() {
        match flag.as_str() {
            "--help" | "-h" if !help => {
                help = true;
                continue;
            }
            "--json" if !machine => {
                machine = true;
                continue;
            }
            "--stdin-json" if !stdin => {
                stdin = true;
                continue;
            }
            _ => {}
        }
        let value = options
            .next()
            .ok_or_else(|| Error::invalid(format!("{flag} 缺少值")))?;
        match flag.as_str() {
            "--action" if action.is_none() => action = Some(value.as_str()),
            "--select" if select.is_none() => select = Some(value.as_str()),
            "--request-file" if file.is_none() => file = Some(value),
            "--timeout-ms" if timeout_ms.is_none() => {
                let value = value
                    .parse::<u64>()
                    .map_err(|_| Error::invalid("timeoutMs 必须为正整数"))?;
                runtime::timeout(value)?;
                timeout_ms = Some(value);
            }
            "--stdin-bind" => {
                let (key, pointer) = value
                    .split_once('=')
                    .ok_or_else(|| Error::invalid("绑定格式为 字段=指针"))?;
                protocol::pointer(pointer)?;
                protocol::insert(&mut bind, key.into(), json!(pointer))?;
            }
            "--action" | "--select" | "--request-file" | "--timeout-ms" | "--json" | "--help"
            | "--stdin-json" => {
                return Err(Error::invalid(format!("重复选项 {flag}")));
            }
            _ => {
                let name = flag
                    .strip_prefix("--")
                    .ok_or_else(|| Error::invalid(format!("无效选项 {flag}")))?;
                flags.push((name, value.clone()));
            }
        }
    }
    if help {
        return protocol::help(module, action.unwrap_or_default()).map(Command::Help);
    }
    let action = action.ok_or_else(|| Error::invalid("缺少 --action"))?;
    let schema =
        protocol::fields(module, action).ok_or_else(|| Error::invalid("未知模块或操作"))?;
    if let Some(select) = select {
        protocol::pointer(select)?;
    }
    if stdin && (file.is_some() || !bind.is_empty()) {
        return Err(Error::invalid(
            "--stdin-json 与 --request-file、--stdin-bind 互斥",
        ));
    }
    let mut args = Map::new();
    for (key, value) in flags {
        protocol::flag(&mut args, schema, key, value)?;
    }
    if let Some(file) = file {
        let reader =
            std::fs::File::open(file).map_err(|error| Error::invalid(error.to_string()))?;
        merge_object(&mut args, protocol::strict_json(&read_input(reader)?)?)?;
    }
    if stdin || !bind.is_empty() {
        let value = protocol::strict_json(&stdin_bytes()?)?;
        if stdin {
            merge_object(&mut args, value)?;
        } else {
            for (key, pointer) in bind {
                let value = value
                    .pointer(pointer.as_str().unwrap())
                    .ok_or_else(|| Error::invalid("管道绑定目标缺失"))?;
                protocol::insert(&mut args, key, value.clone())?;
            }
        }
    }
    protocol::validate(module, action, &args, &Map::new())?;
    let cwd = std::env::current_dir().map_err(|e| Error::from(e.to_string()))?;
    if action == "import" {
        absolute_import_paths(&mut args, &cwd);
    }
    if action == "batch" {
        protocol::steps(&args)?;
        for step in args.get_mut("steps").and_then(Value::as_array_mut).unwrap() {
            if step["action"] == "import" {
                absolute_import_paths(step["args"].as_object_mut().unwrap(), &cwd);
            }
        }
    }
    let request = Request {
        module: module.into(),
        action: action.into(),
        args,
        timeout_ms: timeout_ms.unwrap_or(30_000),
        window: std::env::var("NEXUSDESK_CLI_WINDOW").ok(),
    };
    let wait = runtime::optional_wait(&request);
    if wait > 0 {
        runtime::timeout(wait)?;
    }
    let mut request = request;
    if timeout_ms.is_none() && wait > 0 {
        request.timeout_ms = wait;
    }
    Ok(Command::Request(request))
}

fn merge_object(args: &mut Map<String, Value>, value: Value) -> Result<()> {
    let Value::Object(fields) = value else {
        return Err(Error::invalid("请求必须为 JSON 对象"));
    };
    for (key, value) in fields {
        protocol::insert(args, key, value)?;
    }
    Ok(())
}

fn candidates(request: &Request) -> std::io::Result<Vec<PathBuf>> {
    let dir = runtime::endpoint_dir()?;
    if let Some(id) = request.args.get("jobId").and_then(Value::as_str) {
        let prefix = id
            .split_once('-')
            .map(|(prefix, _)| prefix)
            .unwrap_or_default();
        return Ok(
            if prefix.len() == 32 && prefix.bytes().all(|c| c.is_ascii_hexdigit()) {
                vec![dir.join(format!("{prefix}.json"))]
            } else {
                Vec::new()
            },
        );
    }
    if let Some(path) = std::env::var_os("NEXUSDESK_CLI_ENDPOINT") {
        return Ok(vec![path.into()]);
    }
    let mut candidates = std::fs::read_dir(dir)?
        .flatten()
        .filter_map(|entry| {
            let path = entry.path();
            if path.extension().and_then(|v| v.to_str()) != Some("json") {
                return None;
            }
            let modified = entry.metadata().ok()?.modified().ok()?;
            let endpoint = read_endpoint(&path)?;
            Some((endpoint.desktop, modified, path))
        })
        .collect::<Vec<_>>();
    candidates.sort_unstable_by(|a, b| b.cmp(a));
    Ok(candidates.into_iter().map(|(_, _, path)| path).collect())
}

fn read_endpoint(path: &Path) -> Option<Endpoint> {
    serde_json::from_slice(&std::fs::read(path).ok()?).ok()
}

async fn discover(request: &Request) -> Result<Option<Endpoint>> {
    let paths =
        candidates(request).map_err(|e| Error::new(3, "DEPENDENCY_MISSING", e.to_string()))?;
    for path in paths {
        if let Some(endpoint) = read_endpoint(&path) {
            let connected = tokio::time::timeout(
                Duration::from_millis(150),
                tokio::net::TcpStream::connect((std::net::Ipv4Addr::LOCALHOST, endpoint.port)),
            )
            .await;
            if matches!(connected, Ok(Ok(_))) {
                return Ok(Some(endpoint));
            }
        }
    }
    Ok(None)
}

async fn connect(request: &Request) -> Result<Endpoint> {
    if let Some(endpoint) = discover(request).await? {
        return Ok(endpoint);
    }
    if request.args.contains_key("jobId") {
        return Err(Error::missing("任务不存在或运行时已退出"));
    }
    if std::env::var_os("NEXUSDESK_CLI_ENDPOINT").is_some() {
        return Err(Error::new(
            3,
            "SESSION_CLOSED",
            "Codex 所在的桌面运行时已退出",
        ));
    }
    if matches!(
        request.action.as_str(),
        "player" | "player-list" | "search-online"
    ) {
        return Err(runtime::desktop_required());
    }
    let mut cmd = std::process::Command::new(
        std::env::current_exe().map_err(|e| Error::from(e.to_string()))?,
    );
    cmd.arg(SERVICE_FLAG)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        use windows_sys::Win32::{
            Foundation::{HANDLE_FLAG_INHERIT, SetHandleInformation},
            System::{
                Console::{GetStdHandle, STD_ERROR_HANDLE, STD_INPUT_HANDLE, STD_OUTPUT_HANDLE},
                Threading::CREATE_NO_WINDOW,
            },
        };
        // 后台服务不能持有调用方的管道，否则调用方会一直等不到 EOF。
        for stream in [STD_INPUT_HANDLE, STD_OUTPUT_HANDLE, STD_ERROR_HANDLE] {
            unsafe { SetHandleInformation(GetStdHandle(stream), HANDLE_FLAG_INHERIT, 0) };
        }
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let mut child = cmd
        .spawn()
        .map_err(|e| Error::new(3, "DEPENDENCY_MISSING", e.to_string()))?;
    loop {
        if let Some(endpoint) = discover(request).await? {
            return Ok(endpoint);
        }
        if child
            .try_wait()
            .map_err(|e| Error::from(e.to_string()))?
            .is_some()
        {
            return Err(Error::new(
                3,
                "DEPENDENCY_MISSING",
                "无法启动本地 CLI 运行时",
            ));
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

async fn send(
    client: &reqwest::Client,
    endpoint: &Endpoint,
    request: &Request,
) -> Result<Response> {
    let duration = runtime::timeout(request.timeout_ms)?;
    client
        .post(format!("http://127.0.0.1:{}/cli", endpoint.port))
        .bearer_auth(&endpoint.token)
        .timeout(duration + Duration::from_secs(1))
        .json(request)
        .send()
        .await
        .map_err(|e| {
            if e.is_timeout() {
                Error::timed_out()
            } else {
                Error::new(3, "SESSION_CLOSED", "CLI 运行时连接中断")
            }
        })?
        .json()
        .await
        .map_err(|e| {
            if e.is_timeout() {
                Error::timed_out()
            } else {
                Error::new(3, "DEPENDENCY_MISSING", "CLI 运行时响应无效")
            }
        })
}

fn interrupted(job: Option<Value>) -> Response {
    let mut error = Error::new(130, "CANCELED", "调用已中断");
    if let Some(job) = job {
        error = error.detail(json!({"job":job}));
    }
    Err(error).into()
}

async fn execute(
    mut request: Request,
    signal: &mut (impl std::future::Future<Output = std::io::Result<()>> + Unpin),
) -> Result<Response> {
    let client = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(1))
        .build()
        .map_err(|e| Error::from(e.to_string()))?;
    let startup_budget = runtime::timeout(request.timeout_ms)?.min(Duration::from_secs(5));
    let endpoint = tokio::select! {
        _ = &mut *signal => return Ok(interrupted(None)),
        result = tokio::time::timeout(startup_budget, connect(&request)) =>
            result.map_err(|_| Error::new(3, "DEPENDENCY_MISSING", "CLI 运行时启动或连接超时"))??,
    };
    let wait = runtime::optional_wait(&request);
    let submit = request.module == "music"
        && matches!(
            request.action.as_str(),
            "import" | "download" | "playlist-collect"
        );
    let waiting_for_job = request.module == "job" && request.action == "wait";
    if submit || waiting_for_job {
        let mut initial = request.clone();
        if waiting_for_job {
            initial.action = "get".into();
        }
        initial.args.remove("waitMs");
        initial.timeout_ms = initial.timeout_ms.min(30_000);
        let initial = tokio::select! {
            _ = &mut *signal => return Ok(interrupted(None)),
            response = send(&client, &endpoint, &initial) => response?,
        };
        if initial.exit != 0 || wait == 0 {
            return Ok(initial);
        }
        let job = initial.body["data"].clone();
        request.module = "job".into();
        request.action = "wait".into();
        request.timeout_ms = request.timeout_ms.min(wait);
        request.args = json!({"jobId":job["id"],"waitMs":wait})
            .as_object()
            .unwrap()
            .clone();
        let response = tokio::select! {
            _ = &mut *signal => return Ok(interrupted(Some(job))),
            result = send(&client, &endpoint, &request) => result,
        };
        return Ok(response.unwrap_or_else(|error| Err(error.detail(json!({"job":job}))).into()));
    }
    tokio::select! {
        _ = &mut *signal => Ok(interrupted(None)),
        result = send(&client, &endpoint, &request) => result,
    }
}

fn output(response: Response, options: &Input) -> i32 {
    if response.exit == 0 {
        let data = if let Some(pointer) = &options.select {
            let Some(value) = response.body.pointer(pointer) else {
                return output(Err(Error::missing("输出字段不存在")).into(), options);
            };
            value
        } else if options.machine {
            &response.body
        } else {
            &response.body["data"]
        };
        let result = if options.machine || options.select.is_some() {
            serde_json::to_string(data)
        } else {
            serde_json::to_string_pretty(data)
        };
        if let Ok(result) = result {
            let _ = writeln!(std::io::stdout().lock(), "{result}");
        }
    } else if options.machine || options.select.is_some() {
        let _ = writeln!(std::io::stderr().lock(), "{}", response.body);
    } else {
        let error = &response.body["error"];
        let _ = writeln!(
            std::io::stderr().lock(),
            "{}: {}",
            error["code"].as_str().unwrap_or_default(),
            error["message"].as_str().unwrap_or_default()
        );
        if let Some(details) = error.get("details") {
            let _ = writeln!(std::io::stderr().lock(), "{details}");
        }
    }
    response.exit
}

pub fn entry() -> Option<i32> {
    let args: Vec<_> = std::env::args_os().skip(1).collect();
    let first = args.first()?.to_str()?;
    if first == "--" {
        return None;
    }
    let module_call = matches!(
        first,
        "music" | "job" | "--help" | "-h" | "--json" | SERVICE_FLAG
    ) || args.iter().any(|arg| arg == "--action" || arg == "--help");
    if !module_call {
        return None;
    }
    #[cfg(windows)]
    if first != SERVICE_FLAG {
        use windows_sys::Win32::System::Console::{ATTACH_PARENT_PROCESS, AttachConsole};
        unsafe {
            AttachConsole(ATTACH_PARENT_PROCESS);
        }
    }
    let tokio = match tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
    {
        Ok(runtime) => runtime,
        Err(error) => {
            eprintln!("{error}");
            return Some(3);
        }
    };
    if first == SERVICE_FLAG {
        return Some(if tokio.block_on(runtime::run_service()).is_ok() {
            0
        } else {
            3
        });
    }
    let values = match args
        .into_iter()
        .map(|arg| arg.into_string())
        .collect::<std::result::Result<Vec<_>, _>>()
    {
        Ok(values) => values,
        Err(_) => {
            eprintln!("参数必须为 Unicode");
            return Some(2);
        }
    };
    let mut options = Input::default();
    let mut input_timeout = Duration::from_secs(30);
    let mut index = usize::from(values.first().is_some_and(|arg| !arg.starts_with('-')));
    while let Some(arg) = values.get(index) {
        if arg == "--json" {
            options.machine = true;
        }
        if arg == "--select" {
            options.machine = true;
            options.select = values.get(index + 1).cloned();
        }
        if arg == "--timeout-ms"
            && let Some(duration) = values
                .get(index + 1)
                .and_then(|value| value.parse().ok())
                .and_then(|value| runtime::timeout(value).ok())
        {
            input_timeout = duration;
        }
        index += if matches!(arg.as_str(), "--json" | "--help" | "-h" | "--stdin-json") {
            1
        } else {
            2
        };
    }
    let (tx, rx) = tokio::sync::oneshot::channel();
    std::thread::spawn(move || {
        let _ = tx.send(parse(&values));
    });
    Some(tokio.block_on(async {
        let mut signal = Box::pin(tokio::signal::ctrl_c());
        let parsed = tokio::select! {
            _ = &mut signal => return output(interrupted(None), &options),
            result = tokio::time::timeout(input_timeout, rx) => match result {
                Ok(Ok(parsed)) => parsed,
                Ok(Err(_)) => Err(Error::from("无法读取 CLI 参数".to_owned())),
                Err(_) => Err(Error::timed_out()),
            },
        };
        let result = match parsed {
            Ok(Command::Help(help)) => {
                println!("{help}");
                return 0;
            }
            Ok(Command::Request(request)) => execute(request, &mut signal).await,
            Err(error) => Err(error),
        };
        output(result.unwrap_or_else(|error| Err(error).into()), &options)
    }))
}
