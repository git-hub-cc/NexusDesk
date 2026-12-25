use serde::de::{self, DeserializeSeed, MapAccess, SeqAccess, Visitor};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use std::fmt;

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Error {
    #[serde(skip)]
    pub exit: i32,
    pub code: String,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub details: Option<Value>,
}

impl Error {
    pub fn new(exit: i32, code: &str, message: impl Into<String>) -> Self {
        Self {
            exit,
            code: code.into(),
            message: message.into(),
            details: None,
        }
    }

    pub fn invalid(message: impl Into<String>) -> Self {
        Self::new(2, "INVALID_ARGUMENT", message)
    }

    pub fn missing(message: impl Into<String>) -> Self {
        Self::new(1, "NOT_FOUND", message)
    }

    pub fn timed_out() -> Self {
        Self::new(124, "TIMED_OUT", "等待超时")
    }

    pub fn detail(mut self, details: Value) -> Self {
        self.details = Some(details);
        self
    }
}

pub type Result<T> = std::result::Result<T, Error>;

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Request {
    pub module: String,
    pub action: String,
    pub args: Map<String, Value>,
    pub timeout_ms: u64,
    pub window: Option<String>,
}

type Field = (&'static str, &'static str);

pub fn fields(module: &str, action: &str) -> Option<&'static [Field]> {
    Some(match (module, action) {
        ("music", "search-online") => &[("query", "!str"), ("page", "uint=1")],
        ("music", "library") => &[("query", "str"), ("cursor", "str"), ("limit", "uint=50")],
        ("music", "import") => &[("paths", "!str[]"), ("waitMs", "uint=0")],
        ("music", "download") => &[("trackId", "!str"), ("waitMs", "uint=0")],
        ("music", "delete" | "reveal" | "cover" | "lyrics" | "chorus") => &[("trackId", "!str")],
        ("music", "player") => &[
            ("tabId", "!str"),
            ("playing", "bool"),
            ("trackId", "str"),
            ("playlistId", "str"),
            ("source", "local/online/playlist"),
            ("step", "previous/next"),
            ("positionMs", "uint"),
            ("volume", "ratio"),
            ("muted", "bool"),
            ("mode", "list/single/shuffle"),
        ],
        ("music", "playlist-list" | "player-list") => &[],
        ("music", "playlist-get" | "playlist-delete") => &[("playlistId", "!str")],
        ("music", "playlist-create") => &[("name", "!str"), ("trackIds", "str[]")],
        ("music", "playlist-update") => &[
            ("playlistId", "!str"),
            ("addTrackIds", "str[]"),
            ("removeTrackIds", "str[]"),
        ],
        ("music", "playlist-collect") => &[
            ("songs", "!str[]"),
            ("name", "!str"),
            ("intervalMs", "uint=0"),
            ("randomMs", "uint=0"),
            ("resultNumber", "uint=1"),
            ("waitMs", "uint=0"),
        ],
        ("music", "batch") => &[("steps", "!objects")],
        ("job", "get" | "cancel") => &[("jobId", "!str")],
        ("job", "wait") => &[("jobId", "!str"), ("waitMs", "uint=30000")],
        ("job", "list") => &[
            ("state", "queued/running/succeeded/failed/canceled"),
            ("cursor", "str"),
            ("limit", "uint=50"),
        ],
        ("job", "events") => &[
            ("jobId", "!str"),
            ("after", "uint=0"),
            ("limit", "uint=100"),
        ],
        _ => return None,
    })
}

const MUSIC_ACTIONS: &str = "search-online library import download delete reveal cover lyrics chorus player player-list playlist-list playlist-get playlist-create playlist-update playlist-delete playlist-collect batch";
const JOB_ACTIONS: &str = "get list wait cancel events";

pub fn help(module: &str, action: &str) -> Result<String> {
    let usage = "nexusdesk <music|job> --action <操作> [--参数 值] [--json]\n输入：--request-file PATH | --stdin-json | --stdin-bind FIELD=POINTER\n输出：--json | --select POINTER\n超时：--timeout-ms 30000（普通操作），--wait-ms 控制任务等待";
    if module.is_empty() {
        return Ok(usage.into());
    }
    let actions = match module {
        "music" => MUSIC_ACTIONS,
        "job" => JOB_ACTIONS,
        _ => return Err(Error::invalid("未知模块")),
    };
    if action.is_empty() {
        return Ok(format!("{usage}\n{module} 操作：{actions}"));
    }
    let schema = fields(module, action).ok_or_else(|| Error::invalid("未知操作"))?;
    let output = match (module, action) {
        ("job", "list") => "Page<Job>",
        ("job", "events") => "Page<Event>",
        ("job", _) | ("music", "import" | "download" | "playlist-collect") => "Job",
        ("music", "library" | "search-online") => "Page<Track>",
        ("music", "player") => "Player",
        ("music", "player-list") => "{tabId,title,available}[]",
        ("music", "cover") => "Asset",
        ("music", "lyrics") => "Lyrics",
        ("music", "chorus") => "Range",
        ("music", "delete" | "reveal" | "playlist-delete") => "Ack",
        ("music", "playlist-list") => "Playlist[]",
        ("music", "batch") => "{steps:[{id,data}]}",
        _ => "Playlist",
    };
    let mut lines = vec![
        format!("nexusdesk {module} --action {action}"),
        "带 ! 的字段必填，= 后为默认值，数组使用重复选项或 JSON。".into(),
    ];
    lines.extend(
        schema
            .iter()
            .map(|(key, kind)| format!("  --{} <{kind}>", option(key))),
    );
    if action == "player" {
        lines.push("step 与 trackId、playlistId、source 互斥；playlist 来源要求 playlistId，local/online 来源要求 trackId。".into());
    }
    if action == "playlist-update" {
        lines
            .push("至少提交一项增删操作；addTrackIds 与 removeTrackIds 不得包含同一个 ID。".into());
    }
    lines.push(format!("返回 {output}"));
    Ok(lines.join("\n"))
}

