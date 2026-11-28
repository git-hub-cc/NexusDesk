use pdf_extract::{MediaBox, OutputDev, OutputError, Transform};

#[derive(Clone)]
struct Item {
    text: String,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}
struct Line {
    items: Vec<Item>,
    y: f64,
    height: f64,
}

fn median(values: impl Iterator<Item = f64>) -> f64 {
    let mut values = values
        .filter(|v| v.is_finite() && *v > 0.)
        .collect::<Vec<_>>();
    values.sort_by(f64::total_cmp);
    values.get(values.len() / 2).copied().unwrap_or(1.)
}

fn line_text(line: &Line, unit: Option<f64>, left: f64) -> String {
    let mut output = String::new();
    let mut end = left;
    for item in line
        .items
        .iter()
        .filter(|item| !item.text.trim().is_empty())
    {
        let value = item.text.replace(['\r', '\n'], "");
        let gap = item.x - end;
        let spaces = if let Some(unit) = unit {
            (gap / unit).round().clamp(0., 500.) as usize
        } else {
            usize::from(gap > item.height.max(4.) * 0.125)
        };
        if !output.is_empty() || unit.is_some() {
            output.push_str(&" ".repeat(spaces));
        }
        output.push_str(&value);
        end = item.x + item.width;
    }
    output.trim_end().into()
}

fn language(text: &str) -> Option<&'static str> {
    match text.trim().to_lowercase().as_str() {
        "python" | "py" => Some("python"),
        "javascript" | "js" => Some("javascript"),
        "typescript" | "ts" => Some("typescript"),
        "json" => Some("json"),
        "bash" => Some("bash"),
        "shell" => Some("sh"),
        "sql" => Some("sql"),
        "java" => Some("java"),
        "c++" => Some("cpp"),
        "c#" => Some("csharp"),
        "go" => Some("go"),
        "rust" => Some("rust"),
        "html" => Some("html"),
        "css" => Some("css"),
        "yaml" => Some("yaml"),
        _ => None,
    }
}

