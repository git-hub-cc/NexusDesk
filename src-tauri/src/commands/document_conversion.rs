use calamine::Reader;
use roxmltree::{Document, Node};
use serde::Serialize;
use std::{
    collections::BTreeMap,
    io::{Cursor, Read},
    path::{Path, PathBuf},
};

const MAX_BYTES: u64 = 256 * 1024 * 1024;
static TASKS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(2);

#[derive(Serialize)]
pub struct ConvertedDocument {
    path: String,
    content: String,
}

fn error(error: impl std::fmt::Display) -> String {
    error.to_string()
}
fn escape(value: &str) -> String {
    value
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('|', "&#124;")
        .replace('\\', "&#92;")
        .replace('\n', "<br>")
        .replace('\r', "")
}
fn label(value: &str) -> String {
    value
        .replace('\\', "\\\\")
        .replace('[', "\\[")
        .replace(']', "\\]")
        .replace(['\r', '\n'], " ")
}
fn attr<'a>(node: Node<'a, 'a>, name: &str) -> &'a str {
    node.attributes()
        .find(|a| a.name() == name && a.namespace().is_some())
        .or_else(|| node.attributes().find(|a| a.name() == name))
        .map(|a| a.value())
        .unwrap_or("")
}

fn table(rows: &[Vec<String>]) -> String {
    let width = rows.iter().map(Vec::len).max().unwrap_or(0);
    if width == 0 || rows.iter().flatten().all(|value| value.trim().is_empty()) {
        return String::new();
    }
    let mut lines = Vec::new();
    for (index, row) in rows.iter().enumerate() {
        lines.push(format!(
            "| {} |",
            (0..width)
                .map(|column| escape(row.get(column).map(String::as_str).unwrap_or("")))
                .collect::<Vec<_>>()
                .join(" | ")
        ));
        if index == 0 {
            lines.push(format!("| {} |", vec!["---"; width].join(" | ")));
        }
    }
    lines.join("\n")
}

struct OfficeArchive {
    archive: zip::ZipArchive<Cursor<Vec<u8>>>,
    expanded: u64,
    assets: BTreeMap<String, (String, Vec<u8>)>,
}
impl OfficeArchive {
    fn new(bytes: Vec<u8>) -> Result<Self, String> {
        Ok(Self {
            archive: zip::ZipArchive::new(Cursor::new(bytes)).map_err(error)?,
            expanded: 0,
            assets: BTreeMap::new(),
        })
    }
    fn read(&mut self, name: &str) -> Result<Vec<u8>, String> {
        let entry = self
            .archive
            .by_name(name)
            .map_err(|_| format!("文档内容缺失：{name}"))?;
        if entry.size() > MAX_BYTES || self.expanded.saturating_add(entry.size()) > MAX_BYTES {
            return Err("文档解压内容超过 256 MB".into());
        }
        let mut bytes = Vec::new();
        entry
            .take(MAX_BYTES + 1)
            .read_to_end(&mut bytes)
            .map_err(error)?;
        self.expanded += bytes.len() as u64;
        if self.expanded > MAX_BYTES {
            return Err("文档解压内容超过 256 MB".into());
        }
        Ok(bytes)
    }
    fn xml(&mut self, name: &str) -> Result<String, String> {
        String::from_utf8(self.read(name)?).map_err(error)
    }
    fn relationships(&mut self, path: &str) -> Result<BTreeMap<String, Relationship>, String> {
        let parent = Path::new(path).parent().unwrap_or(Path::new(""));
        let rel_path = parent
            .join("_rels")
            .join(format!(
                "{}.rels",
                Path::new(path).file_name().unwrap().to_string_lossy()
            ))
            .to_string_lossy()
            .replace('\\', "/");
        if self.archive.by_name(&rel_path).is_err() {
            return Ok(BTreeMap::new());
        }
        let xml = self.xml(&rel_path)?;
        let doc = Document::parse(&xml).map_err(error)?;
        doc.descendants()
            .filter(|n| n.has_tag_name("Relationship"))
            .map(|node| {
                let external = attr(node, "TargetMode") == "External";
                let target = attr(node, "Target");
                let path = if external {
                    target.into()
                } else {
                    let url = reqwest::Url::parse(&format!("https://office.local/{path}"))
                        .map_err(error)?
                        .join(target)
                        .map_err(error)?;
                    if url.host_str() != Some("office.local") {
                        return Err("无效的文档附件引用".into());
                    }
                    percent_encoding::percent_decode_str(url.path().trim_start_matches('/'))
                        .decode_utf8()
                        .map_err(error)?
                        .into_owned()
                };
                Ok((
                    attr(node, "Id").into(),
                    Relationship {
                        path,
                        external,
                        kind: attr(node, "Type").rsplit('/').next().unwrap_or("").into(),
                    },
                ))
            })
            .collect()
    }
    fn asset(&mut self, relationship: &Relationship) -> Result<String, String> {
        if relationship.external {
            return Ok(relationship.path.replace('(', "%28").replace(')', "%29"));
        }
        if !self.assets.contains_key(&relationship.path) {
            let bytes = self.read(&relationship.path)?;
            let name = Path::new(&relationship.path)
                .file_name()
                .ok_or("附件名称无效")?
                .to_string_lossy()
                .into_owned();
            let (name, bytes) = if ["oleObject", "package"].contains(&relationship.kind.as_str()) {
                unpack_attachment(bytes, &name)?
            } else {
                (name, bytes)
            };
            self.assets.insert(relationship.path.clone(), (name, bytes));
        }
        // 在所有解析完成后统一写入附件，避免解析失败留下半成品。
        Ok(format!(
            "nexus-asset:{}",
            blake3::hash(relationship.path.as_bytes()).to_hex()
        ))
    }
}
struct Relationship {
    path: String,
    external: bool,
    kind: String,
}

