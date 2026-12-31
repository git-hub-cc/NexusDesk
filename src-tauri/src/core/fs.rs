use crate::core::db;
use crate::core::text_file::{self, TextEncoding};
use gray_matter::Matter;
use gray_matter::engine::YAML;
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use std::fs;
use std::io::Read;
use std::ops::Range;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

#[derive(Debug, Serialize, Deserialize)]
pub struct FileNode {
    pub id: String,
    pub name: String,
    pub children: Option<Vec<FileNode>>,
    #[serde(rename = "isLeaf")]
    pub is_leaf: bool,
    #[serde(default)]
    pub missing: bool,
}

#[derive(Deserialize, Default, Clone)]
#[serde(rename_all = "camelCase")]
pub struct TransferOptions {
    #[serde(default)]
    pub merge_folders: bool,
    #[serde(default)]
    pub overwrite_all: bool,
    #[serde(default)]
    pub skip_all: bool,
    #[serde(default)]
    pub overwrite_paths: Vec<String>,
    #[serde(default)]
    pub skip_paths: Vec<String>,
}

pub fn read_dir_shallow(path: impl AsRef<Path>) -> std::io::Result<Vec<FileNode>> {
    read_directory_nodes(path.as_ref(), false)
}

pub fn read_dir_shallow_partial(path: &Path) -> std::io::Result<Vec<FileNode>> {
    read_directory_nodes(path, true)
}

fn read_directory_nodes(path: &Path, allow_partial: bool) -> std::io::Result<Vec<FileNode>> {
    let entries = fs::read_dir(path)?.map(|entry| {
        let entry = entry?;
        let name = entry.file_name().to_string_lossy().to_string();
        if name == ".git" || name.starts_with(".nexusdesk-save-") {
            return Ok(None);
        }
        let file_type = entry.file_type()?;
        // 不跟随链接，包括 Windows 目录联接。
        if file_type.is_symlink() {
            return Ok(None);
        }
        let is_dir = file_type.is_dir();
        Ok(Some(FileNode {
            id: entry.path().to_string_lossy().into_owned(),
            name,
            children: is_dir.then(Vec::new),
            is_leaf: !is_dir,
            missing: false,
        }))
    });
    collect_directory_nodes(entries, allow_partial)
}

fn collect_directory_nodes(
    entries: impl Iterator<Item = std::io::Result<Option<FileNode>>>,
    allow_partial: bool,
) -> std::io::Result<Vec<FileNode>> {
    let mut nodes = Vec::new();
    for entry in entries {
        match entry {
            Ok(Some(node)) => nodes.push(node),
            Err(error) if !allow_partial => return Err(error),
            _ => {}
        }
    }

    nodes.sort_by(|a, b| {
        if a.is_leaf == b.is_leaf {
            a.name.cmp(&b.name)
        } else if a.is_leaf {
            std::cmp::Ordering::Greater
        } else {
            std::cmp::Ordering::Less
        }
    });

    Ok(nodes)
}

pub fn read_dir_if_present(path: &Path) -> std::io::Result<Option<Vec<FileNode>>> {
    match read_dir_shallow(path) {
        Err(error)
            if error.kind() == std::io::ErrorKind::NotFound
                && matches!(path.try_exists(), Ok(false)) =>
        {
            Ok(None)
        }
        result => result.map(Some),
    }
}

#[cfg(test)]
mod directory_listing_tests {
    use super::{FileNode, collect_directory_nodes, read_dir_if_present};
    use std::fs;
    use std::io;

    #[test]
    fn partial_listing_keeps_entries_before_and_after_an_error() {
        let entries = || {
            [
                Ok(Some(FileNode {
                    id: "first.txt".into(),
                    name: "first.txt".into(),
                    children: None,
                    is_leaf: true,
                    missing: false,
                })),
                Err(io::ErrorKind::PermissionDenied.into()),
                Ok(Some(FileNode {
                    id: "last.txt".into(),
                    name: "last.txt".into(),
                    children: None,
                    is_leaf: true,
                    missing: false,
                })),
            ]
            .into_iter()
        };
        let nodes = collect_directory_nodes(entries(), true).unwrap();
        assert_eq!(
            nodes
                .iter()
                .map(|node| node.name.as_str())
                .collect::<Vec<_>>(),
            ["first.txt", "last.txt"]
        );
        assert_eq!(
            collect_directory_nodes(entries(), false)
                .unwrap_err()
                .kind(),
            io::ErrorKind::PermissionDenied
        );
    }

    #[test]
    fn root_listing_distinguishes_missing_empty_and_unreadable_paths() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("workspace");
        assert!(read_dir_if_present(&root).unwrap().is_none());
        fs::create_dir(&root).unwrap();
        assert!(read_dir_if_present(&root).unwrap().unwrap().is_empty());
        let file = root.join("file.txt");
        fs::write(&file, "").unwrap();
        assert_eq!(read_dir_if_present(&root).unwrap().unwrap().len(), 1);
        assert!(read_dir_if_present(&file).is_err());
        fs::rename(&root, temp.path().join("moved")).unwrap();
        assert!(read_dir_if_present(&root).unwrap().is_none());
    }
}

pub fn read_markdown_file<P: AsRef<Path>>(path: P) -> Result<String, String> {
    decode_text_file(read_text_bytes(path.as_ref())?, None).map(|(content, _)| content)
}

pub(crate) fn read_text_bytes(path: &Path) -> Result<Vec<u8>, String> {
    const MAX_TEXT_FILE_SIZE: u64 = 100 * 1024 * 1024;
    let metadata = fs::metadata(path).map_err(|e| e.to_string())?;
    if metadata.len() > MAX_TEXT_FILE_SIZE {
        return Err("超过 100 MB 的文件不支持文本编辑".into());
    }
    fs::read(path).map_err(|e| e.to_string())
}

pub(crate) fn decode_text_file(
    bytes: Vec<u8>,
    selected: Option<TextEncoding>,
) -> Result<(String, TextEncoding), String> {
    let (content, encoding) = text_file::decode(bytes, selected)?;
    if content.as_bytes().iter().take(8192).any(|&byte| byte == 0) {
        if selected.is_none() && encoding == TextEncoding::Utf8 {
            return Err(text_file::INVALID_ENCODING.into());
        }
        return Err("二进制文件不支持文本编辑".into());
    }
    Ok((content, encoding))
}

pub fn collect_links(path: &Path, content: &str) -> Result<Vec<(String, String)>, String> {
    if is_tree_document(path) {
        return Ok(tree_file_links(path, content)
            .into_iter()
            .flat_map(|node| node.files.into_iter().map(|file| (file.path, file.anchor)))
            .collect());
    }
    Ok(parse_file_links(path, content)
        .into_iter()
        .map(|(_, file)| (file.path, file.anchor))
        .collect())
}

