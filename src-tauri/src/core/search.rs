use regex::{Regex, RegexBuilder};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    io::Read,
    path::Path,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchResult {
    path: String,
    title: String,
    relative_path: String,
    snippet: String,
    score: f32,
    match_start: Option<usize>,
    match_end: Option<usize>,
}

#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct SearchOptions {
    extensions: String,
    case_sensitive: bool,
    regex: bool,
    whole_word: bool,
    include_ignored: bool,
}

#[derive(Default)]
pub struct SearchState(pub Mutex<HashMap<String, Arc<AtomicBool>>>);

fn matcher(query: &str, options: &SearchOptions) -> Result<Regex, String> {
    let pattern = if options.regex {
        query.to_owned()
    } else {
        regex::escape(query)
    };
    let pattern = if options.whole_word {
        format!(r"\b(?:{pattern})\b")
    } else {
        pattern
    };
    RegexBuilder::new(&pattern)
        .case_insensitive(!options.case_sensitive)
        .size_limit(4 * 1024 * 1024)
        .build()
        .map_err(|e| format!("无效的搜索表达式：{e}"))
}

fn matching_snippet(content: &str, pattern: &Regex) -> String {
    let Some(found) = pattern.find(content) else {
        return String::new();
    };
    let line_start = content[..found.start()]
        .rfind(['\r', '\n'])
        .map_or(0, |index| index + 1);
    let start = content[line_start..found.start()]
        .char_indices()
        .rev()
        .nth(23)
        .map_or(line_start, |(index, _)| line_start + index);
    // 优先保留完整命中，剩余字符预算用于展示后文。
    let remaining = 200usize.saturating_sub(content[start..found.end()].chars().count());
    let end = content[found.end()..]
        .char_indices()
        .nth(remaining)
        .map_or(content.len(), |(index, _)| found.end() + index);
    let text = &content[start..end];
    format!(
        "{}{}{}",
        if start > 0 { "…" } else { "" },
        text,
        if end < content.len() { "…" } else { "" }
    )
}

fn editor_offset(content: &str, byte_offset: usize) -> usize {
    let prefix = &content[..byte_offset];
    prefix.encode_utf16().count() - prefix.matches("\r\n").count()
}