fn markdown(mut items: Vec<Item>) -> String {
    items.retain(|item| !item.text.trim().is_empty());
    items.sort_by(|a, b| a.y.total_cmp(&b.y).then(a.x.total_cmp(&b.x)));
    let mut lines: Vec<Line> = Vec::new();
    for item in items {
        if let Some(line) = lines
            .last_mut()
            .filter(|line| (line.y - item.y).abs() <= (line.height.min(item.height) * 0.2).max(1.))
        {
            line.height = line.height.max(item.height);
            line.items.push(item);
        } else {
            lines.push(Line {
                y: item.y,
                height: item.height,
                items: vec![item],
            });
        }
    }
    for line in &mut lines {
        line.items.sort_by(|a, b| a.x.total_cmp(&b.x));
    }
    let plain = lines
        .iter()
        .map(|line| line_text(line, None, 0.))
        .collect::<Vec<_>>();
    let code=regex::Regex::new(r"^(?:(?:async\s+)?def\s+\w+\s*\(|class\s+\w+.*:|from\s+[\w.]+\s+import\s|import\s+[\w.]+|(?:const|let|var)\s+\w+\s*=|(?:async\s+)?function\s+\w+\s*\(|@\w+|\w[\w.]*\s*=\s*\S)").unwrap();
    let number = regex::Regex::new(r"^\d+$").unwrap();
    let gutter = regex::Regex::new(r"^\d+\s+").unwrap();
    let continuation = regex::Regex::new(
        r#"^(?:return\b|await\b|if\b.*:|else:|for\b.*:|while\b.*:|["'#@}\])]|\w[\w.]*\()"#,
    )
    .unwrap();
    let is_code = |text: &str| code.is_match(&gutter.replace(text, ""));
    let mut numbered = std::collections::BTreeSet::new();
    let mut start = 0;
    while start < lines.len() {
        let first = &lines[start].items[0];
        if !number.is_match(first.text.trim()) {
            start += 1;
            continue;
        }
        let mut end = start + 1;
        while end < lines.len()
            && number.is_match(lines[end].items[0].text.trim())
            && (lines[end].items[0].x - first.x).abs() < 2.
            && (lines[end].height - lines[start].height).abs() < lines[start].height * 0.2
            && lines[end].y - lines[end - 1].y < lines[start].height * 3.
        {
            end += 1;
        }
        if end - start >= 3 && plain[start..end].iter().any(|text| is_code(text)) {
            numbered.extend(start..end);
        }
        start = end;
    }
    let mut output = Vec::new();
    let mut index = 0;
    while index < lines.len() {
        let language = language(&plain[index]);
        let start = index + usize::from(language.is_some());
        if start >= lines.len()
            || !(language.is_some() || numbered.contains(&start) || is_code(&plain[start]))
        {
            if index > 0
                && output.last().is_some_and(|s: &String| !s.is_empty())
                && lines[index].y - lines[index - 1].y
                    > lines[index].height.max(lines[index - 1].height) * 1.5
            {
                output.push(String::new());
            }
            output.push(plain[index].clone());
            index += 1;
            continue;
        }
        let first = &lines[start];
        let mut end = start + 1;
        while end < lines.len() {
            let line = &lines[end];
            let code = is_code(&plain[end]);
            if self::language(&plain[end]).is_some()
                || (line.height - first.height).abs() > first.height * 0.2
                || line.y - lines[end - 1].y
                    > first.height
                        * if numbered.contains(&end) || code || continuation.is_match(&plain[end]) {
                            5.
                        } else {
                            3.
                        }
                || language.is_none()
                    && !numbered.contains(&end)
                    && !code
                    && !continuation.is_match(&plain[end])
            {
                break;
            }
            end += 1;
        }
        let mut block = lines[start..end]
            .iter()
            .map(|line| line.items.clone())
            .collect::<Vec<_>>();
        let numbered_items = block
            .iter()
            .filter(|items| items.len() > 1 && number.is_match(items[0].text.trim()))
            .map(|items| items[0].x)
            .collect::<Vec<_>>();
        if numbered_items.len() >= 2
            && numbered_items
                .iter()
                .all(|x| (x - numbered_items[0]).abs() < 2.)
        {
            for items in &mut block {
                if number.is_match(items[0].text.trim())
                    && (items[0].x - numbered_items[0]).abs() < 2.
                {
                    items.remove(0);
                }
            }
        }
        let unit = median(
            block
                .iter()
                .flatten()
                .map(|item| item.width / item.text.chars().count().max(1) as f64),
        );
        let left = block
            .iter()
            .flatten()
            .map(|item| item.x)
            .min_by(f64::total_cmp)
            .unwrap_or(0.);
        let spacing = median(
            lines[start..end]
                .windows(2)
                .map(|pair| pair[1].y - pair[0].y),
        );
        let mut body = Vec::new();
        for (offset, items) in block.into_iter().enumerate() {
            if offset > 0 {
                let blanks = ((lines[start + offset].y - lines[start + offset - 1].y) / spacing)
                    .round()
                    .clamp(1., 9.) as usize
                    - 1;
                body.extend(std::iter::repeat_n(String::new(), blanks));
            }
            body.push(line_text(
                &Line {
                    items,
                    y: 0.,
                    height: 0.,
                },
                Some(unit),
                left,
            ));
        }
        let body = body.join("\n");
        let fence = "`".repeat(
            body.split(|c| c != '`')
                .map(str::len)
                .max()
                .unwrap_or(0)
                .saturating_add(1)
                .max(3),
        );
        let inferred = if regex::Regex::new(r"(?m)^(?:from\s+\S+\s+import|(?:async\s+)?def\s+|@\w)")
            .unwrap()
            .is_match(&body)
        {
            "python"
        } else {
            ""
        };
        output.extend([
            String::new(),
            format!("{fence}{}\n{body}\n{fence}", language.unwrap_or(inferred)),
            String::new(),
        ]);
        index = end;
    }
    output.join("\n").trim().into()
}

