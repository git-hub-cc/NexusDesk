use super::operations::{self, Action, Execution, JobHandler};
use super::protocol::{self, Error, Request, Result};
use axum::{Json, Router, extract::State, http::HeaderMap, routing::post};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{Arc, Mutex, OnceLock},
    time::Duration,
};
use tauri::{Emitter, Manager};
use tokio::sync::{oneshot, watch};
use uuid::Uuid;

pub(super) const PROTOCOL_VERSION: u32 = 2;
pub(super) const MAX_TIMEOUT: u64 = 86_400_000;

#[derive(Clone, Deserialize, Serialize)]
pub struct Endpoint {
    pub port: u16,
    pub token: String,
    pub desktop: bool,
    #[serde(default)]
    pub version: u32,
    #[serde(default = "legacy_modules")]
    pub modules: Vec<String>,
}

fn legacy_modules() -> Vec<String> {
    ["music", "video", "job"].map(String::from).into()
}

#[derive(Deserialize, Serialize)]
pub struct Response {
    pub body: Value,
    pub exit: i32,
}

impl From<Result<Value>> for Response {
    fn from(result: Result<Value>) -> Self {
        match result {
            Ok(data) => Self {
                body: json!({"ok":true,"data":data}),
                exit: 0,
            },
            Err(error) => Self {
                exit: error.exit,
                body: json!({"ok":false,"error":error}),
            },
        }
    }
}

type Pending = HashMap<String, (String, oneshot::Sender<Result<Value>>)>;
static DESKTOP_ENDPOINT: OnceLock<PathBuf> = OnceLock::new();

pub fn endpoint_dir() -> std::io::Result<PathBuf> {
    let path = dirs::home_dir()
        .ok_or_else(|| std::io::Error::other("找不到用户目录"))?
        .join(".nexus")
        .join("cli");
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        std::fs::DirBuilder::new()
            .mode(0o700)
            .recursive(true)
            .create(&path)?;
    }
    #[cfg(not(unix))]
    std::fs::create_dir_all(&path)?;
    Ok(path)
}

pub fn desktop_endpoint() -> Option<&'static Path> {
    DESKTOP_ENDPOINT.get().map(PathBuf::as_path)
}

pub(super) struct Runtime {
    id: String,
    token: String,
    app: Option<tauri::AppHandle>,
    pending: Mutex<Pending>,
    jobs: Mutex<Vec<Arc<Job>>>,
    #[cfg(test)]
    video_library_directory: Option<PathBuf>,
}

#[derive(Clone)]
pub(super) struct Job {
    status: watch::Sender<Value>,
    cancel: watch::Sender<bool>,
}

impl Job {
    pub(super) fn subscribe_cancel(&self) -> watch::Receiver<bool> {
        self.cancel.subscribe()
    }

    fn update(&self, state: &str, phase: &str, data: Option<Result<Value>>) {
        self.status.send_modify(|value| {
            value["state"] = json!(state);
            value["phase"] = json!(phase);
            value["updatedAt"] = now();
            Self::push_progress(value, phase, None);
            match data {
                Some(Ok(result)) => value["result"] = result,
                Some(Err(error)) => {
                    value["error"] = json!(error);
                    if let Some(result) = error
                        .details
                        .as_ref()
                        .and_then(|details| details.get("result"))
                    {
                        value["result"] = result.clone();
                    }
                }
                None => {}
            }
        });
    }

    pub(super) fn progress(&self, phase: &str, progress: Value) {
        self.status.send_if_modified(|value| {
            if value["phase"] == phase && value["progress"] == progress {
                return false;
            }
            value["phase"] = json!(phase);
            value["updatedAt"] = now();
            value["progress"] = progress.clone();
            Self::push_progress(value, phase, Some(progress));
            true
        });
    }

    fn push_progress(value: &mut Value, phase: &str, progress: Option<Value>) {
        if value["events"].is_null() {
            value["events"] = json!([]);
        }
        let events = value["events"].as_array_mut().unwrap();
        let mut data = json!({"phase":phase});
        if let Some(Value::Object(progress)) = progress {
            data.as_object_mut().unwrap().extend(progress);
        }
        events.push(json!({"seq":events.len() + 1,"type":"progress","time":now(),"data":data}));
    }

    pub(super) fn snapshot(&self) -> Value {
        self.status.borrow().clone()
    }
    pub(super) fn canceled(&self) -> bool {
        *self.cancel.borrow()
    }
}