pub fn is_markdown_document(path: &Path) -> bool {
    path.extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("md"))
}

fn is_tree_document(path: &Path) -> bool {
    path.extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("tree"))
}

pub fn is_link_document(path: &Path) -> bool {
    is_markdown_document(path) || is_tree_document(path)
}

#[derive(serde::Serialize)]
pub struct FileLink {
    path: String,
    anchor: String,
    label: String,
    missing: bool,
    #[serde(skip)]
    path_range: Option<Range<usize>>,
    #[serde(skip)]
    markdown: bool,
}

#[derive(serde::Serialize)]
pub struct TreeFileLinks {
    line: usize,
    title: String,
    files: Vec<FileLink>,
}

#[derive(Clone)]
pub struct LinkDocumentSnapshot {
    pub path: PathBuf,
    pub content: String,
    pub encoding: TextEncoding,
}

pub fn collect_link_document_snapshots(path: &Path) -> Result<Vec<LinkDocumentSnapshot>, String> {
    fn collect(path: &Path, documents: &mut Vec<LinkDocumentSnapshot>) -> Result<(), String> {
        let metadata = match fs::symlink_metadata(path) {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(error) => return Err(error.to_string()),
        };
        if metadata.file_type().is_symlink() {
            return Ok(());
        }
        if metadata.is_file() {
            if is_link_document(path)
                && let Ok((content, encoding)) =
                    read_text_bytes(path).and_then(|bytes| decode_text_file(bytes, None))
            {
                documents.push(LinkDocumentSnapshot {
                    path: path.to_path_buf(),
                    content,
                    encoding,
                });
            }
            return Ok(());
        }
        if !metadata.is_dir()
            || path
                .file_name()
                .is_some_and(|name| matches!(name.to_str(), Some(".git" | ".nexus")))
        {
            return Ok(());
        }
        for entry in fs::read_dir(path).map_err(|error| error.to_string())? {
            collect(&entry.map_err(|error| error.to_string())?.path(), documents)?;
        }
        Ok(())
    }

    let mut documents = Vec::new();
    collect(path, &mut documents)?;
    Ok(documents)
}

pub fn remap_moved_path(path: &Path, moved: &[MovedPath]) -> Option<PathBuf> {
    moved
        .iter()
        .filter_map(|item| {
            let suffix = path_suffix(path, Path::new(&item.source))?;
            if !suffix.as_os_str().is_empty() && !item.subtree {
                return None;
            }
            let target = if suffix.as_os_str().is_empty() {
                PathBuf::from(&item.target)
            } else {
                Path::new(&item.target).join(suffix)
            };
            Some((item.source.len(), target))
        })
        .max_by_key(|(source_length, _)| *source_length)
        .map(|(_, path)| path)
}

pub fn move_replaced_path(path: &Path, moved: &[MovedPath]) -> bool {
    moved.iter().any(|item| {
        path_suffix(path, Path::new(&item.target))
            .is_some_and(|suffix| item.subtree || suffix.as_os_str().is_empty())
    })
}

pub fn rewrite_moved_document_links(
    content: &str,
    source_path: &Path,
    moved: &[MovedPath],
) -> String {
    let new_source_path =
        remap_moved_path(source_path, moved).unwrap_or_else(|| source_path.to_path_buf());
    let mut links = document_links(source_path, content);
    if is_markdown_document(source_path) {
        links.extend(markdown_reference_links(source_path, content));
    }
    links.sort_by_key(|link| link.path_range.as_ref().map(|range| range.start));

    let mut rewrites = Vec::new();
    let mut occupied_until = 0;
    for link in links {
        let Some(range) = link.path_range else {
            continue;
        };
        if range.start < occupied_until || range.end > content.len() {
            continue;
        }
        let raw_path = &content[range.clone()];
        let destination = if link.markdown {
            percent_encoding::percent_decode_str(raw_path).decode_utf8_lossy()
        } else {
            raw_path.trim().into()
        };
        let raw_is_absolute = Path::new(destination.as_ref()).is_absolute();
        if destination.is_empty()
            || (is_external_link(raw_path) && (link.markdown || !raw_is_absolute))
        {
            continue;
        }
        let old_target = Path::new(&link.path);
        let new_target = remap_moved_path(old_target, moved);
        let target_moved = new_target.as_deref().is_some_and(|path| path != old_target);
        let new_target = new_target.as_deref().unwrap_or(old_target);
        if !target_moved
            && index_path_key(&new_source_path.to_string_lossy())
                == index_path_key(&source_path.to_string_lossy())
        {
            continue;
        }
        if raw_is_absolute && !target_moved {
            continue;
        }

        let replacement = if raw_is_absolute {
            display_link_path(new_target, link.markdown)
        } else {
            let parent = new_source_path.parent().unwrap_or(Path::new("."));
            let relative = relative_path(parent, new_target);
            display_link_path(relative.as_deref().unwrap_or(new_target), link.markdown)
        };
        if replacement != raw_path {
            occupied_until = range.end;
            rewrites.push((range, replacement));
        }
    }

    let mut result = content.to_owned();
    for (range, replacement) in rewrites.into_iter().rev() {
        result.replace_range(range, &replacement);
    }
    result
}

fn markdown_reference_links(path: &Path, content: &str) -> Vec<FileLink> {
    use pulldown_cmark::Parser;

    Parser::new(content)
        .reference_definitions()
        .iter()
        .filter_map(|(_, definition)| {
            let (raw_path, _) = markdown_destination(&definition.dest)?;
            if raw_path.is_empty() {
                return None;
            }
            let source = content.get(definition.span.clone())?;
            let mut characters = source.char_indices();
            let separator = loop {
                let (index, character) = characters.next()?;
                if character == '\\' {
                    characters.next();
                } else if character == ']' && source[index + 1..].starts_with(':') {
                    break index + 2;
                }
            };
            let after_label = &source[separator..];
            let mut destination = after_label.trim_start();
            if after_label[..after_label.len() - destination.len()].contains('\n') {
                while let Some(quoted) = destination.strip_prefix('>') {
                    destination = quoted.trim_start();
                }
            }
            let start = source.len() - destination.len();
            let range = markdown_destination_range(source, start, definition.span.start)?;
            Some(FileLink {
                path: resolve_link_path(path, &raw_path, false),
                anchor: String::new(),
                label: String::new(),
                missing: false,
                path_range: Some(range),
                markdown: true,
            })
        })
        .collect()
}

