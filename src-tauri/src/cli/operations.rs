use super::protocol::Request;
use super::{
    music,
    protocol::{Error, Result},
    runtime::{Job, MAX_TIMEOUT, Runtime},
    speech, video,
};
use serde_json::{Map, Value, json};
use std::future::Future;
use std::pin::Pin;

type ResponseFuture<'a> = Pin<Box<dyn Future<Output = Result<Value>> + Send + 'a>>;
type Handler = for<'a> fn(&'a Runtime, &'a Request) -> ResponseFuture<'a>;
pub(super) type JobHandler = for<'a> fn(&'a Runtime, &'a Request, &'a Job) -> ResponseFuture<'a>;
type ArgCheck = fn(&Map<String, Value>, &dyn Fn(&str) -> bool) -> Result<()>;
type DesktopTarget = fn(&Map<String, Value>, &dyn Fn(&str) -> bool) -> bool;

#[derive(Clone, Copy)]
pub(super) enum Execution {
    Call(Handler),
    Webview,
    Job(JobHandler),
    Wait(Handler),
    Batch,
}

// 保留 CLI.md 中后续模块需要的字段类型。
#[allow(dead_code)]
#[derive(Clone, Copy)]
pub(super) enum Kind {
    Text,
    NonBlank,
    Path,
    Strings,
    Paths,
    Object,
    Objects,
    Unsigned { min: u64, max: u64 },
    Integer,
    Number,
    Ratio,
    Bool,
    Choice(&'static str),
}

pub(super) struct Field {
    pub name: &'static str,
    pub kind: Kind,
    pub required: bool,
    pub nullable: bool,
    pub default: Option<fn() -> Value>,
}

impl Field {
    pub(super) const fn new(name: &'static str, kind: Kind) -> Self {
        Self {
            name,
            kind,
            required: false,
            nullable: false,
            default: None,
        }
    }

    pub(super) const fn required(mut self) -> Self {
        self.required = true;
        self
    }

    const fn default(mut self, value: fn() -> Value) -> Self {
        self.default = Some(value);
        self
    }

    pub fn description(&self) -> String {
        let name = match self.kind {
            Kind::Text | Kind::NonBlank => "str",
            Kind::Path => "path",
            Kind::Strings => "str[]",
            Kind::Paths => "path[]",
            Kind::Object => "object",
            Kind::Objects => "objects",
            Kind::Unsigned { .. } => "uint",
            Kind::Integer => "int",
            Kind::Number => "num",
            Kind::Ratio => "ratio",
            Kind::Bool => "bool",
            Kind::Choice(choices) => choices,
        };
        let required = if self.required { "!" } else { "" };
        let nullable = if self.nullable { "/null" } else { "" };
        let default = self
            .default
            .map(|value| format!("={}", value()))
            .unwrap_or_default();
        format!("{required}{name}{nullable}{default}")
    }

    pub fn accepts(&self, value: &Value) -> bool {
        if value.is_null() {
            return self.nullable;
        }
        let nonblank = |value: &Value| value.as_str().is_some_and(|v| !v.trim().is_empty());
        match self.kind {
            Kind::Text => value.is_string(),
            Kind::NonBlank | Kind::Path => nonblank(value),
            Kind::Strings | Kind::Paths => value.as_array().is_some_and(|items| {
                (!self.required || !items.is_empty()) && items.iter().all(nonblank)
            }),
            Kind::Object => value.is_object(),
            Kind::Objects => value.as_array().is_some_and(|items| {
                (!self.required || !items.is_empty()) && items.iter().all(Value::is_object)
            }),
            Kind::Unsigned { min, max } => value.as_u64().is_some_and(|n| (min..=max).contains(&n)),
            Kind::Integer => value.as_i64().is_some(),
            Kind::Number => value.is_number(),
            Kind::Ratio => value.as_f64().is_some_and(|n| (0.0..=1.0).contains(&n)),
            Kind::Bool => value.is_boolean(),
            Kind::Choice(choices) => value
                .as_str()
                .is_some_and(|v| choices.split('/').any(|c| c == v)),
        }
    }
}

pub(super) struct Action {
    pub name: &'static str,
    pub fields: &'static [Field],
    pub output: &'static str,
    pub execution: Execution,
    pub validate: Option<ArgCheck>,
    pub notes: &'static str,
    desktop_target: Option<DesktopTarget>,
    pub job_owner: bool,
    partial_items: Option<&'static str>,
}

impl Action {
    pub(super) const fn new(
        name: &'static str,
        fields: &'static [Field],
        output: &'static str,
        execution: Execution,
    ) -> Self {
        Self {
            name,
            fields,
            output,
            execution,
            validate: None,
            notes: "",
            desktop_target: None,
            job_owner: false,
            partial_items: None,
        }
    }