fn legacy_ppt_assets(bytes: &[u8]) -> Result<BTreeMap<String, (String, Vec<u8>)>, String> {
    if !bytes.starts_with(&[0xd0, 0xcf]) {
        return Ok(BTreeMap::new());
    }
    let mut compound = cfb::CompoundFile::open(Cursor::new(bytes)).map_err(error)?;
    let mut stream = match compound.open_stream("/PowerPoint Document") {
        Ok(stream) => stream,
        Err(_) => return Ok(BTreeMap::new()),
    };
    let mut data = Vec::new();
    stream.read_to_end(&mut data).map_err(error)?;
    let mut assets = BTreeMap::new();
    scan_ppt_records(&data, 0, &mut assets)?;
    Ok(assets)
}

fn scan_ppt_records(
    bytes: &[u8],
    depth: usize,
    assets: &mut BTreeMap<String, (String, Vec<u8>)>,
) -> Result<(), String> {
    if depth > 64 {
        return Err("PPT 对象嵌套过深".into());
    }
    let mut offset = 0;
    while offset + 8 <= bytes.len() {
        let version = u16::from_le_bytes(bytes[offset..offset + 2].try_into().map_err(error)?);
        let kind = u16::from_le_bytes(bytes[offset + 2..offset + 4].try_into().map_err(error)?);
        let mut start = offset + 4;
        let length = read_u32(bytes, &mut start)? as usize;
        let end = start
            .checked_add(length)
            .filter(|end| *end <= bytes.len())
            .ok_or("PPT 对象记录不完整")?;
        if kind == 4113 {
            let payload = if version >> 4 == 1 {
                let expected = read_u32(bytes, &mut start)? as u64;
                if expected > MAX_BYTES {
                    return Err("PPT 附件超过 256 MB".into());
                }
                let mut output = Vec::new();
                flate2::read::ZlibDecoder::new(bytes.get(start..end).ok_or("PPT 对象记录不完整")?)
                    .take(MAX_BYTES + 1)
                    .read_to_end(&mut output)
                    .map_err(error)?;
                if output.len() as u64 != expected {
                    return Err("PPT 附件解压后长度不匹配".into());
                }
                output
            } else {
                bytes[start..end].to_vec()
            };
            let key = blake3::hash(&payload).to_hex().to_string();
            if !assets.contains_key(&key) {
                let asset =
                    unpack_attachment(payload, &format!("attachment-{}.bin", assets.len() + 1))?;
                assets.insert(key, asset);
            }
        } else if version & 15 == 15 {
            scan_ppt_records(&bytes[start..end], depth + 1, assets)?;
        }
        offset = end;
    }
    Ok(())
}

