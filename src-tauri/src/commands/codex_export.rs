use serde_json::{Value, json};
use std::collections::HashMap;

fn text(value: &Value) -> &str {
    value.as_str().unwrap_or("")
}
fn decode(source: &str) -> Value {
    let mut value = Value::String(source.into());
    for _ in 0..8 {
        let Some(source) = value.as_str() else { break };
        let Ok(next) = serde_json::from_str(source) else {
            break;
        };
        value = next;
    }
    value
}
fn array(value: &Value) -> Vec<Value> {
    value.as_array().cloned().unwrap_or_default()
}
fn call(value: &Value) -> bool {
    matches!(text(&value["type"]), "function_call" | "custom_tool_call")
}
fn result(value: &Value) -> bool {
    matches!(
        text(&value["type"]),
        "function_call_output" | "custom_tool_call_output"
    )
}

fn message(source: &str) -> (Value, Vec<Value>) {
    let decoded = decode(source);
    let source = decoded
        .as_str()
        .unwrap_or(source)
        .replace("\r\n", "\n")
        .replace('\r', "\n");
    let body = source
        .split_once("\n\n")
        .filter(|(head, _)| !head.starts_with("data:") && !head.starts_with("event:"))
        .map_or(source.as_str(), |(_, body)| body);
    let mut response = decode(body);
    let mut completed: Vec<(String, Value)> = Vec::new();
    let mut deltas: Vec<(String, String)> = Vec::new();
    for block in body.split("\n\n") {
        let data = block
            .lines()
            .filter_map(|line| {
                line.strip_prefix("data:")
                    .map(|s| s.strip_prefix(' ').unwrap_or(s))
            })
            .collect::<Vec<_>>()
            .join("\n");
        let event = decode(&data);
        if let Some(fields) = event["response"].as_object() {
            if !response.is_object() {
                response = json!({});
            }
            response.as_object_mut().unwrap().extend(fields.clone());
        }
        let kind = block
            .lines()
            .find_map(|line| line.strip_prefix("event:").map(str::trim))
            .unwrap_or(text(&event["type"]));
        let id = event
            .get("item_id")
            .or(event.get("output_index"))
            .unwrap_or(&Value::Null)
            .to_string();
        if kind == "response.output_item.done" {
            let key = event["item"]
                .get("id")
                .unwrap_or(&event["output_index"])
                .to_string();
            if let Some(item) = completed.iter_mut().find(|(id, _)| id == &key) {
                item.1 = event["item"].clone();
            } else {
                completed.push((key, event["item"].clone()));
            }
        } else if (kind.contains("output_text.") || kind.contains("refusal."))
            && (kind.ends_with(".delta") || kind.ends_with(".done"))
        {
            let key = format!(
                "{id}/{}/{kind}",
                event.get("content_index").unwrap_or(&json!(0))
            )
            .replace(".delta", "")
            .replace(".done", "");
            let index = deltas
                .iter()
                .position(|(k, _)| k == &key)
                .unwrap_or_else(|| {
                    deltas.push((key, String::new()));
                    deltas.len() - 1
                });
            if let Some(delta) = event["delta"].as_str() {
                deltas[index].1.push_str(delta);
            } else if let Some(value) = event["text"].as_str() {
                deltas[index].1 = value.into();
            }
        }
    }
    let mut output = array(&response["output"]);
    if output.is_empty() {
        output.extend(completed.iter().map(|(_, value)| value.clone()));
        output.extend(
            deltas
                .into_iter()
                .filter(|(key, _)| {
                    !completed
                        .iter()
                        .any(|(id, _)| key.starts_with(&format!("{id}/")))
                })
                .map(|(_, value)| json!({"role":"assistant", "content":value})),
        );
    }
    (response, output)
}
fn input(body: &Value) -> Vec<Value> {
    if body["input"].is_string() {
        vec![json!({"role":"user","content":body["input"]})]
    } else {
        array(&body["input"])
    }
}
fn fingerprint(value: &Value) -> String {
    if value["call_id"].is_string() {
        return format!("{}:{}", value["type"], value["call_id"]);
    }
    if matches!(text(&value["role"]), "user" | "assistant") {
        let content = if value["content"].is_string() {
            json!([{"type":"text","text":value["content"]}])
        } else if value["content"].is_array() {
            Value::Array(
                array(&value["content"])
                    .into_iter()
                    .map(|part| {
                        if part["text"].is_string()
                            && matches!(text(&part["type"]), "text" | "input_text" | "output_text")
                        {
                            json!({"type":"text","text":part["text"]})
                        } else {
                            part
                        }
                    })
                    .collect(),
            )
        } else {
            value["content"].clone()
        };
        return json!([value["role"], content]).to_string();
    }
    value.to_string()
}
fn content(value: &Value) -> String {
    if let Some(value) = value.as_str() {
        return value.into();
    }
    array(value)
        .iter()
        .map(|part| {
            if let Some(s) = part["text"].as_str().or(part["refusal"].as_str()) {
                s.into()
            } else if text(&part["type"]).contains("image") {
                "[图片]".into()
            } else if text(&part["type"]).contains("file") {
                "[文件附件]".into()
            } else {
                String::new()
            }
        })
        .filter(|s: &String| !s.is_empty())
        .collect::<Vec<_>>()
        .join("\n\n")
}
fn fence(value: &str, language: &str) -> String {
    let length = value
        .split(|c| c != '`')
        .map(str::len)
        .max()
        .unwrap_or(0)
        .saturating_add(1)
        .max(3);
    let marker = "`".repeat(length);
    format!("{marker}{language}\n{value}\n{marker}")
}
fn name(value: &str) -> String {
    value.replace(['\r', '\n', '*', '<', '>'], "")
}
fn render(value: &Value, names: &HashMap<String, String>) -> String {
    match text(&value["role"]) {
        "system" | "developer" => return String::new(),
        "user" => return content(&value["content"]),
        "assistant" => {
            let s = content(&value["content"]);
            return if s.is_empty() {
                s
            } else {
                format!("**AI**\n\n{s}")
            };
        }
        _ => {}
    }
    if text(&value["type"]) == "message" {
        let s = content(&value["content"]);
        return if s.is_empty() {
            s
        } else {
            format!("**AI**\n\n{s}")
        };
    }
    if call(value) {
        let raw = value
            .get("arguments")
            .or(value.get("input"))
            .cloned()
            .unwrap_or(Value::Null);
        let args = raw.as_str().map(decode).unwrap_or(raw);
        let command = args
            .get("cmd")
            .or(args.get("command"))
            .or(args.get("code"))
            .unwrap_or(&args);
        let s = command
            .as_str()
            .map(String::from)
            .unwrap_or_else(|| serde_json::to_string_pretty(command).unwrap());
        let tool = value["name"].as_str().unwrap_or("未知工具");
        let lower = tool.to_lowercase();
        let language = if ["exec", "shell", "terminal", "powershell"]
            .iter()
            .any(|s| lower.contains(s))
            || regex::Regex::new(r"(?i)\$[a-z_]+\s*=|Get-ChildItem|Write-Output")
                .unwrap()
                .is_match(&s)
        {
            "powershell"
        } else if lower.contains("python") {
            "python"
        } else if ["node", "javascript", "typescript"]
            .iter()
            .any(|s| lower.contains(s))
        {
            "javascript"
        } else {
            "text"
        };
        return format!("**AI → 程序 · {}**\n\n{}", name(tool), fence(&s, language));
    }
    if result(value) {
        let s = if value["output"].is_array() {
            content(&value["output"])
        } else {
            value["output"]
                .as_str()
                .map(String::from)
                .unwrap_or_else(|| serde_json::to_string_pretty(&value["output"]).unwrap())
        };
        let label = names
            .get(text(&value["call_id"]))
            .map(String::as_str)
            .unwrap_or("工具结果");
        let heading = format!("**程序 → AI · {}**", name(label));
        let length = s.encode_utf16().count();
        return if length <= 500 && s.split('\n').count() <= 10 {
            format!("{heading}\n\n{}", fence(&s, "text"))
        } else {
            format!(
                "{heading}\n\n<details>\n<summary>展开执行结果（{length} 字符）</summary>\n\n{}\n\n</details>",
                fence(&s, "text")
            )
        };
    }
    String::new()
}

