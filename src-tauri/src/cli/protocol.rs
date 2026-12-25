use super::operations::{self, Action, Field, Kind};
use serde::de::{self, DeserializeSeed, MapAccess, SeqAccess, Visitor};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use std::fmt;
use std::path::Path;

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
    pub cwd: std::path::PathBuf,
}

pub fn help(module: &str, action: &str) -> Result<String> {
    let modules = operations::MODULES
        .iter()
        .map(|m| m.name)
        .collect::<Vec<_>>()
        .join("|");
    let usage = format!(
        "nexusdesk <{modules}> --action <操作> [--参数 值] [--json]\n输入：--request-file PATH | --stdin-json | --stdin-bind FIELD=POINTER\n输出：--json | --select POINTER\n超时：--timeout-ms 30000（普通操作），--wait-ms 控制任务等待"
    );
    if module.is_empty() {
        return Ok(usage);
    }
    let module = operations::module(module).ok_or_else(|| Error::invalid("未知模块"))?;
    if action.is_empty() {
        let actions = module
            .actions()
            .map(|action| action.name)
            .collect::<Vec<_>>()
            .join(" ");
        return Ok(format!("{usage}\n{} 操作：{actions}", module.name));
    }
    let definition = module.action(action)?;
    let mut lines = vec![
        format!("nexusdesk {} --action {action}", module.name),
        "带 ! 的字段必填，= 后为默认值，数组使用重复选项或 JSON。".into(),
    ];
    lines.extend(
        definition
            .fields
            .iter()
            .map(|field| format!("  --{} <{}>", option(field.name), field.description())),
    );
    if !definition.notes.is_empty() {
        lines.push(definition.notes.into());
    }
    lines.push(format!("返回 {}", definition.output));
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
    let field = schema
        .iter()
        .find(|field| option(field.name) == name)
        .ok_or_else(|| Error::invalid(format!("未知选项 --{name}")))?;
    let value = match field.kind {
        Kind::Strings | Kind::Paths => {
            let array = args.entry(field.name).or_insert_with(|| json!([]));
            array
                .as_array_mut()
                .ok_or_else(|| Error::invalid("字段类型冲突"))?
                .push(json!(raw));
            return Ok(());
        }
        Kind::Unsigned { .. } | Kind::Integer | Kind::Number | Kind::Ratio | Kind::Bool => {
            strict_json(&raw)?
        }
        Kind::Object | Kind::Objects => {
            return Err(Error::invalid("对象与对象数组需通过 JSON 输入"));
        }
        _ => json!(raw),
    };
    insert(args, field.name.into(), value)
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
    pub bind: std::collections::BTreeMap<String, Binding>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Binding {
    pub step: String,
    pub pointer: String,
}

pub fn steps(module: &operations::Module, args: &Map<String, Value>) -> Result<Vec<Step>> {
    let steps: Vec<Step> =
        serde_json::from_value(args["steps"].clone()).map_err(|e| Error::invalid(e.to_string()))?;
    let mut seen = std::collections::HashSet::new();
    for step in &steps {
        if step.id.trim().is_empty() || seen.contains(&step.id) || step.action == "batch" {
            return Err(Error::invalid("批次步骤 ID 必须非空且唯一，批次不能嵌套"));
        }
        let action = module.action(&step.action)?;
        validate(action, &step.args, &|key| step.bind.contains_key(key))?;
        for key in step.bind.keys() {
            if !action.fields.iter().any(|field| field.name == key) || step.args.contains_key(key) {
                return Err(Error::invalid(format!("未知或重复字段 {key}")));
            }
        }
        for binding in step.bind.values() {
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
    action: &Action,
    args: &Map<String, Value>,
    bound: &dyn Fn(&str) -> bool,
) -> Result<()> {
    for key in args.keys() {
        if !action.fields.iter().any(|field| field.name == key) {
            return Err(Error::invalid(format!("未知字段 {key}")));
        }
    }
    for field in action.fields {
        match args.get(field.name) {
            Some(value) if !field.accepts(value) => {
                return Err(Error::invalid(format!(
                    "字段 {} 类型或取值无效",
                    field.name
                )));
            }
            None if field.required && !bound(field.name) => {
                return Err(Error::invalid(format!("缺少字段 {}", field.name)));
            }
            _ => {}
        }
    }
    if let Some(validate) = action.validate {
        validate(args, bound)?;
    }
    Ok(())
}

pub fn steps_require_desktop(module: &operations::Module, steps: &[Step]) -> Result<bool> {
    for step in steps {
        if module
            .action(&step.action)?
            .requires_desktop(&step.args, &|key| step.bind.contains_key(key))
        {
            return Ok(true);
        }
    }
    Ok(false)
}

pub fn prepare(action: &Action, request: &mut Request) -> Result<()> {
    for field in action.fields {
        if let Some(default) = field.default {
            request.args.entry(field.name).or_insert_with(default);
        }
        let Some(value) = request.args.get_mut(field.name) else {
            continue;
        };
        if value.is_null() {
            continue;
        }
        match field.kind {
            Kind::Path => resolve_path(value, &request.cwd)?,
            Kind::Paths => {
                for path in value.as_array_mut().unwrap() {
                    resolve_path(path, &request.cwd)?;
                }
            }
            _ => {}
        }
    }
    Ok(())
}

fn resolve_path(value: &mut Value, cwd: &Path) -> Result<()> {
    let path = Path::new(value.as_str().unwrap());
    if !path.is_absolute() {
        let absolute = cwd.join(path);
        if !absolute.is_absolute() {
            return Err(Error::invalid("无法从调用目录解析路径"));
        }
        *value = json!(absolute);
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