    const fn rules(mut self, validate: ArgCheck, notes: &'static str) -> Self {
        self.validate = Some(validate);
        self.notes = notes;
        self
    }

    pub(super) const fn desktop(mut self, target: DesktopTarget) -> Self {
        self.desktop_target = Some(target);
        self
    }

    const fn owner(mut self) -> Self {
        self.job_owner = true;
        self
    }

    pub(super) const fn partial_items(mut self, pointer: &'static str) -> Self {
        self.partial_items = Some(pointer);
        self
    }

    pub fn requires_desktop(
        &self,
        args: &Map<String, Value>,
        bound: &dyn Fn(&str) -> bool,
    ) -> bool {
        matches!(self.execution, Execution::Webview)
            || self
                .desktop_target
                .is_some_and(|target| target(args, bound))
    }

    pub fn has_partial_failure(&self, data: &Value) -> bool {
        self.partial_items
            .and_then(|pointer| data.pointer(pointer))
            .and_then(Value::as_array)
            .is_some_and(|items| items.iter().any(|item| item["ok"] == false))
    }

    pub fn default_wait(&self) -> u64 {
        self.fields
            .iter()
            .find(|field| field.name == "waitMs")
            .and_then(|field| field.default)
            .and_then(|value| value().as_u64())
            .unwrap_or(0)
    }
}

pub(super) struct Module {
    pub name: &'static str,
    commands: &'static [Action],
    batch: bool,
}

impl Module {
    pub(super) const fn new(name: &'static str, commands: &'static [Action], batch: bool) -> Self {
        Self {
            name,
            commands,
            batch,
        }
    }

    pub fn actions(&self) -> impl Iterator<Item = &'static Action> {
        self.commands.iter().chain(self.batch.then_some(&BATCH))
    }

    pub fn action(&self, name: &str) -> Result<&'static Action> {
        self.actions()
            .find(|action| action.name == name)
            .ok_or_else(|| Error::invalid("未知模块或操作"))
    }
}

pub(super) fn module(name: &str) -> Option<&'static Module> {
    MODULES.iter().find(|module| module.name == name)
}

pub(super) fn lookup(name: &str) -> Result<&'static Module> {
    module(name).ok_or_else(|| Error::invalid("未知模块或操作"))
}

const fn uint(min: u64, max: u64) -> Kind {
    Kind::Unsigned { min, max }
}

use Kind::{Bool, Choice, NonBlank, Objects, Paths, Ratio, Strings, Text};

const SAFE_INTEGER: u64 = 9_007_199_254_740_991;
const TRACK: Field = Field::new("trackId", NonBlank).required();
const PLAYLIST: Field = Field::new("playlistId", NonBlank).required();
const JOB_ID: Field = Field::new("jobId", NonBlank).required();
const WAIT: Field = Field::new("waitMs", uint(0, MAX_TIMEOUT)).default(|| json!(0));
const LIMIT: Field = Field::new("limit", uint(1, SAFE_INTEGER)).default(|| json!(50));
const CURSOR: Field = Field::new("cursor", NonBlank);
const MUSIC: Execution = Execution::Call(|runtime, request| Box::pin(music::run(runtime, request)));
const MUSIC_JOB: Execution =
    Execution::Job(|runtime, request, job| Box::pin(music::task(runtime, request, job)));
const VIDEO: Execution = Execution::Call(|runtime, request| Box::pin(video::run(runtime, request)));
const VIDEO_JOB: Execution =
    Execution::Job(|runtime, request, job| Box::pin(video::task(runtime, request, job)));
const SPEECH_JOB: Execution =
    Execution::Job(|runtime, request, job| Box::pin(speech::transcribe(runtime, request, job)));
const VIDEO_ID: Field = Field::new("videoId", NonBlank).required();
const JOB: Execution = Execution::Call(|runtime, request| Box::pin(runtime.job_operation(request)));
const WAIT_JOB: Execution =
    Execution::Wait(|runtime, request| Box::pin(runtime.job_operation(request)));
static BATCH: Action = Action::new(
    "batch",
    &[Field::new("steps", Objects).required()],
    "{steps:[{id,data}]}",
    Execution::Batch,
);