fn unpack_attachment(bytes: Vec<u8>, name: &str) -> Result<(String, Vec<u8>), String> {
    if !bytes.starts_with(&[0xd0, 0xcf]) {
        return Ok((name.into(), bytes));
    }
    let mut compound = cfb::CompoundFile::open(Cursor::new(bytes.clone())).map_err(error)?;
    if let Ok(mut stream) = compound.open_stream("/\u{1}Ole10Native") {
        let mut payload = Vec::new();
        stream.read_to_end(&mut payload).map_err(error)?;
        if payload.get(4..6) == Some(&b"BM"[..]) {
            let length = read_u32(&payload, &mut 0)? as usize;
            let data = payload
                .get(4..4usize.checked_add(length).ok_or("附件长度溢出")?)
                .ok_or("附件内容不完整")?
                .to_vec();
            return Ok((
                Path::new(name)
                    .with_extension("bmp")
                    .to_string_lossy()
                    .into_owned(),
                data,
            ));
        }
        if payload.get(4..6) != Some(&[2, 0][..]) {
            return Ok((
                Path::new(name)
                    .with_extension("ole")
                    .to_string_lossy()
                    .into_owned(),
                bytes,
            ));
        }
        let mut offset = 6;
        let filename = read_c_string(&payload, &mut offset)?;
        read_c_string(&payload, &mut offset)?;
        offset += 4;
        let path_length = read_u32(&payload, &mut offset)? as usize;
        offset = offset.checked_add(path_length).ok_or("附件路径长度溢出")?;
        let length = read_u32(&payload, &mut offset)? as usize;
        let end = offset.checked_add(length).ok_or("附件长度溢出")?;
        let data = payload.get(offset..end).ok_or("附件内容不完整")?.to_vec();
        let filename = filename
            .rsplit(['/', '\\'])
            .next()
            .filter(|name| !name.is_empty())
            .unwrap_or(name);
        return Ok((filename.into(), data));
    }
    if let Ok(mut stream) = compound.open_stream("/Package") {
        let mut payload = Vec::new();
        stream.read_to_end(&mut payload).map_err(error)?;
        let extension = if let Ok(mut zip) = zip::ZipArchive::new(Cursor::new(&payload)) {
            if zip.by_name("xl/workbook.xml").is_ok() {
                "xlsx"
            } else if zip.by_name("word/document.xml").is_ok() {
                "docx"
            } else if zip.by_name("ppt/presentation.xml").is_ok() {
                "pptx"
            } else {
                "zip"
            }
        } else {
            "bin"
        };
        return Ok((
            Path::new(name)
                .with_extension(extension)
                .to_string_lossy()
                .into_owned(),
            payload,
        ));
    }
    Ok((name.into(), bytes))
}
fn read_u32(bytes: &[u8], offset: &mut usize) -> Result<u32, String> {
    let value = bytes
        .get(*offset..offset.saturating_add(4))
        .ok_or("附件数据不完整")?;
    *offset += 4;
    Ok(u32::from_le_bytes(value.try_into().map_err(error)?))
}
fn read_c_string(bytes: &[u8], offset: &mut usize) -> Result<String, String> {
    let tail = bytes.get(*offset..).ok_or("附件数据不完整")?;
    let length = tail
        .iter()
        .position(|b| *b == 0)
        .ok_or("附件文件名数据不完整")?;
    *offset += length + 1;
    Ok(std::str::from_utf8(&tail[..length])
        .map(String::from)
        .unwrap_or_else(|_| encoding_rs::GB18030.decode(&tail[..length]).0.into_owned()))
}