fn document_links(path: &Path, content: &str) -> Vec<FileLink> {
    if !is_tree_document(path) {
        return parse_file_links(path, content)
            .into_iter()
            .map(|(_, link)| link)
            .collect();
    }

    let bom_offset = content.len() - content.trim_start_matches('\u{feff}').len();
    let mut offset = bom_offset;
    let mut links = Vec::new();
    for segment in content[bom_offset..].split_inclusive('\n') {
        let line = segment.trim();
        let indentation = segment.len() - segment.trim_start().len();
        for (_, mut link) in parse_file_links(path, line) {
            if let Some(range) = &mut link.path_range {
                range.start += offset + indentation;
                range.end += offset + indentation;
            }
            links.push(link);
        }
        offset += segment.len();
    }
    links
}

fn path_suffix(path: &Path, prefix: &Path) -> Option<PathBuf> {
    let path = normalized_move_path(path);
    let prefix = normalized_move_path(prefix);
    let path_key = index_path_key(&path);
    let prefix_key = index_path_key(&prefix);
    if path_key == prefix_key {
        return Some(PathBuf::new());
    }
    let prefix_boundary = format!("{}/", prefix_key.trim_end_matches('/'));
    if !path_key.starts_with(&prefix_boundary) {
        return None;
    }
    let suffix_start = prefix.trim_end_matches('/').len() + 1;
    Some(PathBuf::from(&path[suffix_start..]))
}

fn normalized_move_path(path: &Path) -> String {
    let value = path.to_string_lossy().replace('\\', "/");
    if cfg!(windows)
        && value
            .get(..8)
            .is_some_and(|prefix| prefix.eq_ignore_ascii_case("//?/UNC/"))
    {
        format!("//{}", &value[8..])
    } else if cfg!(windows)
        && value
            .get(..4)
            .is_some_and(|prefix| prefix.eq_ignore_ascii_case("//?/"))
    {
        value[4..].to_owned()
    } else {
        value
    }
}

fn relative_path(from: &Path, to: &Path) -> Option<PathBuf> {
    let normalized_from;
    let normalized_to;
    let (from, to) = if cfg!(windows) {
        normalized_from = normalized_move_path(from);
        normalized_to = normalized_move_path(to);
        (Path::new(&normalized_from), Path::new(&normalized_to))
    } else {
        (from, to)
    };
    let from_components = from.components().collect::<Vec<_>>();
    let to_components = to.components().collect::<Vec<_>>();
    let common = from_components
        .iter()
        .zip(&to_components)
        .take_while(|(left, right)| path_components_equal(left, right))
        .count();
    if common == 0 {
        return None;
    }

    let mut relative = PathBuf::new();
    for component in &from_components[common..] {
        if matches!(component, std::path::Component::Normal(_)) {
            relative.push("..");
        }
    }
    for component in &to_components[common..] {
        relative.push(component.as_os_str());
    }
    Some(relative)
}

fn path_components_equal(
    left: &std::path::Component<'_>,
    right: &std::path::Component<'_>,
) -> bool {
    if cfg!(windows) {
        left.as_os_str()
            .to_string_lossy()
            .eq_ignore_ascii_case(&right.as_os_str().to_string_lossy())
    } else {
        left == right
    }
}

fn display_link_path(path: &Path, markdown: bool) -> String {
    let value = normalized_move_path(path);
    if markdown {
        const ENCODE_SET: &percent_encoding::AsciiSet = &percent_encoding::CONTROLS
            .add(b' ')
            .add(b'%')
            .add(b'#')
            .add(b'?')
            .add(b'(')
            .add(b')')
            .add(b'<')
            .add(b'>')
            .add(b'[')
            .add(b']');
        if cfg!(windows) {
            // 保持绝对路径可被预览识别为本地链接。
            if let Some(unc) = value.strip_prefix("//") {
                return format!(
                    "%2F%2F{}",
                    percent_encoding::utf8_percent_encode(unc, ENCODE_SET)
                );
            }
            if Path::new(&value).is_absolute() && value.as_bytes().get(1) == Some(&b':') {
                return format!(
                    "{}%3A{}",
                    &value[..1],
                    percent_encoding::utf8_percent_encode(&value[2..], ENCODE_SET)
                );
            }
        }
        percent_encoding::utf8_percent_encode(&value, ENCODE_SET).to_string()
    } else {
        value
    }
}

fn is_external_link(path: &str) -> bool {
    if cfg!(windows) && !path.starts_with("//") && Path::new(path).is_absolute() {
        return false;
    }
    path.starts_with("//") || {
        static SCHEME: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
        SCHEME
            .get_or_init(|| regex::Regex::new(r"(?i)^[a-z][a-z0-9+.-]*:").unwrap())
            .is_match(path)
    }
}

pub fn is_missing_link_target(path: &str) -> bool {
    fs::metadata(path).is_err_and(|error| {
        matches!(
            error.kind(),
            std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory
        )
    })
}

impl TreeFileLinks {
    pub fn check_targets(&mut self) {
        for file in &mut self.files {
            file.missing = is_missing_link_target(&file.path);
        }
    }
}

pub fn tree_file_links(path: &Path, content: &str) -> Vec<TreeFileLinks> {
    content
        .trim_start_matches('\u{feff}')
        .lines()
        .enumerate()
        .filter_map(|(i, raw)| {
            // 树的缩进表示层级。每行独立解析，保留节点源码行号。
            let raw = raw.trim();
            if !raw.contains('[') {
                return None;
            }
            let mut links = parse_file_links(path, raw);
            links.sort_by_key(|(range, _)| range.start);
            if links.is_empty() {
                return None;
            }
            let mut title = String::new();
            let mut end = 0;
            let mut files = Vec::new();
            for (range, mut file) in links {
                if range.start < end {
                    continue;
                }
                title.push_str(&raw[end..range.start]);
                title.push_str(&file.label);
                end = range.end;
                file.path = file.path.replace('\\', "/");
                files.push(file);
            }
            title.push_str(&raw[end..]);
            let title = title
                .split_once("//")
                .map_or(title.as_str(), |(name, _)| name)
                .trim()
                .into();
            Some(TreeFileLinks {
                line: i + 1,
                title,
                files,
            })
        })
        .collect()
}