pub(super) static MODULES: &[Module] = &[
    Module::new("music", &[
        Action::new("search-online", &[Field::new("query", NonBlank).required(), Field::new("page", uint(1, 300_239_975_158_032)).default(|| json!(1))], "Page<Track>", Execution::Webview),
        Action::new("library", &[Field::new("query", Text), CURSOR, LIMIT], "Page<Track>", MUSIC),
        Action::new("import", &[Field::new("paths", Paths).required(), WAIT], "Job", MUSIC_JOB).partial_items("/result/items"),
        Action::new("download", &[TRACK, WAIT], "Job", MUSIC_JOB),
        Action::new("delete", &[TRACK], "Ack", MUSIC),
        Action::new("reveal", &[TRACK], "Ack", MUSIC),
        Action::new("cover", &[TRACK], "Asset", MUSIC),
        Action::new("lyrics", &[TRACK], "Lyrics", MUSIC),
        Action::new("chorus", &[TRACK], "Range", MUSIC),
        Action::new("player", &[
            Field::new("tabId", NonBlank).required(), Field::new("playing", Bool), Field::new("trackId", NonBlank),
            Field::new("playlistId", NonBlank), Field::new("source", Choice("local/online/playlist")),
            Field::new("step", Choice("previous/next")), Field::new("positionMs", uint(0, SAFE_INTEGER)),
            Field::new("volume", Ratio), Field::new("muted", Bool), Field::new("mode", Choice("list/single/shuffle")),
        ], "Player", Execution::Webview).rules(music::validate_player, "step 与 trackId、playlistId、source 互斥；playlist 来源要求 playlistId，local/online 来源要求 trackId。"),
        Action::new("player-list", &[], "{tabId,title,available}[]", Execution::Webview),
        Action::new("playlist-list", &[], "Playlist[]", MUSIC),
        Action::new("playlist-get", &[PLAYLIST], "Playlist", MUSIC),
        Action::new("playlist-create", &[Field::new("name", NonBlank).required(), Field::new("trackIds", Strings)], "Playlist", MUSIC)
            .rules(music::validate_name, "歌单名称最长为 60 字符。"),
        Action::new("playlist-update", &[PLAYLIST, Field::new("addTrackIds", Strings), Field::new("removeTrackIds", Strings)], "Playlist", MUSIC)
            .rules(music::validate_playlist_update, "至少提交一项增删操作；addTrackIds 与 removeTrackIds 不得包含同一个 ID。"),
        Action::new("playlist-delete", &[PLAYLIST], "Ack", MUSIC),
        Action::new("playlist-collect", &[
            Field::new("songs", Strings).required(), Field::new("name", NonBlank).required(),
            Field::new("intervalMs", uint(0, MAX_TIMEOUT)).default(|| json!(0)), Field::new("randomMs", uint(0, MAX_TIMEOUT)).default(|| json!(0)),
            Field::new("resultNumber", uint(1, SAFE_INTEGER)).default(|| json!(1)), WAIT,
        ], "Job", MUSIC_JOB).desktop(|_, _| true).rules(music::validate_name, "歌单名称最长为 60 字符。"),
    ], true),
    Module::new("video", &[
        Action::new("library-list", &[Field::new("query", Text), CURSOR, LIMIT], "Page<Video>", VIDEO),
        Action::new("import", &[Field::new("paths", Paths).required(), WAIT], "Job", VIDEO_JOB).partial_items("/result/items"),
        Action::new("delete", &[VIDEO_ID], "Ack", VIDEO),
        Action::new("reveal", &[VIDEO_ID], "Ack", VIDEO),
        Action::new("tools", &[], "VideoTools", VIDEO),
        Action::new("download", &[Field::new("input", NonBlank).required(), WAIT], "Job", VIDEO_JOB).desktop(|_, _| true),
        Action::new("convert-mkv", &[Field::new("path", Kind::Path).required(), WAIT], "Job", VIDEO_JOB),
        Action::new("player", &[
            Field::new("tabId", NonBlank).required(), Field::new("playing", Bool), Field::new("videoId", NonBlank),
            Field::new("positionMs", uint(0, SAFE_INTEGER)), Field::new("volume", Ratio), Field::new("muted", Bool),
            Field::new("display", Choice("normal/expanded/fullscreen")),
        ], "Player", Execution::Webview),
        Action::new("player-list", &[], "{tabId,title,available}[]", Execution::Webview),
    ], true),
    Module::new("speech", &[
        Action::new("transcribe", &[
            Field::new("path", Kind::Path).required(),
            Field::new("language", Choice("auto/zh/en/ja/ko/yue")).default(|| json!("auto")),
            Field::new("output", Kind::Path),
            Field::new("filterNoise", Bool).default(|| json!(true)),
            WAIT,
        ], "Job", SPEECH_JOB),
    ], false),
    Module::new("job", &[
        Action::new("get", &[JOB_ID], "Job", JOB).owner(),
        Action::new("list", &[Field::new("state", Choice("queued/running/succeeded/failed/canceled")), CURSOR, LIMIT], "Page<Job>", JOB),
        Action::new("wait", &[JOB_ID, Field::new("waitMs", uint(1, MAX_TIMEOUT)).default(|| json!(30_000))], "Job", WAIT_JOB).owner(),
        Action::new("cancel", &[JOB_ID], "Job", JOB).owner(),
        Action::new("events", &[JOB_ID, Field::new("after", uint(0, u64::MAX)).default(|| json!(0)), Field::new("limit", uint(1, SAFE_INTEGER)).default(|| json!(100))], "Page<Event>", JOB).owner(),
    ], false),
];