struct Request {
    raw: Value,
    body: Value,
    response: Value,
    input: Vec<Value>,
    output: Vec<Value>,
}
impl Request {
    fn parse(mut raw: Value) -> Self {
        let (body, _) = message(text(&raw["requestMessage"].take()));
        let (response, output) = message(text(&raw["responseMessage"].take()));
        let input = input(&body);
        Self {
            raw,
            body,
            response,
            input,
            output,
        }
    }
}

fn render_export(mut requests: Vec<Request>, operations: Value) -> String {
    requests.sort_by(|a, b| {
        a.raw["startedAt"]
            .as_f64()
            .unwrap_or(0.)
            .total_cmp(&b.raw["startedAt"].as_f64().unwrap_or(0.))
            .then_with(|| b.raw["id"].as_i64().cmp(&a.raw["id"].as_i64()))
    });
    let mut sessions: Vec<Vec<usize>> = Vec::new();
    let mut explicit: HashMap<String, usize> = HashMap::new();
    let mut responses: HashMap<String, usize> = HashMap::new();
    for (index, request) in requests.iter().enumerate() {
        let sid = request.body["client_metadata"]["session_id"].as_str();
        let key = sid.map(|sid| json!([request.raw["url"], sid]).to_string());
        let mut found = key.as_ref().and_then(|key| explicit.get(key)).copied();
        if found.is_none() {
            if let Some(&parent) = responses.get(text(&request.body["previous_response_id"])) {
                let conflict = sessions[parent].iter().any(|&i| {
                    let old = requests[i].body["client_metadata"]["session_id"].as_str();
                    sid.is_some() && old.is_some() && sid != old
                });
                if !conflict {
                    found = Some(parent);
                }
            }
        }
        if found.is_none() && key.is_none() {
            let matching: Vec<_> = sessions
                .iter()
                .enumerate()
                .filter(|(_, session)| {
                    let last = &requests[*session.last().unwrap()];
                    requests[session[0]].raw["url"] == request.raw["url"]
                        && (request.input.iter().any(|v| {
                            result(v)
                                && session.iter().any(|&i| {
                                    requests[i]
                                        .output
                                        .iter()
                                        .any(|c| call(c) && c["call_id"] == v["call_id"])
                                })
                        }) || (last.input.iter().any(|v| v["role"] == "user")
                            && request.input.len() >= last.input.len()
                            && last
                                .input
                                .iter()
                                .zip(&request.input)
                                .all(|(a, b)| fingerprint(a) == fingerprint(b))))
                })
                .map(|(i, _)| i)
                .collect();
            if matching.len() == 1 {
                found = Some(matching[0]);
            }
        }
        let session = found.unwrap_or_else(|| {
            sessions.push(Vec::new());
            sessions.len() - 1
        });
        sessions[session].push(index);
        if let Some(key) = key {
            explicit.insert(key, session);
        }
        if let Some(id) = request.response["id"].as_str() {
            responses.insert(id.to_string(), session);
        }
    }
    let mut lines=vec!["# Codex 请求记录".into(),String::new(),format!("导出 {} 条捕获请求 · {} 个会话",requests.len(),sessions.len()),String::new(),"> 范围：当前面板保留的请求快照。按用户请求整理，重复历史仅保留一次；省略系统配置、推理和原始报文。起始上下文可能早于捕获范围，长工具结果可展开查看。".into(),String::new()];
    for (si, session) in sessions.iter().enumerate() {
        lines.push(format!("## 会话 {}\n", si + 1));
        let mut seen: HashMap<String, usize> = HashMap::new();
        let mut names = HashMap::new();
        let mut turn = 0;
        for (ri, &index) in session.iter().enumerate() {
            let r = &requests[index];
            for v in r.input.iter().chain(&r.output) {
                if call(v) {
                    names.insert(
                        text(&v["call_id"]).to_string(),
                        v["name"].as_str().unwrap_or("未知工具").into(),
                    );
                }
            }
            let incremental = r.body["previous_response_id"].is_string() && ri > 0;
            let last_user = r.input.iter().rposition(|v| v["role"] == "user");
            let mut counts = HashMap::new();
            for (i, v) in r.input.iter().enumerate() {
                let key = fingerprint(v);
                let count = counts.entry(key.clone()).or_insert(0);
                *count += 1;
                let previous = *seen.get(&key).unwrap_or(&0);
                if (!incremental && *count <= previous)
                    || (incremental && v["call_id"].is_string() && previous > 0)
                {
                    continue;
                }
                seen.insert(key, if incremental { previous + 1 } else { *count });
                if ri == 0 && last_user.is_some_and(|last| i < last) {
                    continue;
                }
                let rendered = render(v, &names);
                if v["role"] == "user" {
                    turn += 1;
                    lines.push(format!(
                        "### 用户请求 {turn}{}\n",
                        if ri == 0 { "（起始上下文）" } else { "" }
                    ));
                } else if !rendered.is_empty() && turn == 0 {
                    lines.push("### 自动续接（用户请求未捕获）\n".into());
                    turn += 1;
                }
                if !rendered.is_empty() {
                    lines.push(format!("{rendered}\n"));
                }
            }
            if turn == 0 {
                lines.push("### 自动交互（用户请求未捕获）\n".into());
                turn += 1;
            }
            let op = &operations[r.raw["id"].to_string()];
            let model = r.body["model"]
                .as_str()
                .map(|s| format!(" · {}", s.replace(['\r', '\n'], " ")))
                .unwrap_or_default();
            let network = if r.raw["metricsUnavailable"] == true {
                "耗时未记录".into()
            } else {
                format!("网络 {} ms", r.raw["timeMs"])
            };
            let label = if op["timeMs"].is_number() {
                format!("{}ms", op["timeMs"])
            } else {
                match text(&op["state"]) {
                    "excluded" => "已收到工具结果，本次不计时".into(),
                    "unavailable" => "无法计算".into(),
                    "unmatched" => "续接未匹配".into(),
                    _ => "等待工具结果".into(),
                }
            };
            lines.push(format!(
                "> *交互 {}{model} · {network}{}*\n",
                ri + 1,
                if op.is_object() {
                    format!(" · 工具续接间隔 {label}")
                } else {
                    String::new()
                }
            ));
            let endpoint = text(&r.raw["url"]).split(['?', '#']).next().unwrap_or("");
            let endpoint = regex::Regex::new(r"(?i)(https?://)[^/]*@")
                .unwrap()
                .replace(endpoint, "$1");
            let mut diagnostic = json!({"requestId":r.raw["id"],"endpoint":endpoint,"startedAt":r.raw["startedAt"],"networkTimeMs":if r.raw["metricsUnavailable"]==true { Value::Null } else { r.raw["timeMs"].clone() },"streamState":r.raw["streamState"],"sessionId":r.body["client_metadata"]["session_id"],"responseId":r.response["id"],"previousResponseId":r.body["previous_response_id"],"callIds":r.output.iter().filter(|v| call(v)).map(|v| &v["call_id"]).collect::<Vec<_>>(),"resultCallIds":r.input.iter().filter(|v| result(v)).map(|v| &v["call_id"]).collect::<Vec<_>>(),"truncated":r.raw["truncated"]==true,"inFlight":r.raw["inFlight"]==true,"metricsUnavailable":r.raw["metricsUnavailable"]==true,"operationState":op["state"],"operationReason":op["reason"]});
            for key in [
                "continuationRequestId",
                "responseEndedAt",
                "continuationStartedAt",
                "matchBasis",
            ] {
                diagnostic[key] = op[key].clone();
            }
            diagnostic["matchedCallIds"] = json!(array(&op["matchedCallIds"]));
            lines.push(format!(
                "> 关联诊断：\n\n```json\n{}\n```\n",
                serde_json::to_string_pretty(&diagnostic).unwrap()
            ));
            for v in &r.output {
                *seen.entry(fingerprint(v)).or_default() += 1;
                let s = render(v, &names);
                if !s.is_empty() {
                    lines.push(format!("{s}\n"));
                }
            }
            let mut notices = Vec::new();
            if let Some(error) = r.raw["archiveError"].as_str() {
                notices.push(format!(
                    "请求 {} 正文不可用：{}",
                    r.raw["id"],
                    error.replace(['\r', '\n'], " ")
                ));
            }
            if r.raw["inFlight"] == true {
                notices.push("响应接收中，内容尚未完整".into());
            }
            if r.raw["truncated"] == true {
                notices.push("捕获报文已截断".into());
            }
            if r.raw["failed"] == true || r.raw["status"].as_i64().is_some_and(|s| s >= 400) {
                notices.push(format!(
                    "请求失败（HTTP {}）",
                    r.raw["status"]
                        .as_i64()
                        .map(|s| s.to_string())
                        .unwrap_or("未知".into())
                ));
            }
            if r.raw["streamState"] == "closed" {
                notices.push("客户端关闭响应".into());
            }
            if r.raw["streamState"] == "unconfirmed" {
                notices.push("响应完成未确认".into());
            }
            if !notices.is_empty() {
                lines.push(format!("> {}\n", notices.join("；")));
            }
        }
    }
    format!("{}\n", lines.join("\n").trim_end())
}

