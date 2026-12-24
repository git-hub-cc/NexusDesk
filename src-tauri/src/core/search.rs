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
    path_match_range: Option<[usize; 2]>,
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
    project_root: Option<&Path>,
    query: &str,
    options: &SearchOptions,
    cancelled: &AtomicBool,
) -> Result<Vec<SearchResult>, String> {
    let pattern = matcher(query, options)?;
    let path_query = if options.regex {
        query.strip_prefix('^').unwrap_or(query)
    } else {
        query
    };
    let absolute_path_query = Path::new(path_query).is_absolute();
    let native_path_query =
        cfg!(windows) && absolute_path_query && !options.regex && query.contains('\\');
    let path_pattern = if native_path_query {
        Some(matcher(&query.replace('\\', "/"), options)?)
    } else if query.contains('/') && !query.trim_matches('/').is_empty() {
        Some(pattern.clone())
    } else {
        None
    };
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
        let path_pattern = path_pattern.clone();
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
            let relative_path = project_root
                .and_then(|project_root| path.strip_prefix(project_root).ok())
                .or_else(|| path.strip_prefix(root).ok())
                .filter(|relative| !relative.as_os_str().is_empty())
                .unwrap_or_else(|| Path::new(entry.file_name()));
            let path_match = path_pattern.as_ref().and_then(|pattern| {
                let display_path = if absolute_path_query {
                    super::fs::transfer_path(path)
                } else {
                    relative_path.to_string_lossy().into_owned()
                }
                .replace(std::path::MAIN_SEPARATOR, "/");
                let matched = pattern
                    .find_iter(&display_path)
                    .find(|matched| !matched.is_empty())?;
                let start = display_path[..matched.start()].encode_utf16().count();
                let end = start + matched.as_str().encode_utf16().count();
                Some((display_path, [start, end]))
            });
            let title_match = pattern.is_match(&title);
            // 分块读取以便取消操作中断大文件处理，并跳过二进制内容。
            let mut bytes = Vec::new();
            if path_match.is_none()
                && let Ok(mut file) = std::fs::File::open(path)
            {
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
            let found = if path_match.is_some() {
                None
            } else {
                pattern.find(content)
            };
            if path_match.is_some() || title_match || found.is_some() {
                let path_match_range = path_match.as_ref().map(|(_, range)| *range);
                let result = SearchResult {
                    path: super::fs::transfer_path(path),
                    title,
                    relative_path: path_match.map_or_else(
                        || relative_path.to_string_lossy().into_owned(),
                        |(display_path, _)| display_path,
                    ),
                    path_match_range,
                    snippet: if found.is_some() {
                        matching_snippet(content, &pattern)
                    } else {
                        String::new()
                    },
                    score: if path_match_range.is_some() {
                        30.0
                    } else if title_match {
                        20.0
                    } else {
                        1.0
                    },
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
    if query.is_empty() || (!options.regex && query.trim().is_empty()) {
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
        let project_root = Path::new(&root).canonicalize().ok();
        let mut results = Vec::new();
        for path in paths.unwrap_or_else(|| vec![root]) {
            if token.load(Ordering::Relaxed) {
                return Ok(Vec::new());
            }
            let path = Path::new(&path).canonicalize().map_err(|e| e.to_string())?;
            results.extend(search(
                &path,
                project_root.as_deref(),
                &query,
                &options,
                &token,
            )?);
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