fn word_inline(
    node: Node<'_, '_>,
    rels: &BTreeMap<String, Relationship>,
    archive: &mut OfficeArchive,
) -> Result<String, String> {
    let mut output = String::new();
    for child in node.children().filter(Node::is_element) {
        match child.tag_name().name() {
            "t" => output.push_str(child.text().unwrap_or("")),
            "tab" => output.push('\t'),
            "br" | "cr" => output.push('\n'),
            "bookmarkStart" => {
                let id = attr(child, "name");
                if !id.is_empty() {
                    output.push_str(&format!(
                        "<a id=\"{}\"></a>",
                        escape(id).replace('"', "&quot;")
                    ));
                }
            }
            "hyperlink" => {
                let value = word_inline(child, rels, archive)?;
                let target = rels
                    .get(attr(child, "id"))
                    .map(|r| r.path.clone())
                    .unwrap_or_else(|| format!("#{}", attr(child, "anchor")));
                output.push_str(&format!(
                    "[{value}]({})",
                    target.replace('(', "%28").replace(')', "%29")
                ));
            }
            "blip" | "imagedata" => {
                let id = if child.tag_name().name() == "blip" {
                    attr(child, "embed")
                } else {
                    attr(child, "id")
                };
                if let Some(rel) = rels.get(id) {
                    output.push_str(&format!("![图片]({})", archive.asset(rel)?));
                }
            }
            "rPr" | "pPr" => {}
            "r" => {
                let mut value = word_inline(child, rels, archive)?;
                if let Some(props) = child.children().find(|n| n.has_tag_name("rPr")) {
                    if props
                        .children()
                        .any(|n| n.has_tag_name("b") && attr(n, "val") != "0")
                    {
                        value = format!("**{value}**");
                    }
                    if props
                        .children()
                        .any(|n| n.has_tag_name("i") && attr(n, "val") != "0")
                    {
                        value = format!("*{value}*");
                    }
                }
                output.push_str(&value);
            }
            _ => output.push_str(&word_inline(child, rels, archive)?),
        }
    }
    Ok(output)
}

fn docx(archive: &mut OfficeArchive) -> Result<String, String> {
    let xml = archive.xml("word/document.xml")?;
    let doc = Document::parse(&xml).map_err(error)?;
    let rels = archive.relationships("word/document.xml")?;
    let body = doc
        .descendants()
        .find(|n| n.has_tag_name("body"))
        .ok_or("Word 文档缺少正文")?;
    word_blocks(body, &rels, archive)
}
fn word_blocks(
    body: Node<'_, '_>,
    rels: &BTreeMap<String, Relationship>,
    archive: &mut OfficeArchive,
) -> Result<String, String> {
    let mut blocks = Vec::new();
    for node in body.children().filter(Node::is_element) {
        if node.has_tag_name("p") {
            let value = word_inline(node, rels, archive)?;
            let style = node
                .descendants()
                .find(|n| n.has_tag_name("pStyle"))
                .map(|n| attr(n, "val").to_lowercase())
                .unwrap_or_default();
            let heading = style
                .strip_prefix("heading")
                .and_then(|v| v.parse::<usize>().ok())
                .filter(|n| (1..=6).contains(n));
            blocks.push(if let Some(level) = heading {
                format!("{} {value}", "#".repeat(level))
            } else if node.descendants().any(|n| n.has_tag_name("numPr")) {
                format!("- {value}")
            } else {
                value
            });
        } else if node.has_tag_name("tbl") {
            let mut rows = Vec::new();
            for row in node.children().filter(|n| n.has_tag_name("tr")) {
                let mut cells = Vec::new();
                for cell in row.children().filter(|n| n.has_tag_name("tc")) {
                    cells.push(word_blocks(cell, rels, archive)?.trim().into());
                    let span = cell
                        .descendants()
                        .find(|n| n.has_tag_name("gridSpan"))
                        .and_then(|n| attr(n, "val").parse::<usize>().ok())
                        .unwrap_or(1)
                        .min(256);
                    cells.extend(std::iter::repeat_n(String::new(), span.saturating_sub(1)));
                }
                rows.push(cells);
            }
            blocks.push(table(&rows));
        }
    }
    Ok(blocks.join("\n\n"))
}