#[derive(serde::Serialize)]
pub struct MarkdownReport {
    content: String,
    warnings: Vec<String>,
}

fn prepare_report(
    items: Vec<Value>,
    operations: Value,
    read_detail: impl Fn(i64) -> Result<Value, String>,
) -> MarkdownReport {
    let mut warnings = Vec::new();
    let requests = items
        .into_iter()
        .map(|mut item| {
            if item["archived"] == true {
                let detail = item["id"]
                    .as_i64()
                    .and_then(|id| (-1_000_000_000_000_i64).checked_sub(id))
                    .ok_or_else(|| "无效的请求 ID".to_string())
                    .and_then(&read_detail);
                match detail {
                    Ok(mut detail)
                        if detail["requestMessage"].is_string()
                            && detail["responseMessage"].is_string() =>
                    {
                        item["requestMessage"] = detail["requestMessage"].take();
                        item["responseMessage"] = detail["responseMessage"].take();
                    }
                    Ok(_) => item["archiveError"] = json!("归档缺少请求或响应正文"),
                    Err(error) => item["archiveError"] = error.into(),
                }
            }
            if let Some(error) = item["archiveError"].as_str() {
                warnings.push(format!("请求 {} 正文不可用：{error}", item["id"]));
            }
            Request::parse(item)
        })
        .collect();
    MarkdownReport {
        content: render_export(requests, operations),
        warnings,
    }
}