pub fn option(key: &str) -> String {
    let mut name = String::new();
    for ch in key.chars() {
        if ch.is_ascii_uppercase() {
            name.push('-');
            name.push(ch.to_ascii_lowercase());
        } else {
            name.push(ch);
        }
    }
    name
}

fn kind(spec: &str) -> &str {
    spec.trim_start_matches('!')
        .split('=')
        .next()
        .unwrap_or(spec)
}

pub fn insert(args: &mut Map<String, Value>, key: String, value: Value) -> Result<()> {
    if args.contains_key(&key) {
        return Err(Error::invalid(format!("重复字段 {key}")));
    }
    args.insert(key, value);
    Ok(())
}

pub fn flag(
    args: &mut Map<String, Value>,
    schema: &[Field],
    name: &str,
    raw: String,
) -> Result<()> {
    let (key, spec) = schema
        .iter()
        .find(|(key, _)| option(key) == name)
        .ok_or_else(|| Error::invalid(format!("未知选项 --{name}")))?;
    let value = match kind(spec) {
        "str[]" => {
            let array = args.entry(*key).or_insert_with(|| json!([]));
            array
                .as_array_mut()
                .ok_or_else(|| Error::invalid("字段类型冲突"))?
                .push(json!(raw));
            return Ok(());
        }
        "uint" | "ratio" | "bool" => strict_json(&raw)?,
        "objects" => return Err(Error::invalid("对象数组需通过 JSON 输入")),
        _ => json!(raw),
    };
    insert(args, (*key).into(), value)
}