fn pptx(archive: &mut OfficeArchive) -> Result<String, String> {
    let xml = archive.xml("ppt/presentation.xml")?;
    let doc = Document::parse(&xml).map_err(error)?;
    let rels = archive.relationships("ppt/presentation.xml")?;
    let mut pages = Vec::new();
    let mut has_content = false;
    for slide in doc.descendants().filter(|n| n.has_tag_name("sldId")) {
        let rel = rels.get(attr(slide, "id")).ok_or("PPTX 幻灯片引用缺失")?;
        let xml = archive.xml(&rel.path)?;
        let doc = Document::parse(&xml).map_err(error)?;
        let mut lines = doc
            .descendants()
            .filter(|n| n.has_tag_name("p"))
            .map(|node| {
                node.descendants()
                    .filter(|n| n.has_tag_name("t"))
                    .filter_map(|n| n.text())
                    .collect::<String>()
            })
            .filter(|s| !s.trim().is_empty())
            .map(|s| format!("- {s}"))
            .collect::<Vec<_>>();
        for asset in archive.relationships(&rel.path)?.into_values().filter(|r| {
            ["image", "oleObject", "package", "audio", "video", "media"].contains(&r.kind.as_str())
        }) {
            let url = archive.asset(&asset)?;
            let name = Path::new(&asset.path)
                .file_name()
                .unwrap_or_default()
                .to_string_lossy();
            lines.push(if asset.external {
                format!(
                    "- [外部{}]({url})",
                    if asset.kind == "image" {
                        "图片"
                    } else {
                        "附件"
                    }
                )
            } else if asset.kind == "image" {
                format!("![{}]({url})", label(&name))
            } else {
                format!("- [{}]({url})", label(&name))
            });
        }
        has_content |= !lines.is_empty();
        pages.push(format!(
            "## 第 {} 页\n\n{}",
            pages.len() + 1,
            lines.join("\n\n")
        ));
    }
    if !has_content {
        return Err("幻灯片中未检测到可提取的文本或附件，请使用 OCR 识别。".into());
    }
    Ok(pages.join("\n\n---\n\n"))
}

fn spreadsheet(bytes: Vec<u8>) -> Result<String, String> {
    let mut workbook = calamine::open_workbook_auto_from_rs(Cursor::new(bytes)).map_err(error)?;
    let mut blocks = Vec::new();
    for name in workbook.sheet_names().to_vec() {
        let range = workbook.worksheet_range(&name).map_err(error)?;
        let rows = range
            .rows()
            .map(|row| row.iter().map(ToString::to_string).collect())
            .collect::<Vec<_>>();
        let content = table(&rows);
        if !content.is_empty() {
            blocks.push(format!(
                "## {}\n\n{content}",
                name.replace(['\r', '\n'], " ")
            ));
        }
    }
    Ok(blocks.join("\n\n"))
}