fn parse_file_links(path: &Path, content: &str) -> Vec<(std::ops::Range<usize>, FileLink)> {
    use pulldown_cmark::{Event, LinkType, Parser, Tag};

    static LINKS: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
    let re = LINKS.get_or_init(|| {
        regex::Regex::new(r"\[\[([^\]|#]*)(?:#([^\]|]+))?(?:\|([^\]]*))?\]\]").unwrap()
    });
    let mut markdown_links = Vec::new();
    let mut code_ranges = Vec::new();
    for (event, range) in Parser::new(content).into_offset_iter() {
        match event {
            Event::Start(Tag::CodeBlock(_)) | Event::Code(_) => code_ranges.push(range),
            Event::Start(Tag::Link {
                link_type,
                dest_url,
                ..
            }) => {
                markdown_links.push((range, link_type, dest_url));
            }
            _ => {}
        }
    }
    let mut links = Vec::new();
    let mut code_ranges = code_ranges.into_iter().peekable();
    for cap in re.captures_iter(content) {
        let matched = cap.get(0).unwrap().range();
        while code_ranges
            .peek()
            .is_some_and(|code| code.end <= matched.start)
        {
            code_ranges.next();
        }
        if code_ranges
            .peek()
            .is_some_and(|code| code.start < matched.end)
        {
            continue;
        }
        let decode = |value: &str| {
            value
                .replace("&#91;", "[")
                .replace("&#93;", "]")
                .replace("&#124;", "|")
        };
        let raw = decode(cap[1].trim());
        let anchor = decode(cap.get(2).map(|m| m.as_str()).unwrap_or(""));
        if raw.is_empty() && anchor.is_empty() {
            continue;
        }
        let label = decode(cap.get(3).map_or(cap[1].trim(), |value| value.as_str()));
        links.push((
            matched,
            FileLink {
                path: resolve_link_path(path, &raw, true),
                anchor,
                label,
                missing: false,
                path_range: cap.get(1).map(|value| value.range()),
                markdown: false,
            },
        ));
    }
    for (range, link_type, dest_url) in markdown_links {
        let Some((raw, anchor)) = markdown_destination(&dest_url) else {
            continue;
        };
        // Markdown 链接使用完整文件名，不能给 LICENSE 等无扩展名文件补 .md。
        let label = content[range.clone()]
            .strip_prefix('[')
            .and_then(|source| source.split_once("]("))
            .map_or(raw.as_ref(), |(label, _)| label)
            .trim()
            .to_owned();
        let path_range = (link_type == LinkType::Inline)
            .then(|| markdown_path_range(content, &range))
            .flatten();
        links.push((
            range,
            FileLink {
                path: resolve_link_path(path, &raw, false),
                anchor,
                label,
                missing: false,
                path_range,
                markdown: true,
            },
        ));
    }
    links
}

fn markdown_destination(destination: &str) -> Option<(std::borrow::Cow<'_, str>, String)> {
    let destination = destination.trim();
    if is_external_link(destination) {
        return None;
    }
    let (path, anchor) = destination.split_once('#').unwrap_or((destination, ""));
    let path = path.split_once('?').map_or(path, |(path, _)| path);
    if path.is_empty() && anchor.is_empty() {
        return None;
    }
    Some((
        percent_encoding::percent_decode_str(path).decode_utf8_lossy(),
        percent_encoding::percent_decode_str(anchor)
            .decode_utf8_lossy()
            .into_owned(),
    ))
}

fn markdown_path_range(content: &str, link_range: &Range<usize>) -> Option<Range<usize>> {
    let source = content.get(link_range.clone())?;
    let destination_start = source.find("](")? + 2;
    markdown_destination_range(source, destination_start, link_range.start)
}

fn markdown_destination_range(source: &str, start: usize, offset: usize) -> Option<Range<usize>> {
    let destination = source.get(start..)?.trim_start();
    let destination_start = source.len() - destination.len();
    let (path_start, path_end) = if let Some(destination) = destination.strip_prefix('<') {
        let mut characters = destination.char_indices();
        let end = loop {
            let (index, character) = characters.next()?;
            match character {
                '\\' => {
                    characters.next();
                }
                '>' => break index,
                _ => {}
            }
        };
        (destination_start + 1, destination_start + 1 + end)
    } else {
        let mut depth = 0usize;
        let mut escaped = false;
        let mut end = destination.len();
        for (index, character) in destination.char_indices() {
            if escaped {
                escaped = false;
                continue;
            }
            match character {
                '\\' => escaped = true,
                '(' => depth += 1,
                ')' if depth == 0 => {
                    end = index;
                    break;
                }
                ')' => depth -= 1,
                character if character.is_whitespace() && depth == 0 => {
                    end = index;
                    break;
                }
                _ => {}
            }
        }
        (destination_start, destination_start + end)
    };
    let raw_destination = source.get(path_start..path_end)?;
    static SUFFIX: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
    let suffix = SUFFIX.get_or_init(|| {
        regex::Regex::new(r"&(?:#[xX][0-9a-fA-F]+|#[0-9]+|num|quest);|\\[\\#?]|[#?]").unwrap()
    });
    let path_end = suffix
        .find_iter(raw_destination)
        .find_map(|token| {
            let starts_suffix = match token.as_str() {
                "#" | "?" | r"\#" | r"\?" | "&num;" | "&quest;" => true,
                entity if entity.starts_with("&#") => {
                    let digits = &entity[2..entity.len() - 1];
                    let number = if let Some(hex) = digits.strip_prefix(['x', 'X']) {
                        u32::from_str_radix(hex, 16)
                    } else {
                        digits.parse::<u32>()
                    };
                    matches!(number, Ok(35 | 63))
                }
                _ => false,
            };
            starts_suffix.then_some(token.start())
        })
        .unwrap_or(raw_destination.len());
    Some(offset + path_start..offset + path_start + path_end)
}

fn resolve_link_path(path: &Path, raw: &str, infer_markdown: bool) -> String {
    let normalized_path;
    let path = if cfg!(windows) {
        normalized_path = normalized_move_path(path);
        Path::new(&normalized_path)
    } else {
        path
    };
    let mut target = if raw.is_empty() {
        path.to_path_buf()
    } else {
        path.parent().unwrap_or(Path::new(".")).join(raw)
    };
    if infer_markdown && target.extension().is_none() {
        target.set_extension("md");
    }
    // 解析父级路径段时，不要求目标已经存在。
    let mut normalized = PathBuf::new();
    for component in target.components() {
        match component {
            std::path::Component::CurDir => {}
            std::path::Component::ParentDir => {
                if normalized.file_name().is_some_and(|name| name != "..") {
                    normalized.pop();
                } else if !normalized.has_root() {
                    normalized.push("..");
                }
            }
            other => normalized.push(other.as_os_str()),
        }
    }
    normalized.to_string_lossy().into_owned()
}

pub fn create_empty_file<P: AsRef<Path>>(path: P) -> Result<(), String> {
    fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
        .map(|_| ())
        .map_err(|e| e.to_string())
}

pub fn create_directory<P: AsRef<Path>>(path: P) -> Result<(), String> {
    fs::create_dir(path).map_err(|e| e.to_string())
}

#[derive(Default)]
pub struct WatcherState(Mutex<std::collections::HashMap<String, WorkspaceWatcher>>);

struct WorkspaceWatcher {
    _watcher: notify::RecommendedWatcher,
    history_enabled: Arc<Mutex<bool>>,
}