pub fn pointer(value: &str) -> Result<()> {
    if value.is_empty()
        || (value.starts_with('/')
            && value
                .split('~')
                .skip(1)
                .all(|part| part.starts_with(['0', '1'])))
    {
        return Ok(());
    }
    Err(Error::invalid("JSON Pointer 无效"))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Step {
    pub id: String,
    pub action: String,
    pub args: Map<String, Value>,
    #[serde(default)]
    pub bind: Map<String, Value>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Binding {
    pub step: String,
    pub pointer: String,
}

pub fn steps(args: &Map<String, Value>) -> Result<Vec<Step>> {
    let steps: Vec<Step> =
        serde_json::from_value(args["steps"].clone()).map_err(|e| Error::invalid(e.to_string()))?;
    let mut seen = std::collections::HashSet::new();
    for step in &steps {
        if step.id.trim().is_empty() || seen.contains(&step.id) || step.action == "batch" {
            return Err(Error::invalid("批次步骤 ID 必须非空且唯一，批次不能嵌套"));
        }
        validate("music", &step.action, &step.args, &step.bind)?;
        for value in step.bind.values() {
            let binding: Binding =
                serde_json::from_value(value.clone()).map_err(|e| Error::invalid(e.to_string()))?;
            pointer(&binding.pointer)?;
            if !seen.contains(&binding.step) {
                return Err(Error::invalid("绑定只能引用前序步骤"));
            }
        }
        seen.insert(step.id.clone());
    }
    Ok(steps)
}

pub fn validate(
    module: &str,
    action: &str,
    args: &Map<String, Value>,
    bound: &Map<String, Value>,
) -> Result<()> {
    let schema = fields(module, action).ok_or_else(|| Error::invalid("未知模块或操作"))?;
    for key in args.keys().chain(bound.keys()) {
        if !schema.iter().any(|(field, _)| field == key)
            || (args.contains_key(key) && bound.contains_key(key))
        {
            return Err(Error::invalid(format!("未知或重复字段 {key}")));
        }
    }
    for &(key, spec) in schema {
        let Some(value) = args.get(key) else {
            if spec.starts_with('!') && !bound.contains_key(key) {
                return Err(Error::invalid(format!("缺少字段 {key}")));
            }
            continue;
        };
        let nonblank = |value: &Value| value.as_str().is_some_and(|v| !v.trim().is_empty());
        let valid = match kind(spec) {
            "str" => {
                if key == "query" && action == "library" {
                    value.is_string()
                } else {
                    nonblank(value)
                }
            }
            "str[]" => value.as_array().is_some_and(|values| {
                (!spec.starts_with('!') || !values.is_empty()) && values.iter().all(nonblank)
            }),
            "objects" => value
                .as_array()
                .is_some_and(|values| !values.is_empty() && values.iter().all(Value::is_object)),
            "uint" => value.as_u64().is_some_and(|v| match key {
                "page" => (1..=300_239_975_158_032).contains(&v),
                "limit" | "resultNumber" => (1..=9_007_199_254_740_991).contains(&v),
                "positionMs" => v <= 9_007_199_254_740_991,
                "intervalMs" | "randomMs" => v <= super::runtime::MAX_TIMEOUT,
                "waitMs" => v <= super::runtime::MAX_TIMEOUT && (action != "wait" || v > 0),
                _ => true,
            }),
            "ratio" => value.as_f64().is_some_and(|v| (0.0..=1.0).contains(&v)),
            "bool" => value.is_boolean(),
            choices => value
                .as_str()
                .is_some_and(|v| choices.split('/').any(|choice| choice == v)),
        };
        if !valid {
            return Err(Error::invalid(format!("字段 {key} 类型或取值无效")));
        }
    }
    if let Some(name) = args.get("name").and_then(Value::as_str)
        && name.trim().chars().count() > 60
    {
        return Err(Error::invalid("歌单名称最长为 60 字符"));
    }
    if action == "player" {
        let has = |key| args.contains_key(key) || bound.contains_key(key);
        if (has("step") && ["trackId", "playlistId", "source"].into_iter().any(has))
            || (args.get("source").and_then(Value::as_str) == Some("playlist")
                && !has("playlistId"))
            || (matches!(
                args.get("source").and_then(Value::as_str),
                Some("local" | "online")
            ) && (!has("trackId") || has("playlistId")))
        {
            return Err(Error::invalid("播放器选曲参数冲突或缺失"));
        }
    }
    if action == "playlist-update" {
        let ids = |key| {
            args.get(key)
                .and_then(Value::as_array)
                .map(Vec::as_slice)
                .unwrap_or(&[])
        };
        if (ids("addTrackIds").is_empty()
            && ids("removeTrackIds").is_empty()
            && !bound.contains_key("addTrackIds")
            && !bound.contains_key("removeTrackIds"))
            || ids("addTrackIds")
                .iter()
                .any(|id| ids("removeTrackIds").contains(id))
        {
            return Err(Error::invalid(
                "至少提交一项增删操作，同一 ID 不可同时新增和移除",
            ));
        }
    }
    Ok(())
}

struct Strict;
impl<'de> DeserializeSeed<'de> for Strict {
    type Value = Value;
    fn deserialize<D: serde::Deserializer<'de>>(
        self,
        deserializer: D,
    ) -> std::result::Result<Value, D::Error> {
        deserializer.deserialize_any(self)
    }
}
impl<'de> Visitor<'de> for Strict {
    type Value = Value;
    fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
        f.write_str("JSON 值")
    }
    fn visit_bool<E: de::Error>(self, v: bool) -> std::result::Result<Value, E> {
        Ok(json!(v))
    }
    fn visit_i64<E: de::Error>(self, v: i64) -> std::result::Result<Value, E> {
        Ok(json!(v))
    }
    fn visit_u64<E: de::Error>(self, v: u64) -> std::result::Result<Value, E> {
        Ok(json!(v))
    }
    fn visit_f64<E: de::Error>(self, v: f64) -> std::result::Result<Value, E> {
        Ok(json!(v))
    }
    fn visit_str<E: de::Error>(self, v: &str) -> std::result::Result<Value, E> {
        Ok(json!(v))
    }
    fn visit_unit<E: de::Error>(self) -> std::result::Result<Value, E> {
        Ok(Value::Null)
    }
    fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> std::result::Result<Value, A::Error> {
        let mut values = Vec::new();
        while let Some(value) = seq.next_element_seed(Strict)? {
            values.push(value);
        }
        Ok(Value::Array(values))
    }
    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> std::result::Result<Value, A::Error> {
        let mut values = Map::new();
        while let Some(key) = map.next_key::<String>()? {
            if values.contains_key(&key) {
                return Err(de::Error::custom(format!("重复字段 {key}")));
            }
            values.insert(key, map.next_value_seed(Strict)?);
        }
        Ok(Value::Object(values))
    }
}

pub fn strict_json(raw: &str) -> Result<Value> {
    let mut parser = serde_json::Deserializer::from_str(raw.trim_start_matches('\u{feff}'));
    let value = Strict
        .deserialize(&mut parser)
        .map_err(|e| Error::invalid(e.to_string()))?;
    parser.end().map_err(|e| Error::invalid(e.to_string()))?;
    Ok(value)
}