#[tauri::command]
pub async fn convert_document_to_markdown(path: String) -> Result<ConvertedDocument, String> {
    let _permit = TASKS.acquire().await.map_err(error)?;
    let source = PathBuf::from(&path);
    let extension = source
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_lowercase();
    if !["docx", "xlsx", "xls", "csv", "pdf", "pptx", "doc", "ppt"].contains(&extension.as_str()) {
        return Err("不支持的文档格式".into());
    }
    let bytes = super::fs_cmds::read_binary_file_limited(path, MAX_BYTES as usize).await?;
    let legacy_assets = if extension == "ppt" {
        let original = bytes.clone();
        tauri::async_runtime::spawn_blocking(move || legacy_ppt_assets(&original))
            .await
            .map_err(error)??
    } else {
        BTreeMap::new()
    };
    let (bytes, extension) = if extension == "doc" || extension == "ppt" {
        (
            super::document_cmds::convert_legacy_office(bytes, extension.clone()).await?,
            format!("{extension}x"),
        )
    } else {
        (bytes, extension)
    };
    let (mut content, mut assets) =
        tauri::async_runtime::spawn_blocking(move || -> Result<_, String> {
            match extension.as_str() {
                "docx" | "pptx" => {
                    let mut archive = OfficeArchive::new(bytes)?;
                    let content = if extension == "docx" {
                        docx(&mut archive)?
                    } else {
                        pptx(&mut archive)?
                    };
                    Ok((content, archive.assets))
                }
                "xlsx" | "xls" => Ok((spreadsheet(bytes)?, BTreeMap::new())),
                "csv" => {
                    let mut reader = csv::ReaderBuilder::new()
                        .has_headers(false)
                        .flexible(true)
                        .from_reader(Cursor::new(bytes));
                    let rows = reader
                        .records()
                        .map(|row| {
                            row.map(|r| r.iter().map(String::from).collect())
                                .map_err(error)
                        })
                        .collect::<Result<Vec<_>, _>>()?;
                    Ok((table(&rows), BTreeMap::new()))
                }
                "pdf" => Ok((super::pdf_markdown::convert(&bytes)?, BTreeMap::new())),
                _ => Err("不支持的文档格式".into()),
            }
        })
        .await
        .map_err(error)??;
    if content.trim().is_empty() && assets.is_empty() && legacy_assets.is_empty() {
        return Err("未提取到可用文本或附件".into());
    }
    if !legacy_assets.is_empty() {
        content.push_str("\n\n## 附件\n\n");
        for (key, (name, bytes)) in legacy_assets {
            content.push_str(&format!(
                "- [{}](nexus-asset:{})\n",
                label(&name),
                blake3::hash(key.as_bytes()).to_hex()
            ));
            assets.insert(key, (name, bytes));
        }
    }
    let parent = source
        .parent()
        .ok_or("无效的文档路径")?
        .to_string_lossy()
        .into_owned();
    let name = source
        .with_extension("md")
        .file_name()
        .ok_or("无效的文档名称")?
        .to_string_lossy()
        .into_owned();
    for (asset_key, (asset_name, bytes)) in assets {
        let asset = super::fs_cmds::import_asset(
            source.with_extension("md").to_string_lossy().into_owned(),
            None,
            None,
            Some(asset_name),
            Some(bytes),
        )
        .await?;
        let filename = Path::new(&asset)
            .file_name()
            .unwrap_or_default()
            .to_string_lossy();
        let encoded =
            percent_encoding::utf8_percent_encode(&filename, percent_encoding::NON_ALPHANUMERIC)
                .to_string();
        content = content.replace(
            &format!(
                "nexus-asset:{}",
                blake3::hash(asset_key.as_bytes()).to_hex()
            ),
            &format!(".asset/{encoded}"),
        );
    }
    let path = super::fs_cmds::import_asset(
        String::new(),
        Some(parent),
        None,
        Some(name),
        Some(content.as_bytes().to_vec()),
    )
    .await?;
    Ok(ConvertedDocument { path, content })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    fn archive(files: &[(&str, &[u8])]) -> Vec<u8> {
        let mut zip = zip::ZipWriter::new(Cursor::new(Vec::new()));
        for (path, bytes) in files {
            zip.start_file(*path, zip::write::SimpleFileOptions::default())
                .unwrap();
            zip.write_all(bytes).unwrap();
        }
        zip.finish().unwrap().into_inner()
    }

    #[test]
    fn word_preserves_bookmarks_tables_links_headings_and_images() {
        let xml = r#"<w:document xmlns:w="word" xmlns:r="rels" xmlns:a="drawing"><w:body><w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:bookmarkStart w:name="位置"/><w:r><w:t>中文标题</w:t></w:r></w:p><w:tbl><w:tr><w:tc><w:p><w:r><w:t>A|B</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>0</w:t></w:r></w:p></w:tc></w:tr></w:tbl><w:p><w:hyperlink r:id="link"><w:r><w:t>网址</w:t></w:r></w:hyperlink><w:r><a:blip r:embed="image"/></w:r></w:p></w:body></w:document>"#;
        let rels = r#"<Relationships><Relationship Id="image" Target="media/图片%20(1).png" Type="image"/><Relationship Id="link" Target="https://example.com" TargetMode="External" Type="hyperlink"/></Relationships>"#;
        let mut input = OfficeArchive::new(archive(&[
            ("word/document.xml", xml.as_bytes()),
            ("word/_rels/document.xml.rels", rels.as_bytes()),
            ("word/media/图片 (1).png", &[1, 2, 3]),
        ]))
        .unwrap();
        let content = docx(&mut input).unwrap();
        assert!(content.contains("# <a id=\"位置\"></a>中文标题"));
        assert!(content.contains("| A&#124;B | 0 |"));
        assert!(content.contains("[网址](https://example.com)"));
        assert!(content.contains("![图片](nexus-asset:"));
        assert_eq!(input.assets.len(), 1);
    }

    #[test]
    fn presentation_follows_relationship_order_and_keeps_image_only_slides() {
        let presentation = r#"<p:presentation xmlns:p="presentation" xmlns:r="rels"><p:sldIdLst><p:sldId id="256" r:id="second"/><p:sldId id="257" r:id="first"/></p:sldIdLst></p:presentation>"#;
        let rels = r#"<Relationships><Relationship Id="first" Target="slides/slide1.xml"/><Relationship Id="second" Target="slides/slide2.xml"/></Relationships>"#;
        let slide1 = r#"<p:sld xmlns:p="presentation" xmlns:a="drawing"><a:p><a:r><a:t>第二页</a:t></a:r></a:p></p:sld>"#;
        let slide2 = r#"<p:sld xmlns:p="presentation"/>"#;
        let assets = r#"<Relationships><Relationship Id="image" Target="../media/image.png" Type="image"/></Relationships>"#;
        let mut input = OfficeArchive::new(archive(&[
            ("ppt/presentation.xml", presentation.as_bytes()),
            ("ppt/_rels/presentation.xml.rels", rels.as_bytes()),
            ("ppt/slides/slide1.xml", slide1.as_bytes()),
            ("ppt/slides/slide2.xml", slide2.as_bytes()),
            ("ppt/slides/_rels/slide2.xml.rels", assets.as_bytes()),
            ("ppt/media/image.png", &[1, 2, 3]),
        ]))
        .unwrap();
        let content = pptx(&mut input).unwrap();
        assert!(content.starts_with("## 第 1 页\n\n![image.png]"));
        assert!(content.contains("## 第 2 页\n\n- 第二页"));
        assert_eq!(input.assets.len(), 1);
    }

    #[tokio::test]
    async fn conversion_saves_assets_and_never_overwrites_existing_output() {
        let directory = tempfile::tempdir().unwrap();
        let source = directory.path().join("中文.csv");
        std::fs::write(&source, "名称,数量\r\n中文,0\r\n\"多行\n内容\",false").unwrap();
        std::fs::write(source.with_extension("md"), "existing").unwrap();
        let result = convert_document_to_markdown(source.to_string_lossy().into_owned())
            .await
            .unwrap();
        assert!(result.path.ends_with("中文 (1).md"));
        assert!(result.content.contains("| 中文 | 0 |"));
        assert!(result.content.contains("多行<br>内容"));
        assert_eq!(
            std::fs::read_to_string(source.with_extension("md")).unwrap(),
            "existing"
        );
        assert_eq!(
            std::fs::read_to_string(&result.path).unwrap(),
            result.content
        );
        std::fs::write(&source, "").unwrap();
        assert!(
            convert_document_to_markdown(source.to_string_lossy().into_owned())
                .await
                .is_err()
        );
    }

    #[test]
    fn malformed_archives_and_missing_attachments_fail_without_silent_loss() {
        assert!(OfficeArchive::new(vec![1, 2, 3]).is_err());
        let mut input = OfficeArchive::new(archive(&[])).unwrap();
        assert!(docx(&mut input).is_err());
        assert!(
            input
                .asset(&Relationship {
                    path: "missing.png".into(),
                    external: false,
                    kind: "image".into()
                })
                .is_err()
        );
    }

    #[test]
    fn legacy_compressed_attachments_are_unwrapped_and_deduplicated() {
        let mut compound = cfb::CompoundFile::create(Cursor::new(Vec::new())).unwrap();
        let content = b"attachment data";
        let mut native = vec![0, 0, 0, 0, 2, 0];
        native.extend_from_slice(b"notes.txt\0C:\\notes.txt\0");
        native.extend_from_slice(&0u32.to_le_bytes());
        native.extend_from_slice(&1u32.to_le_bytes());
        native.push(0);
        native.extend_from_slice(&(content.len() as u32).to_le_bytes());
        native.extend_from_slice(content);
        compound
            .create_stream("/\u{1}Ole10Native")
            .unwrap()
            .write_all(&native)
            .unwrap();
        let payload = compound.into_inner().into_inner();
        let mut compressor =
            flate2::write::ZlibEncoder::new(Vec::new(), flate2::Compression::default());
        compressor.write_all(&payload).unwrap();
        let compressed = compressor.finish().unwrap();
        let mut record = Vec::new();
        record.extend_from_slice(&16u16.to_le_bytes());
        record.extend_from_slice(&4113u16.to_le_bytes());
        record.extend_from_slice(&((compressed.len() + 4) as u32).to_le_bytes());
        record.extend_from_slice(&(payload.len() as u32).to_le_bytes());
        record.extend_from_slice(&compressed);
        let mut repeated = record.clone();
        repeated.extend_from_slice(&record);
        let mut assets = BTreeMap::new();
        scan_ppt_records(&repeated, 0, &mut assets).unwrap();
        assert_eq!(assets.len(), 1);
        let (name, bytes) = assets.values().next().unwrap();
        assert_eq!(name, "notes.txt");
        assert_eq!(bytes, content);
        let mut truncated = BTreeMap::new();
        assert!(scan_ppt_records(&record[..record.len() - 1], 0, &mut truncated).is_err());
    }
}