fn should_emit_workspace_path(root: &Path, path: &Path) -> bool {
    if path
        .file_name()
        .is_some_and(|name| name.to_string_lossy().starts_with(".nexusdesk-save-"))
    {
        return false;
    }
    let Ok(relative) = path.strip_prefix(root) else {
        return false;
    };
    if relative.components().any(|part| part.as_os_str() == ".git") {
        return false;
    }
    // 数据库自身的写入不能再次触发索引；其余可浏览文件仍需通知编辑器。
    let key = index_path_key(&relative.to_string_lossy());
    !matches!(
        key.as_str(),
        ".nexus/index.db"
            | ".nexus/index.db-wal"
            | ".nexus/index.db-shm"
            | ".nexus/index.db-journal"
    )
}

#[derive(Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct WorkspaceWatchConfig {
    exclude_directories: Vec<String>,
    include_ignored: bool,
}

impl Default for WorkspaceWatchConfig {
    fn default() -> Self {
        Self {
            exclude_directories: vec!["target".into(), "node_modules".into(), "dist".into()],
            include_ignored: false,
        }
    }
}

pub struct WorkspacePathPolicy {
    root: PathBuf,
    repository: Option<std::sync::Mutex<git2::Repository>>,
    tracked: std::collections::HashSet<String>,
    config: WorkspaceWatchConfig,
}

impl WorkspacePathPolicy {
    pub fn new(root: &Path) -> Self {
        let repository = git2::Repository::discover(root).ok();
        let root = repository
            .as_ref()
            .and_then(|repo| repo.workdir())
            .unwrap_or(root)
            .to_path_buf();
        let config = std::fs::read(root.join(".nexus/watch.json"))
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default();
        let tracked = repository
            .as_ref()
            .and_then(|repo| repo.index().ok())
            .map(|index| {
                let mut paths = std::collections::HashSet::new();
                for entry in index.iter() {
                    let path = root.join(String::from_utf8_lossy(&entry.path).as_ref());
                    for parent in path.ancestors().take_while(|path| path.starts_with(&root)) {
                        paths.insert(index_path_key(&parent.to_string_lossy()));
                    }
                }
                paths
            })
            .unwrap_or_default();
        Self {
            root,
            repository: repository.map(std::sync::Mutex::new),
            tracked,
            config,
        }
    }

    pub fn allows(&self, path: &Path) -> bool {
        let Ok(relative) = path.strip_prefix(&self.root) else {
            return false;
        };
        if relative.as_os_str().is_empty() {
            return true;
        }
        if relative == Path::new(".nexus/watch.json")
            || path.file_name().is_some_and(|name| name == ".gitignore")
        {
            return true;
        }
        let key = index_path_key(&path.to_string_lossy());
        // 已跟踪文件及其父目录不能被忽略规则遮蔽。
        if self.tracked.contains(&key) {
            return true;
        }
        if relative.components().any(|part| {
            self.config
                .exclude_directories
                .iter()
                .any(|name| part.as_os_str() == name.as_str())
        }) {
            return false;
        }
        self.config.include_ignored
            || !self.repository.as_ref().is_some_and(|repo| {
                repo.lock()
                    .ok()
                    .is_some_and(|repo| repo.status_should_ignore(relative).unwrap_or(false))
            })
    }
}

pub fn start_file_watcher(
    path: &str,
    app: tauri::AppHandle,
    state: &WatcherState,
) -> Result<(), String> {
    workspace_watcher(path, app, state, true).map(|_| ())
}

pub fn prepare_workspace_history(
    path: &str,
    app: tauri::AppHandle,
    state: &WatcherState,
) -> Result<(), String> {
    let history_enabled = workspace_watcher(path, app, state, false)?;
    let mut enabled = history_enabled.lock().map_err(|error| error.to_string())?;
    let root = Path::new(path);
    capture_workspace_history(db::global_db(), root, [root], false)?;
    *enabled = true;
    Ok(())
}

fn workspace_watcher(
    path: &str,
    app: tauri::AppHandle,
    state: &WatcherState,
    restart: bool,
) -> Result<Arc<Mutex<bool>>, String> {
    use notify::Watcher;
    use tauri::Emitter;
    let mut watchers = state.0.lock().map_err(|error| error.to_string())?;
    let previous = watchers.get(path);
    if !restart && let Some(watcher) = previous {
        return Ok(watcher.history_enabled.clone());
    }
    let root = std::path::PathBuf::from(path);
    let watched_root = root.clone();
    let history_enabled = previous
        .map(|watcher| watcher.history_enabled.clone())
        .unwrap_or_default();
    let capture_enabled = history_enabled.clone();
    let (sender, receiver) = std::sync::mpsc::channel();
    let mut watcher = notify::recommended_watcher(move |event| {
        let _ = sender.send(event);
    })
    .map_err(|e| e.to_string())?;
    watcher
        .watch(&root, notify::RecursiveMode::Recursive)
        .map_err(|e| e.to_string())?;
    watchers.insert(
        path.to_string(),
        WorkspaceWatcher {
            _watcher: watcher,
            history_enabled: history_enabled.clone(),
        },
    );
    std::thread::spawn(move || {
        while let Ok(first) = receiver.recv() {
            let mut events = vec![first];
            let deadline = std::time::Instant::now() + std::time::Duration::from_millis(150);
            while let Ok(event) =
                receiver.recv_timeout(deadline.saturating_duration_since(std::time::Instant::now()))
            {
                events.push(event);
                if std::time::Instant::now() >= deadline {
                    break;
                }
            }
            // 监听异常或系统丢失事件时，通知前端重新读取目录和索引。
            let needs_rescan = events.iter().any(|event| match event {
                Ok(event) => event.need_rescan(),
                Err(error) => {
                    eprintln!("Workspace watcher error: {error}");
                    true
                }
            });
            let paths: std::collections::HashSet<_> = events
                .into_iter()
                .filter_map(Result::ok)
                .filter(|e| !matches!(e.kind, notify::EventKind::Access(_)))
                .flat_map(|e| e.paths)
                // 物理文件树展示忽略目录，索引过滤交由索引同步处理。
                .filter(|p| should_emit_workspace_path(&watched_root, p))
                .collect();
            if needs_rescan || !paths.is_empty() {
                let overflow = needs_rescan || paths.len() > 2048;
                let captured = capture_enabled
                    .lock()
                    .map_err(|error| error.to_string())
                    .and_then(|enabled| {
                        if !*enabled {
                            return Ok(Vec::new());
                        }
                        let scopes: Vec<_> = if overflow {
                            vec![watched_root.as_path()]
                        } else {
                            paths.iter().map(PathBuf::as_path).collect()
                        };
                        capture_workspace_history(db::global_db(), &watched_root, scopes, true)
                    });
                match captured {
                    Ok(changed) if !changed.is_empty() => {
                        let _ = app.emit("local-history-changed", changed);
                    }
                    Err(error) => log::warn!("Cannot record workspace history: {error}"),
                    Ok(_) => (),
                }
                let paths: Vec<_> = if overflow {
                    Vec::new()
                } else {
                    paths.into_iter().collect()
                };
                let _ = app.emit(
                    "workspace-changed",
                    serde_json::json!({"root": watched_root, "paths": paths, "overflow": overflow}),
                );
            }
        }
    });
    Ok(history_enabled)
}