fn now() -> Value {
    json!(chrono::Utc::now().to_rfc3339())
}
fn finished(value: &Value) -> bool {
    matches!(
        value["state"].as_str(),
        Some("succeeded" | "failed" | "canceled")
    )
}

pub fn optional_wait(request: &Request, action: &Action) -> u64 {
    request
        .args
        .get("waitMs")
        .and_then(Value::as_u64)
        .unwrap_or_else(|| action.default_wait())
}

pub fn timeout(value: u64) -> Result<Duration> {
    if !(1..=MAX_TIMEOUT).contains(&value) {
        return Err(Error::invalid("超时必须为 1 至 86400000 毫秒"));
    }
    Ok(Duration::from_millis(value))
}

pub fn desktop_required() -> Error {
    Error::new(3, "DESKTOP_REQUIRED", "请启动 NexusDesk 桌面应用")
}

struct PendingCall<'a> {
    pending: &'a Mutex<Pending>,
    id: String,
}

impl Drop for PendingCall<'_> {
    fn drop(&mut self) {
        self.pending.lock().unwrap().remove(&self.id);
    }
}

impl Runtime {
    #[cfg(test)]
    pub(super) fn video_library_directory(&self) -> Option<&Path> {
        self.video_library_directory.as_deref()
    }

    pub(super) fn desktop_app(&self) -> Option<&tauri::AppHandle> {
        self.app.as_ref()
    }

    pub(super) async fn desktop(
        &self,
        window: Option<&str>,
        module: &str,
        action: &str,
        args: Value,
    ) -> Result<Value> {
        let app = self.app.as_ref().ok_or_else(desktop_required)?;
        let label = args
            .get("windowId")
            .and_then(Value::as_str)
            .or(window)
            .unwrap_or("main");
        let webview = app
            .get_webview(label)
            .ok_or_else(|| Error::new(3, "SESSION_CLOSED", "桌面窗口已关闭"))?;
        let id = Uuid::new_v4().to_string();
        let (tx, rx) = oneshot::channel();
        self.pending
            .lock()
            .unwrap()
            .insert(id.clone(), (label.into(), tx));
        let _call = PendingCall {
            pending: &self.pending,
            id: id.clone(),
        };
        webview
            .emit_to(
                tauri::EventTarget::webview(label),
                "nexusdesk-cli-request",
                json!({
                    "id": id, "module": module, "action": action, "args": args,
                }),
            )
            .map_err(|error| Error::new(3, "SESSION_CLOSED", error.to_string()))?;
        rx.await
            .map_err(|_| Error::new(3, "SESSION_CLOSED", "桌面会话已关闭"))?
    }

    fn job(&self, id: &str) -> Result<Arc<Job>> {
        self.jobs
            .lock()
            .unwrap()
            .iter()
            .find(|job| job.status.borrow()["id"] == id)
            .cloned()
            .ok_or_else(|| Error::missing("任务不存在或运行时已退出"))
    }

    async fn wait(job: &Job, duration: Duration) -> Result<Value> {
        let mut status = job.status.subscribe();
        let result = tokio::time::timeout(duration, async {
            loop {
                {
                    let value = status.borrow_and_update();
                    match value["state"].as_str() {
                        Some("succeeded") => return Ok(value.clone()),
                        Some("failed" | "canceled") => {
                            let error = &value["error"];
                            let code = error["code"].as_str().unwrap_or("CANCELED");
                            let message = error["message"].as_str().unwrap_or("任务已取消");
                            return Err(Error::new(1, code, message).detail(json!({"job":*value})));
                        }
                        _ => {}
                    }
                }
                let _ = status.changed().await;
            }
        })
        .await;
        result.unwrap_or_else(|_| Err(Error::timed_out().detail(json!({"job":job.snapshot()}))))
    }