fn search(
    root: &Path,
    query: &str,
    options: &SearchOptions,
    cancelled: &AtomicBool,
) -> Result<Vec<SearchResult>, String> {
    let pattern = matcher(query, options)?;
    let extensions: Vec<String> = options
        .extensions
        .split(|c: char| c == ',' || c == ';' || c.is_whitespace())
        .map(|s| {
            s.trim_start_matches("*.")
                .trim_start_matches('.')
                .to_lowercase()
        })
        .filter(|s| !s.is_empty())
        .collect();
    let results = Mutex::new(Vec::<SearchResult>::new());
    let error = Mutex::new(None);
    let walker = ignore::WalkBuilder::new(root)
        .hidden(false)
        .require_git(false)
        .git_ignore(!options.include_ignored)
        // 项目搜索遵循 .gitignore，不使用个人 Git 排除规则。
        .git_exclude(false)
        .git_global(false)
        .follow_links(false)
        .filter_entry(|entry| entry.file_name() != ".git")
        .threads(std::thread::available_parallelism().map_or(1, |n| n.get()))
        .build_parallel();
    walker.run(|| {
        // 每个工作线程拥有独立的正则表达式临时空间。
        let pattern = pattern.clone();
        let results = &results;
        let error = &error;
        let extensions = &extensions;
        Box::new(move |entry| {
            if cancelled.load(Ordering::Relaxed) {
                return ignore::WalkState::Quit;
            }
            let entry = match entry {
                Ok(entry) => entry,
                Err(err) => {
                    error.lock().unwrap().get_or_insert_with(|| err.to_string());
                    return ignore::WalkState::Quit;
                }
            };
            if !entry.file_type().is_some_and(|kind| kind.is_file()) {
                return ignore::WalkState::Continue;
            }
            let path = entry.path();
            let title = entry.file_name().to_string_lossy().to_string();
            if !extensions.is_empty()
                && !extensions
                    .iter()
                    .any(|ext| title.to_lowercase().ends_with(&format!(".{ext}")))
            {
                return ignore::WalkState::Continue;
            }
            let title_match = pattern.is_match(&title);
            // 分块读取以便取消操作中断大文件处理，并跳过二进制内容。
            let mut bytes = Vec::new();
            if let Ok(mut file) = std::fs::File::open(path) {
                let mut chunk = [0u8; 64 * 1024];
                loop {
                    if cancelled.load(Ordering::Relaxed) {
                        return ignore::WalkState::Quit;
                    }
                    match file.read(&mut chunk) {
                        Ok(0) | Err(_) => break,
                        Ok(n) => {
                            if chunk[..n].contains(&0) {
                                bytes.clear();
                                break;
                            }
                            bytes.extend_from_slice(&chunk[..n]);
                        }
                    }
                }
            }
            let content = std::str::from_utf8(&bytes).unwrap_or_default();
            if title_match || pattern.is_match(content) {
                let raw_path = path.to_string_lossy();
                let found = pattern.find(content);
                let result = SearchResult {
                    path: raw_path
                        .strip_prefix(r"\\?\")
                        .unwrap_or(&raw_path)
                        .to_string(),
                    title,
                    relative_path: path
                        .strip_prefix(root)
                        .unwrap_or(path)
                        .to_string_lossy()
                        .to_string(),
                    snippet: matching_snippet(content, &pattern),
                    score: if title_match { 20.0 } else { 1.0 },
                    match_start: found.map(|matched| editor_offset(content, matched.start())),
                    match_end: found.map(|matched| editor_offset(content, matched.end())),
                };
                // 仅合并匹配结果时加锁，文件读取和匹配并行执行。
                let mut results = results.lock().unwrap();
                let index = results.partition_point(|existing| {
                    existing.score > result.score
                        || (existing.score == result.score
                            && existing.relative_path < result.relative_path)
                });
                if index < 50 {
                    results.insert(index, result);
                    results.truncate(50);
                }
            }
            ignore::WalkState::Continue
        })
    });
    if cancelled.load(Ordering::Relaxed) {
        return Ok(Vec::new());
    }
    if let Some(error) = error.into_inner().unwrap() {
        return Err(error);
    }
    Ok(results.into_inner().unwrap())
}

#[tauri::command]
pub fn cancel_search(
    request_id: String,
    state: tauri::State<'_, Arc<SearchState>>,
) -> Result<(), String> {
    if let Some(token) = state.0.lock().map_err(|e| e.to_string())?.get(&request_id) {
        token.store(true, Ordering::Relaxed);
    }
    Ok(())
}

#[tauri::command]
pub async fn search_everywhere(
    root: String,
    paths: Option<Vec<String>>,
    query: String,
    request_id: String,
    options: SearchOptions,
    state: tauri::State<'_, Arc<SearchState>>,
) -> Result<Vec<SearchResult>, String> {
    if query.chars().count() > 256 {
        return Err("搜索词不能超过 256 个字符".into());
    }
    if query.trim().is_empty() {
        return Ok(Vec::new());
    }
    let token = Arc::new(AtomicBool::new(false));
    let state = state.inner().clone();
    state
        .0
        .lock()
        .map_err(|e| e.to_string())?
        .insert(request_id.clone(), token.clone());
    let result = tauri::async_runtime::spawn_blocking(move || {
        let mut results = Vec::new();
        for path in paths.unwrap_or_else(|| vec![root]) {
            if token.load(Ordering::Relaxed) {
                return Ok(Vec::new());
            }
            let path = Path::new(&path).canonicalize().map_err(|e| e.to_string())?;
            let mut matches = search(&path, &query, &options, &token)?;
            if path.is_file() {
                for result in &mut matches {
                    result.relative_path = result.path.clone();
                }
            }
            results.extend(matches);
        }
        results.sort_by(|a, b| {
            b.score
                .total_cmp(&a.score)
                .then_with(|| a.path.cmp(&b.path))
        });
        let mut seen = std::collections::HashSet::new();
        results.retain(|result| seen.insert(result.path.clone()));
        results.truncate(50);
        Ok(results)
    })
    .await
    .map_err(|e| e.to_string());
    state
        .0
        .lock()
        .map_err(|e| e.to_string())?
        .remove(&request_id);
    result?
}

#[cfg(test)]
mod tests {
    include!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/tests/unit/core/search/tests.rs"
    ));
}