const MAX_HISTORY_FILE_SIZE: u64 = 2 * 1024 * 1024;

fn capture_workspace_history<'a>(
    database: &db::Database,
    root: &Path,
    scopes: impl IntoIterator<Item = &'a Path>,
    external: bool,
) -> Result<Vec<String>, String> {
    let canonical_root = root.canonicalize().map_err(|error| error.to_string())?;
    let policy = WorkspacePathPolicy::new(root);
    {
        let guard = db::lock_db(database)?;
        super::local_history::prune(guard.as_ref().expect("SQLite connection initialized"))
            .map_err(|error| error.to_string())?;
    }
    let mut pending: Vec<_> = scopes.into_iter().map(Path::to_path_buf).collect();
    let mut visited = std::collections::HashSet::new();
    let mut changed = Vec::new();
    while let Some(path) = pending.pop() {
        if !visited.insert(index_path_key(&path.to_string_lossy()))
            || !should_emit_workspace_path(root, &path)
            || !policy.allows(&path)
        {
            continue;
        }
        let Ok(metadata) = fs::symlink_metadata(&path) else {
            continue;
        };
        if metadata.is_symlink() {
            continue;
        }
        let Ok(canonical) = path.canonicalize() else {
            continue;
        };
        if !canonical.starts_with(&canonical_root) {
            continue;
        }
        if metadata.is_dir() {
            if let Ok(entries) = fs::read_dir(&path) {
                pending.extend(entries.flatten().map(|entry| entry.path()));
            }
        } else if metadata.is_file()
            && metadata.len() <= MAX_HISTORY_FILE_SIZE
            && let Some(path) = path.to_str()
            && capture_file_history(database, path, &canonical, external)?
        {
            changed.push(path.to_owned());
        }
    }
    Ok(changed)
}

fn capture_file_history(
    database: &db::Database,
    path: &str,
    canonical: &Path,
    external: bool,
) -> Result<bool, String> {
    use super::path_operations::Scan;
    let source = Path::new(path);
    for _ in 0..3 {
        let scan = Scan::begin([canonical]);
        let Some(content) = read_history_text(source) else {
            return Ok(false);
        };
        let guard = db::lock_db(database)?;
        if let Some(result) = scan.apply(|| {
            let transaction = guard
                .as_ref()
                .expect("SQLite connection initialized")
                .unchecked_transaction()
                .map_err(|error| error.to_string())?;
            let changed = super::local_history::observe(&transaction, path, &content, external)?;
            transaction.commit().map_err(|error| error.to_string())?;
            Ok(changed)
        }) {
            return result;
        }
    }
    Ok(false)
}

fn read_history_text(path: &Path) -> Option<String> {
    let before = fs::symlink_metadata(path).ok()?;
    if !before.is_file() || before.len() > MAX_HISTORY_FILE_SIZE {
        return None;
    }
    let mut bytes = Vec::new();
    fs::File::open(path)
        .ok()?
        .take(MAX_HISTORY_FILE_SIZE + 1)
        .read_to_end(&mut bytes)
        .ok()?;
    if bytes.len() as u64 > MAX_HISTORY_FILE_SIZE
        || !text_file::unchanged(&Some(before), &fs::symlink_metadata(path).ok())
    {
        return None;
    }
    decode_text_file(bytes, None)
        .ok()
        .map(|(content, _)| content)
}

fn index_revisions() -> &'static std::sync::Mutex<std::collections::HashMap<String, u64>> {
    static REVISIONS: std::sync::OnceLock<
        std::sync::Mutex<std::collections::HashMap<String, u64>>,
    > = std::sync::OnceLock::new();
    REVISIONS.get_or_init(Default::default)
}

pub fn index_path_key(path: &str) -> String {
    let value = path.replace('\\', "/");
    let value = if cfg!(windows) {
        if value
            .get(..8)
            .is_some_and(|prefix| prefix.eq_ignore_ascii_case("//?/UNC/"))
        {
            format!("//{}", &value[8..])
        } else {
            value.strip_prefix("//?/").unwrap_or(&value).to_owned()
        }
    } else {
        value
    };
    let value = value.trim_end_matches('/').to_owned();
    if cfg!(windows) {
        value.to_ascii_lowercase()
    } else {
        value
    }
}

pub fn index_revision(path: &str) -> u64 {
    *index_revisions()
        .lock()
        .unwrap()
        .get(&index_path_key(path))
        .unwrap_or(&0)
}

pub fn invalidate_index_snapshot(path: &str) {
    let mut revisions = index_revisions().lock().unwrap();
    *revisions.entry(index_path_key(path)).or_default() += 1;
}

pub struct IndexedFile {
    revision: u64,
    path: String,
    logical_type: Option<String>,
    modified: i64,
    links: Vec<(String, String)>,
}

// 获取数据库互斥锁前，必须完成文件系统读取和解析。
pub fn collect_workspace_metadata(path: &Path) -> Result<Vec<IndexedFile>, String> {
    let mut files = Vec::new();
    collect_directory_metadata(path, &mut files)?;
    Ok(files)
}

fn collect_directory_metadata(path: &Path, files: &mut Vec<IndexedFile>) -> Result<(), String> {
    collect_directory_metadata_in(path, path, files)
}

pub fn collect_workspace_metadata_in(root: &Path, path: &Path) -> Result<Vec<IndexedFile>, String> {
    let mut files = Vec::new();
    collect_directory_metadata_in(root, path, &mut files)?;
    Ok(files)
}

fn collect_directory_metadata_in(
    root: &Path,
    path: &Path,
    files: &mut Vec<IndexedFile>,
) -> Result<(), String> {
    let policy = WorkspacePathPolicy::new(root);
    if !policy.allows(path) {
        return Ok(());
    }
    let walker = ignore::WalkBuilder::new(path)
        .standard_filters(false)
        .follow_links(false)
        .filter_entry(move |entry| {
            !matches!(entry.file_name().to_str(), Some(".git" | ".nexus"))
                && policy.allows(entry.path())
        })
        .build();
    for entry in walker.flatten() {
        if !entry.file_type().is_some_and(|kind| kind.is_file()) {
            continue;
        }
        let path = entry.path();
        if is_link_document(path) {
            let revision = index_revision(&path.to_string_lossy());
            if let Ok(content) = read_markdown_file(path) {
                let metadata = fs::metadata(path).map_err(|e| e.to_string())?;
                let modified = metadata
                    .modified()
                    .unwrap_or(std::time::SystemTime::UNIX_EPOCH)
                    .duration_since(std::time::SystemTime::UNIX_EPOCH)
                    .unwrap_or_default()
                    .as_secs() as i64;
                files.push(IndexedFile {
                    revision,
                    path: path.to_string_lossy().into_owned(),
                    logical_type: is_markdown_document(path)
                        .then(|| markdown_type(&content))
                        .flatten(),
                    modified,
                    links: collect_links(path, &content)?,
                });
            }
        }
    }
    Ok(())
}