    pub(super) async fn job_operation(&self, request: &Request) -> Result<Value> {
        let args = &request.args;
        if request.action == "list" {
            let jobs = self
                .jobs
                .lock()
                .unwrap()
                .iter()
                .map(|job| job.snapshot())
                .filter(|job| args.get("state").is_none_or(|state| *state == job["state"]))
                .collect();
            return page(jobs, args, "jobs");
        }
        let job = self.job(args["jobId"].as_str().unwrap())?;
        match request.action.as_str() {
            "get" => Ok(job.snapshot()),
            "cancel" => {
                if !finished(&job.snapshot()) {
                    job.cancel.send_replace(true);
                }
                Ok(job.snapshot())
            }
            "wait" => {
                Self::wait(
                    &job,
                    Duration::from_millis(args["waitMs"].as_u64().unwrap())
                        .min(timeout(request.timeout_ms)?),
                )
                .await
            }
            "events" => {
                let after = args.get("after").and_then(Value::as_u64).unwrap_or(0);
                let snapshot = job.snapshot();
                let limit = args.get("limit").and_then(Value::as_u64).unwrap_or(100) as usize;
                let mut events = snapshot["events"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter(|event| event["seq"].as_u64().unwrap_or_default() > after)
                    .take(limit.saturating_add(1))
                    .collect::<Vec<_>>();
                let has_more = events.len() > limit;
                events.truncate(limit);
                let next_cursor = events
                    .last()
                    .filter(|_| has_more)
                    .map(|event| event["seq"].to_string());
                Ok(json!({"items": events, "nextCursor": next_cursor}))
            }
            _ => unreachable!(),
        }
    }

    async fn single(self: &Arc<Self>, action: &Action, mut request: Request) -> Result<Value> {
        protocol::validate(action, &request.args, &|_| false)?;
        if action.requires_desktop(&request.args, &|_| false) && self.app.is_none() {
            return Err(desktop_required());
        }
        protocol::prepare(action, &mut request)?;
        let budget = timeout(request.timeout_ms)?;
        match action.execution {
            Execution::Job(handler) => {
                let id = format!("{}-{}", self.id, Uuid::new_v4().simple());
                let initial = json!({"id":id,"state":"queued","phase":"queued","createdAt":now(),"updatedAt":now()});
                let job = Arc::new(Job {
                    status: watch::channel(initial.clone()).0,
                    cancel: watch::channel(false).0,
                });
                self.jobs.lock().unwrap().push(job.clone());
                let wait_ms = optional_wait(&request, action);
                tokio::spawn(run_job(self.clone(), request, job.clone(), handler));
                if wait_ms == 0 {
                    Ok(initial)
                } else {
                    Self::wait(&job, Duration::from_millis(wait_ms).min(budget)).await
                }
            }
            Execution::Wait(handler) => handler(self, &request).await,
            Execution::Call(handler) => tokio::time::timeout(budget, handler(self, &request))
                .await
                .map_err(|_| Error::timed_out())?,
            Execution::Webview => tokio::time::timeout(
                budget,
                self.desktop(
                    request.window.as_deref(),
                    &request.module,
                    &request.action,
                    json!(request.args),
                ),
            )
            .await
            .map_err(|_| Error::timed_out())?,
            Execution::Batch => unreachable!(),
        }
    }

    async fn dispatch(
        self: &Arc<Self>,
        module: &operations::Module,
        mut request: Request,
    ) -> Result<Value> {
        let action = module.action(&request.action)?;
        if !matches!(action.execution, Execution::Batch) {
            return self.single(action, request).await;
        }
        protocol::validate(action, &request.args, &|_| false)?;
        let steps = protocol::steps(module, &request.args)?;
        if self.app.is_none() && protocol::steps_require_desktop(module, &steps)? {
            return Err(desktop_required());
        }
        let deadline = tokio::time::Instant::now() + timeout(request.timeout_ms)?;
        let mut completed = Vec::<Value>::new();
        for step in steps {
            let id = step.id;
            let mut failed_data = None;
            let result = async {
                request.action = step.action;
                request.args = step.args;
                for (key, binding) in step.bind {
                    let previous = completed
                        .iter()
                        .find(|value| value["id"] == binding.step)
                        .unwrap();
                    let value = previous["data"]
                        .pointer(&binding.pointer)
                        .ok_or_else(|| Error::invalid("批次绑定目标缺失"))?
                        .clone();
                    request.args.insert(key, value);
                }
                let remaining = deadline
                    .saturating_duration_since(tokio::time::Instant::now())
                    .as_millis();
                if remaining == 0 {
                    return Err(Error::timed_out());
                }
                request.timeout_ms = remaining as u64;
                let action = module.action(&request.action)?;
                let data = self.single(action, request.clone()).await?;
                if action.has_partial_failure(&data) {
                    failed_data = Some(data);
                    return Err(Error::new(1, "PARTIAL_FAILURE", "操作包含失败项"));
                }
                Ok(data)
            }
            .await;
            match result {
                Ok(data) => completed.push(json!({"id":id,"data":data})),
                Err(mut error) => {
                    let mut details = match error.details.take() {
                        Some(Value::Object(details)) => details,
                        Some(details) => Map::from_iter([("causeDetails".into(), details)]),
                        None => Map::new(),
                    };
                    details.insert("completedSteps".into(), json!(completed));
                    details.insert("failedStepId".into(), json!(id));
                    if let Some(data) = failed_data.or_else(|| {
                        details
                            .get("job")
                            .or_else(|| details.get("result"))
                            .cloned()
                    }) {
                        details.insert("failedStepData".into(), data);
                    }
                    error.details = Some(json!(details));
                    return Err(error);
                }
            }
        }
        Ok(json!({"steps":completed}))
    }
}

async fn run_job(runtime: Arc<Runtime>, request: Request, job: Arc<Job>, handler: JobHandler) {
    job.update("running", &request.action, None);
    let result = handler(&runtime, &request, &job).await;
    let state = match &result {
        Err(error) if error.code == "CANCELED" => "canceled",
        Err(_) => "failed",
        Ok(_) => "succeeded",
    };
    job.update(state, state, Some(result));
}

pub fn page(mut items: Vec<Value>, args: &Map<String, Value>, kind: &str) -> Result<Value> {
    let filter = args
        .get("query")
        .or_else(|| args.get("state"))
        .and_then(Value::as_str)
        .unwrap_or_default();
    let scope = blake3::hash(format!("{kind}\n{filter}").as_bytes())
        .to_hex()
        .to_string();
    let offset = match args.get("cursor").and_then(Value::as_str) {
        Some(cursor) => cursor
            .strip_prefix(&scope)
            .and_then(|value| value.strip_prefix(':'))
            .and_then(|value| value.parse::<usize>().ok())
            .ok_or_else(|| Error::invalid("分页游标无效"))?,
        None => 0,
    };
    let limit = args.get("limit").and_then(Value::as_u64).unwrap_or(50) as usize;
    let length = items.len();
    let page = if offset < length {
        items
            .drain(offset..offset.saturating_add(limit).min(length))
            .collect::<Vec<_>>()
    } else {
        Vec::new()
    };
    let next = offset.saturating_add(page.len());
    Ok(json!({"items":page,"nextCursor":(next < length).then(|| format!("{scope}:{next}"))}))
}

#[derive(Clone)]
struct Shared(Arc<Runtime>);

pub fn cli_reply(window: tauri::Webview, id: String, result: Value) {
    let Some(state) = window.try_state::<Shared>() else {
        return;
    };
    let mut pending = state.0.pending.lock().unwrap();
    if pending
        .get(&id)
        .is_none_or(|(label, _)| label != window.label())
    {
        return;
    }
    let (_, tx) = pending.remove(&id).unwrap();
    let result = if result["ok"] == true {
        Ok(result["data"].clone())
    } else {
        let mut error: Error = serde_json::from_value(result["error"].clone())
            .unwrap_or_else(|_| Error::new(1, "UPSTREAM_ERROR", "桌面操作失败"));
        error.exit = match error.code.as_str() {
            "INVALID_ARGUMENT" => 2,
            "DESKTOP_REQUIRED" | "SESSION_CLOSED" | "DEPENDENCY_MISSING" => 3,
            "FORBIDDEN" | "CONFLICT" => 4,
            "TIMED_OUT" => 124,
            _ => 1,
        };
        Err(error)
    };
    let _ = tx.send(result);
}

pub fn close_desktop_window(window: &tauri::Window) {
    if let Some(state) = window.try_state::<Shared>() {
        state
            .0
            .pending
            .lock()
            .unwrap()
            .retain(|_, (label, _)| label != window.label());
    }
}

async fn receive(
    State(state): State<Shared>,
    headers: HeaderMap,
    body: axum::body::Bytes,
) -> (axum::http::StatusCode, Json<Response>) {
    let unauthorized = headers
        .get("authorization")
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.strip_prefix("Bearer "))
        != Some(&state.0.token);
    if unauthorized {
        return (
            axum::http::StatusCode::FORBIDDEN,
            Json(Err(Error::new(4, "FORBIDDEN", "运行时凭据无效")).into()),
        );
    }
    let result = match serde_json::from_slice::<Request>(&body) {
        Ok(request) => match operations::lookup(&request.module) {
            Ok(module) => state.0.dispatch(module, request).await,
            Err(error) => Err(error),
        },
        Err(e) => Err(Error::invalid(e.to_string())),
    };
    (axum::http::StatusCode::OK, Json(result.into()))
}