#[tauri::command]
pub async fn codex_export_markdown(
    items: Vec<Value>,
    operations: Value,
) -> Result<MarkdownReport, String> {
    tauri::async_runtime::spawn_blocking(move || {
        prepare_report(
            items,
            operations,
            super::codex_diagnostics::read_request_detail,
        )
    })
    .await
    .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn report_keeps_other_requests_when_archives_are_missing_or_corrupt() {
        let directory = tempfile::tempdir().unwrap();
        std::fs::write(directory.path().join("2.json"), "{").unwrap();
        let report = prepare_report(
            vec![
                json!({"id":-1000000000001_i64,"archived":true}),
                json!({"id":-1000000000002_i64,"archived":true}),
                request(
                    3,
                    json!({"input":[{"role":"user","content":"可用请求"}]}),
                    json!([]),
                ),
            ],
            json!({}),
            |id| {
                let file = std::fs::File::open(directory.path().join(format!("{id}.json")))
                    .map_err(|error| error.to_string())?;
                serde_json::from_reader(file).map_err(|error| error.to_string())
            },
        );
        assert_eq!(report.warnings.len(), 2);
        assert!(report.warnings[0].contains("-1000000000001"));
        assert!(report.warnings[1].contains("-1000000000002"));
        assert!(report.content.contains("导出 3 条捕获请求"));
        assert!(report.content.contains("可用请求"));
        assert_eq!(report.content.matches("正文不可用").count(), 2);
    }

    fn export(items: Vec<Value>, operations: Value) -> String {
        render_export(items.into_iter().map(Request::parse).collect(), operations)
    }
    fn request(id: i64, body: Value, output: Value) -> Value {
        json!({"id":id,"url":"https://secret@example.com/responses?token=secret","startedAt":id*1000,"timeMs":200,"status":200,"requestMessage":body.to_string(),"responseMessage":json!({"id":format!("r{id}"),"output":output}).to_string()})
    }
    #[test]
    fn groups_continuations_and_redacts_endpoint() {
        let first = request(
            1,
            json!({"input":"检查项目","client_metadata":{"session_id":"a"}}),
            json!([{"type":"function_call","call_id":"c1","name":"exec_command","arguments":"echo ```"}]),
        );
        let second = request(
            2,
            json!({"previous_response_id":"r1","input":[{"type":"function_call_output","call_id":"c1","output":"完成"}]}),
            json!([]),
        );
        let markdown = export(vec![second, first], json!({}));
        assert!(markdown.contains("2 条捕获请求 · 1 个会话"));
        assert_eq!(markdown.matches("检查项目").count(), 1);
        assert!(markdown.contains("````powershell"));
        assert!(markdown.contains("程序 → AI · exec_command"));
        assert!(!markdown.contains("secret"));
    }
    #[test]
    fn explicit_sessions_do_not_merge_through_response_ids() {
        let first = request(
            1,
            json!({"client_metadata":{"session_id":"a"},"input":"相同输入"}),
            json!([]),
        );
        let second = request(
            2,
            json!({"client_metadata":{"session_id":"b"},"previous_response_id":"r1","input":"相同输入"}),
            json!([]),
        );
        assert!(export(vec![first, second], json!({})).contains("2 个会话"));
    }
    #[test]
    fn parses_stream_and_prefers_completed_items() {
        let stream = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n\r\ndata: {\"type\":\"response.output_text.delta\",\"item_id\":\"m1\",\"delta\":\"半截\"}\n\ndata: {\"type\":\"response.output_item.done\",\"item\":{\"id\":\"m1\",\"role\":\"assistant\",\"content\":\"完整\"}}\n\n";
        let (_, output) = message(stream);
        assert_eq!(output.len(), 1);
        assert_eq!(output[0]["content"], "完整");
    }
    #[test]
    fn normalizes_replayed_text_but_preserves_attachments() {
        assert_eq!(
            fingerprint(&json!({"role":"assistant","content":"你好"})),
            fingerprint(
                &json!({"role":"assistant","content":[{"type":"input_text","text":"你好"}]})
            )
        );
        assert_ne!(
            fingerprint(&json!({"role":"user","content":[{"type":"input_image","image_url":"a"}]})),
            fingerprint(&json!({"role":"user","content":[{"type":"input_image","image_url":"b"}]}))
        );
    }
}