pub fn markdown_type(content: &str) -> Option<String> {
    Matter::<YAML>::new()
        .parse::<gray_matter::Pod>(content)
        .ok()?
        .data
        .and_then(|parsed| {
            parsed
                .as_hashmap()
                .ok()
                .and_then(|fields| fields.get("type").and_then(|value| value.as_string().ok()))
        })
}

// 此阶段仅操作数据库，调用者可在一次短事务中应用快照。
pub fn apply_workspace_metadata(files: &[IndexedFile], conn: &Connection) -> Result<(), String> {
    for file in files {
        // 保存完成后，旧的后台扫描结果不能覆盖新的分类和链接。
        if index_revision(&file.path) != file.revision {
            continue;
        }
        // 元数据与链接都未变化时不写库，避免重复通知逻辑树。
        let unchanged = conn.query_row(
            "SELECT logical_type, last_modified FROM file_meta WHERE path=?1",
            [&file.path],
            |row| Ok((row.get::<_, Option<String>>(0)?, row.get::<_, i64>(1)?)),
        ).ok().is_some_and(|(kind, modified)| {
            if kind != file.logical_type || modified != file.modified { return false; }
            let Ok(mut statement) = conn.prepare("SELECT target_path, anchor FROM links WHERE source_path=?1 ORDER BY target_path, anchor") else { return false; };
            let Ok(rows) = statement.query_map([&file.path], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))) else { return false; };
            let Ok(existing) = rows.collect::<Result<Vec<_>, _>>() else { return false; };
            let mut links = file.links.clone();
            links.sort();
            existing == links
        });
        if unchanged {
            continue;
        }
        db::replace_links(conn, &file.path, &file.links)
            .map_err(|e| e.to_string())
            .or_else(|e| {
                if e.contains("no such table") {
                    Ok(())
                } else {
                    Err(e)
                }
            })?;
        db::upsert_file_meta(
            conn,
            &file.path,
            file.logical_type.as_deref(),
            None,
            file.modified,
        )
        .map_err(|e| e.to_string())?;
    }
    Ok(())
}

// 返回新的目标位置，绝不覆盖已有项目条目。
pub fn transfer_entry(
    source: &Path,
    target_dir: &Path,
    copy: bool,
    opts: &TransferOptions,
) -> Result<String, String> {
    transfer_entry_named(source, target_dir, copy, None, opts)
}

pub fn transfer_entry_named(
    source: &Path,
    target_dir: &Path,
    copy: bool,
    new_name: Option<&str>,
    opts: &TransferOptions,
) -> Result<String, String> {
    let (source, target) = transfer_paths(source, target_dir, copy, new_name, opts)?;
    if source != target || copy {
        transfer_recursive(&source, &target, copy, opts, &mut Vec::new())?;
    }
    Ok(transfer_path(&target))
}

pub fn restore_backup(backup: &Path, target: &Path) -> Result<(), String> {
    let metadata = fs::symlink_metadata(backup).map_err(|error| error.to_string())?;
    match fs::symlink_metadata(target) {
        Ok(_) => return Err(format!("恢复位置已存在: {}", target.display())),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(error.to_string()),
    }
    match rename_backup(backup, target) {
        Ok(()) => return Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::CrossesDevices => {}
        Err(error) => return Err(error.to_string()),
    }

    if metadata.file_type().is_symlink() {
        return Err("无法跨卷恢复符号链接".into());
    }
    let parent = target.parent().ok_or("Invalid restore path")?;
    let staging = tempfile::Builder::new()
        .prefix(".nexusdesk-save-restore-")
        .tempdir_in(parent)
        .map_err(|error| error.to_string())?;
    transfer_entry(backup, staging.path(), true, &TransferOptions::default())?;
    let staged = staging
        .path()
        .join(backup.file_name().ok_or("Invalid backup path")?);
    rename_backup(&staged, target).map_err(|error| error.to_string())?;

    let cleanup = if metadata.is_dir() {
        fs::remove_dir_all(backup)
    } else {
        fs::remove_file(backup)
    };
    if let Err(error) = cleanup {
        log::warn!("无法清理已恢复的备份 {}: {error}", backup.display());
    }
    Ok(())
}

#[cfg(windows)]
fn rename_backup(source: &Path, target: &Path) -> std::io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::MoveFileExW;

    let source: Vec<_> = source.as_os_str().encode_wide().chain([0]).collect();
    let target: Vec<_> = target.as_os_str().encode_wide().chain([0]).collect();
    if unsafe { MoveFileExW(source.as_ptr(), target.as_ptr(), 0) } == 0 {
        Err(std::io::Error::last_os_error())
    } else {
        Ok(())
    }
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
fn rename_backup(source: &Path, target: &Path) -> std::io::Result<()> {
    use std::os::unix::ffi::OsStrExt;

    let source = std::ffi::CString::new(source.as_os_str().as_bytes())?;
    let target = std::ffi::CString::new(target.as_os_str().as_bytes())?;
    #[cfg(target_os = "linux")]
    let result = unsafe {
        libc::renameat2(
            libc::AT_FDCWD,
            source.as_ptr(),
            libc::AT_FDCWD,
            target.as_ptr(),
            libc::RENAME_NOREPLACE,
        )
    };
    #[cfg(target_os = "macos")]
    let result = unsafe { libc::renamex_np(source.as_ptr(), target.as_ptr(), libc::RENAME_EXCL) };
    if result == 0 {
        Ok(())
    } else {
        Err(std::io::Error::last_os_error())
    }
}

#[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
fn rename_backup(source: &Path, target: &Path) -> std::io::Result<()> {
    fs::rename(source, target)
}

pub struct MovePlan {
    pub source: std::path::PathBuf,
    pub target: std::path::PathBuf,
}