fn start(
    app: Option<tauri::AppHandle>,
) -> std::io::Result<(PathBuf, std::net::TcpListener, Shared)> {
    let listener = std::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0))?;
    listener.set_nonblocking(true)?;
    let id = Uuid::new_v4().simple().to_string();
    let token = Uuid::new_v4().simple().to_string();
    let endpoint = Endpoint {
        port: listener.local_addr()?.port(),
        token: token.clone(),
        desktop: app.is_some(),
        version: PROTOCOL_VERSION,
        modules: operations::MODULES
            .iter()
            .map(|module| module.name.into())
            .collect(),
    };
    let directory = endpoint_dir()?;
    let path = directory.join(format!("{id}.json"));
    use std::io::Write;
    let mut temp = tempfile::NamedTempFile::new_in(&directory)?;
    serde_json::to_writer(&mut temp, &endpoint)?;
    temp.flush()?;
    temp.persist(&path).map_err(|error| error.error)?;
    let state = Shared(Arc::new(Runtime {
        id,
        token,
        app,
        pending: Mutex::default(),
        jobs: Mutex::default(),
        #[cfg(test)]
        video_library_directory: None,
    }));
    Ok((path, listener, state))
}

async fn serve(listener: std::net::TcpListener, state: Shared) -> std::io::Result<()> {
    let listener = tokio::net::TcpListener::from_std(listener)?;
    axum::serve(
        listener,
        Router::new().route("/cli", post(receive)).with_state(state),
    )
    .await
}