#[derive(Default)]
struct Collector {
    items: Vec<Item>,
    pages: Vec<String>,
    height: f64,
    new_run: bool,
    rotations: std::collections::BTreeMap<u32, i64>,
    rotation: i64,
    media: Option<MediaBox>,
}
impl OutputDev for Collector {
    fn begin_page(
        &mut self,
        page: u32,
        media: &MediaBox,
        _: Option<(f64, f64, f64, f64)>,
    ) -> Result<(), OutputError> {
        self.height = media.ury - media.lly;
        self.media = Some(*media);
        self.rotation = self
            .rotations
            .get(&page)
            .copied()
            .unwrap_or(0)
            .rem_euclid(360);
        self.new_run = true;
        Ok(())
    }
    fn end_page(&mut self) -> Result<(), OutputError> {
        self.pages.push(markdown(std::mem::take(&mut self.items)));
        Ok(())
    }
    fn begin_word(&mut self) -> Result<(), OutputError> {
        self.new_run = true;
        Ok(())
    }
    fn end_word(&mut self) -> Result<(), OutputError> {
        Ok(())
    }
    fn end_line(&mut self) -> Result<(), OutputError> {
        self.new_run = true;
        Ok(())
    }
    fn output_character(
        &mut self,
        trm: &Transform,
        width: f64,
        _: f64,
        font_size: f64,
        text: &str,
    ) -> Result<(), OutputError> {
        let scale = trm.m11.hypot(trm.m12);
        let height = font_size.abs() * scale;
        let media = self.media.unwrap_or(MediaBox {
            llx: 0.,
            lly: 0.,
            urx: 0.,
            ury: self.height,
        });
        let (x, y) = match self.rotation {
            90 => (trm.m32 - media.lly, trm.m31 - media.llx),
            180 => (media.urx - trm.m31, trm.m32 - media.lly),
            270 => (media.ury - trm.m32, media.urx - trm.m31),
            _ => (trm.m31 - media.llx, media.ury - trm.m32),
        };
        let width = width * height;
        if !self.new_run {
            if let Some(item) = self.items.last_mut().filter(|item| {
                (item.y - y).abs() < 0.1 && (item.x + item.width - x).abs() < height * 0.1
            }) {
                item.text.push_str(text);
                item.width = x + width - item.x;
                return Ok(());
            }
        }
        self.items.push(Item {
            text: text.into(),
            x,
            y,
            width,
            height,
        });
        self.new_run = false;
        Ok(())
    }
}

pub fn convert(bytes: &[u8]) -> Result<String, String> {
    let mut doc = pdf_extract::Document::load_mem(bytes).map_err(|e| e.to_string())?;
    if doc.is_encrypted() {
        doc.decrypt("")
            .map_err(|_| "PDF 已加密，请先解除密码保护")?;
    }
    let mut output = Collector::default();
    for (page, id) in doc.get_pages() {
        let mut id = id;
        for _ in 0..64 {
            let dictionary = doc.get_dictionary(id).map_err(|e| e.to_string())?;
            if let Ok(rotation) = dictionary.get(b"Rotate").and_then(|value| value.as_i64()) {
                output.rotations.insert(page, rotation);
                break;
            }
            if let Ok(parent) = dictionary
                .get(b"Parent")
                .and_then(|value| value.as_reference())
            {
                id = parent;
            } else {
                break;
            }
        }
    }
    pdf_extract::output_doc(&doc, &mut output).map_err(|e| e.to_string())?;
    if output.pages.iter().all(|page| page.trim().is_empty()) {
        return Err("未检测到 PDF 文本层，可能是扫描件。请使用 OCR 识别。".into());
    }
    Ok(output
        .pages
        .iter()
        .enumerate()
        .map(|(index, page)| {
            format!(
                "## 第 {} 页\n\n{}",
                index + 1,
                if page.is_empty() {
                    "（本页未检测到文本层，可能需要 OCR 识别。）"
                } else {
                    page
                }
            )
        })
        .collect::<Vec<_>>()
        .join("\n\n---\n\n"))
}