#[derive(Clone, Debug, Serialize)]
pub struct MovedPath {
    pub source: String,
    pub target: String,
    pub subtree: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MoveOutcome {
    pub target: String,
    pub moved: Vec<MovedPath>,
    pub error: Option<String>,
    pub index_pending: bool,
    pub link_warnings: Vec<String>,
    pub index_warning: Option<String>,
}

pub(super) fn transfer_path(path: &Path) -> String {
    let path = path.to_string_lossy();
    if let Some(unc) = path.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{unc}")
    } else {
        path.trim_start_matches(r"\\?\").to_owned()
    }
}

impl MovePlan {
    pub fn new(
        source: &Path,
        target_dir: &Path,
        name: Option<&str>,
        opts: &TransferOptions,
    ) -> Result<Self, String> {
        let (source, target) = transfer_paths(source, target_dir, false, name, opts)?;
        Ok(Self { source, target })
    }

    pub fn execute(&self, opts: &TransferOptions) -> MoveOutcome {
        let mut moved = Vec::new();
        let error = if self.source == self.target {
            None
        } else {
            transfer_recursive(&self.source, &self.target, false, opts, &mut moved).err()
        };
        MoveOutcome {
            target: transfer_path(&self.target),
            moved,
            error,
            index_pending: false,
            link_warnings: Vec::new(),
            index_warning: None,
        }
    }
}

fn transfer_paths(
    source: &Path,
    target_dir: &Path,
    copy: bool,
    new_name: Option<&str>,
    opts: &TransferOptions,
) -> Result<(std::path::PathBuf, std::path::PathBuf), String> {
    let source = source.canonicalize().map_err(|e| e.to_string())?;
    let target_dir = target_dir.canonicalize().map_err(|e| e.to_string())?;
    if !target_dir.is_dir() {
        return Err("Invalid directory or source path".into());
    }
    if source.is_dir() && target_dir.starts_with(&source) {
        return Err("Cannot transfer a directory into itself".into());
    }
    if !copy && new_name.is_none() && source.parent() == Some(target_dir.as_path()) {
        return Ok((source.clone(), source));
    }
    if let Some(name) = new_name
        && (name.is_empty()
            || name.trim() != name
            || name.ends_with('.')
            || name.contains(['/', '\\', '<', '>', ':', '"', '|', '?', '*'])
            || name.chars().any(|c| c.is_control()))
    {
        return Err("Invalid entry name".into());
    }
    let name = new_name
        .map(std::ffi::OsStr::new)
        .or_else(|| source.file_name())
        .ok_or("Invalid directory or source path")?;
    let mut target = target_dir.join(name);
    if target.exists()
        && copy
        && new_name.is_none()
        && !opts.merge_folders
        && !opts.overwrite_all
        && opts.overwrite_paths.is_empty()
    {
        let mut index = 1;
        while target.exists() {
            let stem = if source.is_dir() {
                name.to_string_lossy()
            } else {
                source.file_stem().unwrap_or(name).to_string_lossy()
            };
            let extension = if source.is_file() {
                source
                    .extension()
                    .map(|ext| format!(".{}", ext.to_string_lossy()))
                    .unwrap_or_default()
            } else {
                String::new()
            };
            target = target_dir.join(format!("{} (copy {}){}", stem, index, extension));
            index += 1;
        }
    }

    Ok((source, target))
}

fn transfer_recursive(
    source: &Path,
    target: &Path,
    copy: bool,
    opts: &TransferOptions,
    moved: &mut Vec<MovedPath>,
) -> Result<(), String> {
    let metadata = fs::symlink_metadata(source).map_err(|e| e.to_string())?;
    if metadata.file_type().is_symlink() {
        return Err("Symbolic links cannot be transferred".into());
    }

    if metadata.is_dir() {
        let merged = target.exists();
        if merged {
            if target.is_file() {
                return Err(format!("CONFLICT:FILE:{}", target.to_string_lossy()));
            }
            if !opts.merge_folders {
                return Err(format!("CONFLICT:DIR:{}", target.to_string_lossy()));
            }
        } else {
            fs::create_dir_all(target).map_err(|e| e.to_string())?;
        }

        let first_child = moved.len();
        for entry in fs::read_dir(source).map_err(|e| e.to_string())? {
            let entry = entry.map_err(|e| e.to_string())?;
            transfer_recursive(
                &entry.path(),
                &target.join(entry.file_name()),
                copy,
                opts,
                moved,
            )?;
        }
        if !copy && fs::remove_dir(source).is_ok() {
            if !merged {
                moved.truncate(first_child);
            }
            moved.push(MovedPath {
                source: transfer_path(source),
                target: transfer_path(target),
                subtree: !merged,
            });
        }
    } else {
        let overwrite = target.exists();
        if overwrite {
            let target_str = target.to_string_lossy().to_string();
            if opts.skip_all || opts.skip_paths.contains(&target_str) {
                return Ok(());
            }
            if !opts.overwrite_all && !opts.overwrite_paths.contains(&target_str) {
                return Err(format!("CONFLICT:FILE:{}", target_str));
            }
        }
        if copy {
            fs::OpenOptions::new()
                .write(true)
                .create(true)
                .truncate(true)
                .open(target)
                .and_then(|mut output| {
                    let mut input = fs::File::open(source)?;
                    std::io::copy(&mut input, &mut output)
                })
                .map_err(|e| e.to_string())?;
        } else {
            move_file(source, target, overwrite)?;
            moved.push(MovedPath {
                source: transfer_path(source),
                target: transfer_path(target),
                subtree: false,
            });
        }
    }
    Ok(())
}

fn move_file(source: &Path, target: &Path, overwrite: bool) -> Result<(), String> {
    match fs::rename(source, target) {
        Ok(()) => return Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::CrossesDevices => {}
        Err(error) => return Err(error.to_string()),
    }
    copy_then_remove(source, target, overwrite)
}

fn copy_then_remove(source: &Path, target: &Path, overwrite: bool) -> Result<(), String> {
    let parent = target.parent().ok_or("Invalid destination")?;
    let mut temp = tempfile::Builder::new()
        .prefix(".nexusdesk-save-move-")
        .tempfile_in(parent)
        .map_err(|error| error.to_string())?;
    let mut input = fs::File::open(source).map_err(|error| error.to_string())?;
    std::io::copy(&mut input, temp.as_file_mut()).map_err(|error| error.to_string())?;
    let metadata = input.metadata().map_err(|error| error.to_string())?;
    temp.as_file()
        .set_times(
            fs::FileTimes::new()
                .set_modified(metadata.modified().map_err(|error| error.to_string())?),
        )
        .map_err(|error| error.to_string())?;
    temp.as_file()
        .set_permissions(metadata.permissions())
        .map_err(|error| error.to_string())?;
    temp.as_file()
        .sync_all()
        .map_err(|error| error.to_string())?;
    drop(input);
    if overwrite {
        temp.persist(target)
    } else {
        temp.persist_noclobber(target)
    }
    .map_err(|error| error.to_string())?;
    fs::remove_file(source).map_err(|error| error.to_string())
}