pub fn start_desktop(app: &tauri::AppHandle) {
    match start(Some(app.clone())) {
        Ok((path, listener, state)) => {
            let _ = DESKTOP_ENDPOINT.set(path);
            app.manage(state.clone());
            tauri::async_runtime::spawn(async move {
                if let Err(error) = serve(listener, state).await {
                    log::warn!("CLI 运行时停止：{error}");
                }
            });
        }
        Err(error) => log::warn!("无法启动 CLI 运行时：{error}"),
    }
}

pub fn cleanup_desktop() {
    if let Some(path) = desktop_endpoint() {
        let _ = std::fs::remove_file(path);
    }
}

pub async fn run_service() -> std::io::Result<()> {
    let (path, listener, state) = start(None)?;
    let result = serve(listener, state).await;
    let _ = std::fs::remove_file(path);
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cli::operations::{Field, Kind, Module};

    const FILE: Module = Module::new(
        "file",
        &[
            Action::new(
                "stat",
                &[],
                "FileEntry",
                Execution::Call(|_, _| Box::pin(async { Ok(json!({"path":"input.txt"})) })),
            ),
            Action::new(
                "copy",
                &[Field::new("source", Kind::Path).required()],
                "Batch",
                Execution::Call(|_, request| {
                    Box::pin(async {
                        Ok(json!({"items":[{"path":request.args["source"],"ok":false}]}))
                    })
                }),
            )
            .partial_items("/items"),
            Action::new(
                "list",
                &[Field::new("projectId", Kind::NonBlank)],
                "Page<FileEntry>",
                Execution::Call(|_, _| Box::pin(async { Ok(json!({"items":[]})) })),
            )
            .desktop(|args, bound| args.contains_key("projectId") || bound("projectId")),
        ],
        true,
    );

    const VIDEO: Module = Module::new(
        "video",
        &[Action::new(
            "import",
            &[],
            "Job",
            Execution::Job(|_, request, job| {
                Box::pin(async {
                    job.progress("copy", json!({"percent":50}));
                    job.progress("copy", json!({"percent":50}));
                    Ok(json!({"module": request.module}))
                })
            }),
        )],
        true,
    );

    fn headless() -> Arc<Runtime> {
        headless_with_video_library(None)
    }

    fn headless_with_video_library(video_library_directory: Option<PathBuf>) -> Arc<Runtime> {
        Arc::new(Runtime {
            id: "test".into(),
            token: String::new(),
            app: None,
            pending: Mutex::default(),
            jobs: Mutex::default(),
            video_library_directory,
        })
    }

    fn request(module: &Module, action: &str, args: Value) -> Request {
        Request {
            module: module.name.into(),
            action: action.into(),
            args: args.as_object().unwrap().clone(),
            timeout_ms: 1_000,
            window: None,
            cwd: std::env::temp_dir(),
        }
    }

    #[tokio::test]
    async fn video_library_list_accepts_an_omitted_query() {
        let directory = tempfile::tempdir().unwrap();
        let sample = directory.path().join("sample.mp4");
        std::fs::File::create(&sample).unwrap();
        let runtime = headless_with_video_library(Some(directory.path().to_path_buf()));
        let video = operations::lookup("video").unwrap();
        let page = runtime
            .dispatch(video, request(video, "library-list", json!({})))
            .await
            .unwrap();

        let items = page["items"].as_array().unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0]["name"], "sample.mp4");
        assert_eq!(items[0]["path"], sample.to_string_lossy().as_ref());
        assert_eq!(page.get("nextCursor"), Some(&Value::Null));
    }

    #[tokio::test]
    async fn speech_transcribe_accepts_an_omitted_output() {
        let directory = tempfile::tempdir().unwrap();
        let missing = directory.path().join("missing.wav");
        let runtime = headless();
        let speech = operations::lookup("speech").unwrap();
        let error = runtime
            .dispatch(
                speech,
                request(speech, "transcribe", json!({"path":missing,"waitMs":1000})),
            )
            .await
            .unwrap_err();
        assert_eq!(error.code, "NOT_FOUND");
        assert_eq!(error.details.unwrap()["job"]["state"], "failed");
    }

    #[tokio::test]
    async fn same_named_job_uses_its_module_handler_and_records_progress() {
        let runtime = headless();
        let pending = runtime
            .dispatch(&VIDEO, request(&VIDEO, "import", json!({})))
            .await
            .unwrap();
        let jobs = operations::lookup("job").unwrap();
        let done = runtime
            .dispatch(jobs, request(jobs, "wait", json!({"jobId":pending["id"]})))
            .await
            .unwrap();
        assert_eq!(done["result"]["module"], "video");
        assert_eq!(done["events"].as_array().unwrap().len(), 3);
        assert_eq!(
            done["events"][1]["data"],
            json!({"phase":"copy","percent":50})
        );
        assert_eq!(done["events"][2]["data"]["phase"], "succeeded");
    }

    #[tokio::test]
    async fn batch_resolves_bound_paths_and_reports_direct_partial_failure() {
        let request = request(
            &FILE,
            "batch",
            json!({"steps":[
                {"id":"find","action":"stat","args":{}},
                {"id":"copy","action":"copy","args":{},"bind":{"source":{"step":"find","pointer":"/path"}}},
                {"id":"later","action":"stat","args":{}}
            ]}),
        );
        let input = request.cwd.join("input.txt");
        let error = headless().dispatch(&FILE, request).await.unwrap_err();
        assert_eq!(error.code, "PARTIAL_FAILURE");
        let details = error.details.unwrap();
        assert_eq!(details["completedSteps"].as_array().unwrap().len(), 1);
        assert_eq!(details["failedStepId"], "copy");
        assert_eq!(details["failedStepData"]["items"][0]["path"], json!(input));
    }

    #[tokio::test]
    async fn runtime_requirement_can_depend_on_arguments_and_batch_bindings() {
        let runtime = headless();
        assert!(
            runtime
                .dispatch(&FILE, request(&FILE, "list", json!({})))
                .await
                .is_ok()
        );
        let desktop = request(&FILE, "list", json!({"projectId":"project"}));
        assert_eq!(
            runtime.dispatch(&FILE, desktop).await.unwrap_err().code,
            "DESKTOP_REQUIRED"
        );
        let batch = request(
            &FILE,
            "batch",
            json!({"steps":[
                {"id":"find","action":"stat","args":{}},
                {"id":"list","action":"list","args":{},"bind":{"projectId":{"step":"find","pointer":"/path"}}}
            ]}),
        );
        let error = runtime.dispatch(&FILE, batch).await.unwrap_err();
        assert_eq!(error.code, "DESKTOP_REQUIRED");
        assert!(error.details.is_none());
    }

    #[tokio::test]
    async fn timed_out_wait_preserves_the_job_for_another_call() {
        let job = Job {
            status: watch::channel(json!({"id":"test-job","state":"running"})).0,
            cancel: watch::channel(false).0,
        };
        let error = Runtime::wait(&job, Duration::from_millis(1))
            .await
            .unwrap_err();
        assert_eq!(error.exit, 124);
        assert_eq!(error.details.unwrap()["job"]["id"], "test-job");
        assert!(!job.canceled());

        job.update("succeeded", "succeeded", Some(Ok(json!({"items":[]}))));
        let result = Runtime::wait(&job, Duration::from_secs(1)).await.unwrap();
        assert_eq!(result["id"], "test-job");
        assert_eq!(result["result"]["items"], json!([]));
    }
}