#[cfg(test)]
mod tests {
    use super::*;
    fn item(text: &str, x: f64, y: f64) -> Item {
        Item {
            text: text.into(),
            x,
            y,
            width: text.chars().count() as f64 * 6.,
            height: 10.,
        }
    }
    #[test]
    fn code_preserves_nested_indentation_blank_rows_and_backticks() {
        assert_eq!(
            markdown(vec![
                item("Python", 40., 0.),
                item("def run():", 80., 20.),
                item("if ready:", 104., 40.),
                item("return \"a  b\"", 128., 60.),
                item("run()", 80., 100.)
            ]),
            "```python\ndef run():\n    if ready:\n        return \"a  b\"\n\nrun()\n```"
        );
        assert_eq!(
            markdown(vec![
                item("JSON", 36., 0.),
                item("{\"text\": \"```\"}", 36., 20.)
            ]),
            "````json\n{\"text\": \"```\"}\n````"
        );
    }
    #[test]
    fn code_stops_before_prose_and_chinese_fragments_join() {
        assert_eq!(
            markdown(vec![
                item("def run():", 36., 0.),
                item("return 1", 60., 20.),
                item("The result is ready.", 36., 40.)
            ]),
            "```python\ndef run():\n    return 1\n```\n\nThe result is ready."
        );
        assert_eq!(
            markdown(vec![item("中文", 36., 0.), item("段落", 48., 0.)]),
            "中文段落"
        );
    }

    #[test]
    fn rotation_is_applied_before_visual_lines_are_reconstructed() {
        let mut collector = Collector::default();
        collector.rotations.insert(1, 90);
        collector
            .begin_page(
                1,
                &MediaBox {
                    llx: 0.,
                    lly: 0.,
                    urx: 300.,
                    ury: 300.,
                },
                None,
            )
            .unwrap();
        collector
            .output_character(
                &Transform::row_major(0., 1., -1., 0., -200., 40.),
                0.6,
                0.,
                10.,
                "Python",
            )
            .unwrap();
        collector.begin_word().unwrap();
        collector
            .output_character(
                &Transform::row_major(0., 1., -1., 0., -180., 40.),
                0.6,
                0.,
                10.,
                "x = 1",
            )
            .unwrap();
        collector.end_page().unwrap();
        assert_eq!(collector.pages[0], "```python\nx = 1\n```");
    }

    #[test]
    fn real_pdf_keeps_pages_and_code_blocks() {
        use pdf_extract::{Dictionary, Document, Object, Stream};
        let mut doc = Document::new();
        let pages_id = doc.new_object_id();
        let mut font = Dictionary::new();
        font.set("Type", "Font");
        font.set("Subtype", "Type1");
        font.set("BaseFont", "Courier");
        let font_id = doc.add_object(font);
        let mut fonts = Dictionary::new();
        fonts.set("F1", font_id);
        let mut resources = Dictionary::new();
        resources.set("Font", fonts);
        let content_id = doc.add_object(Stream::new(
            Dictionary::new(),
            b"BT /F1 10 Tf 40 200 Td (Python) Tj 0 -20 Td (x = 1) Tj ET".to_vec(),
        ));
        let mut page = Dictionary::new();
        page.set("Type", "Page");
        page.set("Parent", pages_id);
        page.set("Resources", resources);
        page.set("Contents", content_id);
        page.set("MediaBox", vec![0.into(), 0.into(), 300.into(), 300.into()]);
        let page_id = doc.add_object(page);
        let mut pages = Dictionary::new();
        pages.set("Type", "Pages");
        pages.set("Kids", vec![Object::Reference(page_id)]);
        pages.set("Count", 1);
        doc.objects.insert(pages_id, Object::Dictionary(pages));
        let mut catalog = Dictionary::new();
        catalog.set("Type", "Catalog");
        catalog.set("Pages", pages_id);
        let catalog_id = doc.add_object(catalog);
        doc.trailer.set("Root", catalog_id);
        let mut bytes = Vec::new();
        doc.save_to(&mut bytes).unwrap();
        assert_eq!(
            convert(&bytes).unwrap(),
            "## 第 1 页\n\n```python\nx = 1\n```"
        );
    }
}
