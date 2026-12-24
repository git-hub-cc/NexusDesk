use std::sync::OnceLock;

use pulldown_cmark::{BrokenLink, Event, LinkType, Options, Parser, RefDefs, Tag, TagEnd};
use regex::{Captures, Regex};

#[tauri::command]
pub async fn render_markdown(markdown: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || render(&markdown))
        .await
        .map_err(|error| error.to_string())
}

struct Patterns {
    safe_tag: Regex,
    safe_attribute: Regex,
    image: Regex,
    codex_image: Regex,
    link: Regex,
    inline_code: Regex,
    bold_asterisk: Regex,
    bold_underscore: Regex,
    italic_asterisk: Regex,
    italic_underscore: Regex,
    strikethrough: Regex,
    highlight_comment: Regex,
    highlight_string: Regex,
    highlight_keyword: Regex,
    highlight_number: Regex,
    placeholder: Regex,
    heading: Regex,
    fence: Regex,
    quote: Regex,
    list_item: Regex,
    task_item: Regex,
    table_delimiter: Regex,
    external_link: Regex,
}

fn patterns() -> &'static Patterns {
    static PATTERNS: OnceLock<Patterns> = OnceLock::new();
    PATTERNS.get_or_init(|| Patterns {
        safe_tag: Regex::new(r"(?i)&lt;(\/?)((?:h[1-6]|table|thead|tbody|tfoot|tr|th|td|p|div|span|a|img|br|hr|strong|b|em|i|details|del|s|summary|u|kbd|sub|sup|small|mark|code|pre|blockquote))((?:\s.*?)|/?)&gt;").unwrap(),
        safe_attribute: Regex::new(r"(?i)\s+(id|name|class|title|href|src|alt|width|height)=(?:&quot;([^\n]*?)&quot;|&#39;([^\n]*?)&#39;|([^\s>/]+))").unwrap(),
        codex_image: Regex::new(r#"(?i)^\s*<image\s+name=([^>]*?)\s+path="([^"]+)"\s*>\s*$"#).unwrap(),
        image: Regex::new(r#"!\[([^\]]*)\]\((\S+?)(?:\s+(?:&quot;([^&]*?)&quot;|&#39;([^&]*?)&#39;|"([^"]*)"|'([^']*)'))?\)"#).unwrap(),
        link: Regex::new(r#"\[([^\]]+)\]\((\S+?)(?:\s+(?:&quot;([^&]*?)&quot;|&#39;([^&]*?)&#39;|"([^"]*)"|'([^']*)'))?\)"#).unwrap(),
        inline_code: Regex::new(r"`([^`]+)`").unwrap(),
        bold_asterisk: Regex::new(r"\*\*([^*]+)\*\*").unwrap(),
        bold_underscore: Regex::new(r"__([^_]+)__").unwrap(),
        italic_asterisk: Regex::new(r"\*([^*]+)\*").unwrap(),
        italic_underscore: Regex::new(r"_([^_]+)_").unwrap(),
        strikethrough: Regex::new(r"~~([^~]+)~~").unwrap(),
        highlight_comment: Regex::new(r"//.*|#.*|/\*[\s\S]*?\*/").unwrap(),
        highlight_string: Regex::new(r"&quot;.*?&quot;|&#39;.*?&#39;|`.*?`").unwrap(),
        highlight_keyword: Regex::new(r"\b(const|let|var|function|return|if|else|for|while|class|new|import|from|export|async|await|throw|try|catch|def|in|SELECT|FROM|WHERE)\b").unwrap(),
        highlight_number: Regex::new(r"\b(\d+(?:\.\d+)?)\b").unwrap(),
        placeholder: Regex::new("\\x00x([a-z]+)\\x00").unwrap(),
        heading: Regex::new(r"^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$").unwrap(),
        fence: Regex::new(r"^\s*```\s*([^\s]*)\s*$").unwrap(),
        quote: Regex::new(r"^\s*>\s?(.*)$").unwrap(),
        list_item: Regex::new(r"^\s*([-+*•●○▪◦]|\d+[.)])\s+(.+)$").unwrap(),
        task_item: Regex::new(r"^\[([ xX])\]\s+(.*)$").unwrap(),
        table_delimiter: Regex::new(r"^\s*:?-{3,}:?\s*$").unwrap(),
        external_link: Regex::new(r#"<a href="((?:https?://|mailto:)[^"]*)">"#).unwrap(),
    })
}

fn render(markdown: &str) -> String {
    let normalized = markdown.replace("\r\n", "\n").replace('\r', "\n");
    let parser = Parser::new(&normalized);
    let references = parser.reference_definitions();
    let inline = |value: &str| render_inline(value, references);
    let mut source = normalized.clone();
    let mut definitions: Vec<_> = references
        .iter()
        .map(|(_, definition)| definition.span.clone())
        .collect();
    definitions.sort_unstable_by_key(|range| range.start);
    for range in definitions.into_iter().rev() {
        let line_breaks = source[range.clone()].matches('\n').count();
        source.replace_range(range, &"\n".repeat(line_breaks));
    }
    let lines: Vec<&str> = source.split('\n').collect();
    let mut output = Vec::new();
    let mut paragraph = Vec::new();
    let mut list = Vec::new();
    let mut quote = Vec::new();
    let mut code: Option<(String, Vec<String>)> = None;
    let mut table: Option<Vec<Vec<String>>> = None;
    let mut skip_table_delimiter = false;
    let mut skip_image_until = 0;

    for (index, line) in lines.iter().enumerate() {
        if index < skip_image_until {
            continue;
        }
        if skip_table_delimiter {
            skip_table_delimiter = false;
            continue;
        }
        if let Some((_, code_lines)) = code.as_mut() {
            if line.trim().starts_with("```") {
                flush_code(&mut output, &mut code);
            } else {
                code_lines.push((*line).to_string());
            }
            continue;
        }

        if let Some(fence) = patterns().fence.captures(line) {
            flush_paragraph(&mut output, &mut paragraph, &inline);
            flush_list(&mut output, &mut list);
            flush_quote(&mut output, &mut quote, &inline);
            flush_table(&mut output, &mut table, &inline);
            code = Some((fence[1].to_string(), Vec::new()));
            continue;
        }

        if let Some(image) = patterns().codex_image.captures(line)
            && let Some(end) = lines[index + 1..]
                .iter()
                .position(|candidate| candidate.trim().eq_ignore_ascii_case("</image>"))
        {
            let source = &image[2];
            if is_windows_absolute_path(source) || safe_url(source, true).is_some() {
                flush_paragraph(&mut output, &mut paragraph, &inline);
                flush_list(&mut output, &mut list);
                flush_quote(&mut output, &mut quote, &inline);
                flush_table(&mut output, &mut table, &inline);
                output.push(format!(
                    "<p><img src=\"{}\" alt=\"{}\"></p>",
                    escape_html(source),
                    escape_html(&image[1])
                ));
                skip_image_until = index + end + 2;
                continue;
            }
        }

        if line.trim().is_empty() {
            flush_paragraph(&mut output, &mut paragraph, &inline);
            flush_list(&mut output, &mut list);
            flush_quote(&mut output, &mut quote, &inline);
            flush_table(&mut output, &mut table, &inline);
            continue;
        }

        if let Some(heading) = patterns().heading.captures(line) {
            flush_paragraph(&mut output, &mut paragraph, &inline);
            flush_list(&mut output, &mut list);
            flush_quote(&mut output, &mut quote, &inline);
            flush_table(&mut output, &mut table, &inline);
            let level = heading[1].len();
            let title = heading[2].trim();
            output.push(format!(
                "<h{level} id=\"user-content-{}\">{}</h{level}>",
                slug(title),
                inline(title)
            ));
            continue;
        }

        if is_horizontal_rule(line) {
            flush_paragraph(&mut output, &mut paragraph, &inline);
            flush_list(&mut output, &mut list);
            flush_quote(&mut output, &mut quote, &inline);
            flush_table(&mut output, &mut table, &inline);
            output.push("<hr>".to_string());
            continue;
        }

        if let Some(quote_line) = patterns().quote.captures(line) {
            flush_paragraph(&mut output, &mut paragraph, &inline);
            flush_list(&mut output, &mut list);
            flush_table(&mut output, &mut table, &inline);
            quote.push(quote_line[1].to_string());
            continue;
        }
        flush_quote(&mut output, &mut quote, &inline);

        if let Some(item) = patterns().list_item.captures(line) {
            flush_paragraph(&mut output, &mut paragraph, &inline);
            flush_quote(&mut output, &mut quote, &inline);
            flush_table(&mut output, &mut table, &inline);
            let list_type = if item[1]
                .chars()
                .next()
                .is_some_and(|character| character.is_ascii_digit())
            {
                "ol"
            } else {
                "ul"
            };
            let indent = line
                .chars()
                .take_while(|ch| ch.is_whitespace())
                .fold(0, |column, ch| match ch {
                    '\t' => column + 4 - column % 4,
                    _ => column + 1,
                });
            while list.last().is_some_and(|&(depth, kind)| {
                depth > indent || (depth == indent && kind != list_type)
            }) {
                close_list(&mut output, &mut list);
            }
            if list.last().is_some_and(|&(depth, _)| depth == indent) {
                output.push("</li>".to_string());
            } else {
                list.push((indent, list_type));
                output.push(format!("<{list_type}>"));
            }
            let body = &item[2];
            let list_item = if let Some(task) = patterns().task_item.captures(body) {
                let checked = task[1].eq_ignore_ascii_case("x");
                format!(
                    "<li><input type=\"checkbox\" disabled{}> {}",
                    if checked { " checked" } else { "" },
                    inline(&task[2])
                )
            } else {
                format!("<li>{}", inline(body))
            };
            output.push(list_item);
            continue;
        }
        flush_list(&mut output, &mut list);

        if table.is_none()
            && line.contains('|')
            && lines
                .get(index + 1)
                .is_some_and(|next| is_table_delimiter(next, split_table_row(line).len()))
        {
            flush_paragraph(&mut output, &mut paragraph, &inline);
            table = Some(vec![split_table_row(line)]);
            skip_table_delimiter = true;
            continue;
        }

        if let Some(rows) = table.as_mut() {
            if line.contains('|') {
                let cells = split_table_row(line);
                let column_count = rows[0].len();
                let mut row = cells.into_iter().take(column_count).collect::<Vec<_>>();
                row.resize(column_count, String::new());
                rows.push(row);
                continue;
            }
            flush_table(&mut output, &mut table, &inline);
        }

        paragraph.push(line.trim().to_string());
    }

    flush_code(&mut output, &mut code);
    flush_paragraph(&mut output, &mut paragraph, &inline);
    flush_list(&mut output, &mut list);
    flush_quote(&mut output, &mut quote, &inline);
    flush_table(&mut output, &mut table, &inline);
    let html = output.join("");
    add_external_link_attributes(&html)
}

fn flush_paragraph(
    output: &mut Vec<String>,
    paragraph: &mut Vec<String>,
    inline: &impl Fn(&str) -> String,
) {
    if !paragraph.is_empty() {
        output.push(format!("<p>{}</p>", inline(&paragraph.join(" "))));
        paragraph.clear();
    }
}

fn close_list(output: &mut Vec<String>, list: &mut Vec<(usize, &'static str)>) {
    if let Some((_, kind)) = list.pop() {
        output.push(format!("</li></{kind}>"));
    }
}

fn flush_list(output: &mut Vec<String>, list: &mut Vec<(usize, &'static str)>) {
    while !list.is_empty() {
        close_list(output, list);
    }
}

fn flush_quote(
    output: &mut Vec<String>,
    quote: &mut Vec<String>,
    inline: &impl Fn(&str) -> String,
) {
    if !quote.is_empty() {
        let contents = quote
            .iter()
            .map(|line| format!("<p>{}</p>", inline(line)))
            .collect::<String>();
        output.push(format!("<blockquote>{contents}</blockquote>"));
        quote.clear();
    }
}

fn flush_table(
    output: &mut Vec<String>,
    table: &mut Option<Vec<Vec<String>>>,
    inline: &impl Fn(&str) -> String,
) {
    if let Some(mut rows) = table.take() {
        if rows.is_empty() {
            return;
        }
        let head = rows.remove(0);
        let headings = head
            .iter()
            .map(|cell| format!("<th>{}</th>", inline(cell.trim())))
            .collect::<String>();
        let body = rows
            .iter()
            .map(|row| {
                let cells = row
                    .iter()
                    .map(|cell| format!("<td>{}</td>", inline(cell.trim())))
                    .collect::<String>();
                format!("<tr>{cells}</tr>")
            })
            .collect::<String>();
        output.push(format!(
            "<table><thead><tr>{headings}</tr></thead><tbody>{body}</tbody></table>"
        ));
    }
}

fn flush_code(output: &mut Vec<String>, code: &mut Option<(String, Vec<String>)>) {
    if let Some((language, lines)) = code.take() {
        let class = if language.is_empty() {
            "hljs".to_string()
        } else {
            format!("language-{} hljs", escape_html(&language))
        };
        let contents = lines.join("\n");
        output.push(format!(
            "<pre><code class=\"{class}\">{}</code></pre>",
            highlight(&contents, !language.is_empty())
        ));
    }
}

fn reference_link_tokens(
    value: &str,
    references: &RefDefs<'_>,
    tokens: &mut Vec<String>,
) -> String {
    if references.iter().next().is_none() || !value.contains('[') {
        return escape_html(value);
    }

    let resolve = |link: BrokenLink<'_>| {
        references.get(&link.reference).map(|definition| {
            (
                definition.dest.to_string().into(),
                definition
                    .title
                    .as_deref()
                    .unwrap_or_default()
                    .to_owned()
                    .into(),
            )
        })
    };
    let mut events =
        Parser::new_with_broken_link_callback(value, Options::ENABLE_STRIKETHROUGH, Some(resolve))
            .into_offset_iter();
    let mut text = String::new();
    let mut offset = 0;
    while let Some((event, range)) = events.next() {
        let Event::Start(Tag::Link {
            link_type,
            dest_url,
            title,
            ..
        }) = event
        else {
            continue;
        };
        if !matches!(
            link_type,
            LinkType::Reference
                | LinkType::ReferenceUnknown
                | LinkType::Collapsed
                | LinkType::CollapsedUnknown
                | LinkType::Shortcut
                | LinkType::ShortcutUnknown
        ) {
            continue;
        }
        let label: String = events
            .by_ref()
            .take_while(|(event, _)| !matches!(event, Event::End(TagEnd::Link)))
            .map(|(event, _)| match event {
                Event::Text(text) | Event::InlineHtml(text) => escape_html(&text),
                Event::Code(code) => format!("<code>{}</code>", escape_html(&code)),
                Event::SoftBreak => " ".into(),
                Event::HardBreak => "<br>".into(),
                Event::Start(Tag::Emphasis) => "<em>".into(),
                Event::End(TagEnd::Emphasis) => "</em>".into(),
                Event::Start(Tag::Strong) => "<strong>".into(),
                Event::End(TagEnd::Strong) => "</strong>".into(),
                Event::Start(Tag::Strikethrough) => "<del>".into(),
                Event::End(TagEnd::Strikethrough) => "</del>".into(),
                _ => String::new(),
            })
            .collect();
        text.push_str(&escape_html(&value[offset..range.start]));
        let html = if dest_url
            .chars()
            .any(|character| character.is_ascii_control())
        {
            label
        } else if let Some(href) = safe_url(&dest_url, false) {
            render_anchor(&label, &href, &title)
        } else {
            label
        };
        text.push_str(&hold_token(tokens, html));
        offset = range.end;
    }
    text.push_str(&escape_html(&value[offset..]));
    text
}

fn render_anchor(label: &str, href: &str, title: &str) -> String {
    let target = if starts_with_any(href, &["http:", "https:", "mailto:"]) {
        " target=\"_blank\" rel=\"noopener noreferrer\""
    } else {
        ""
    };
    let title_attr = if title.is_empty() {
        String::new()
    } else {
        format!(" title=\"{}\"", escape_html(title))
    };
    format!(
        "<a href=\"{}\"{target}{title_attr}>{label}</a>",
        escape_html(href)
    )
}

fn render_inline(value: &str, references: &RefDefs<'_>) -> String {
    let mut tokens = Vec::new();
    let mut text = reference_link_tokens(value, references, &mut tokens);

    text = patterns()
        .image
        .replace_all(&text, |captures: &Captures<'_>| {
            let alt = captures[1].to_string();
            let src = safe_url(&captures[2], true);
            let title = capture_title(captures);
            let Some(src) = src else {
                return String::new();
            };
            let title_attr = if title.is_empty() {
                String::new()
            } else {
                format!(" title=\"{}\"", escape_html(title))
            };
            let media = if is_video_url(&src) {
                format!(
                    "<video controls preload=\"metadata\" src=\"{}\"{}>{}</video>",
                    escape_html(&src),
                    title_attr,
                    escape_html(&alt)
                )
            } else {
                format!(
                    "<img src=\"{}\" alt=\"{}\"{}>",
                    escape_html(&src),
                    escape_html(&alt),
                    title_attr
                )
            };
            hold_token(&mut tokens, media)
        })
        .into_owned();

    text = patterns()
        .link
        .replace_all(&text, |captures: &Captures<'_>| {
            let label = &captures[1];
            let Some(href) = safe_url(&captures[2], false) else {
                return label.to_owned();
            };
            hold_token(
                &mut tokens,
                render_anchor(label, &href, capture_title(captures)),
            )
        })
        .into_owned();

    text = patterns()
        .inline_code
        .replace_all(&text, |captures: &Captures<'_>| {
            hold_token(&mut tokens, format!("<code>{}</code>", &captures[1]))
        })
        .into_owned();
    text = patterns()
        .bold_asterisk
        .replace_all(&text, "<strong>$1</strong>")
        .into_owned();
    text = patterns()
        .bold_underscore
        .replace_all(&text, "<strong>$1</strong>")
        .into_owned();
    text = patterns()
        .italic_asterisk
        .replace_all(&text, "<em>$1</em>")
        .into_owned();
    text = patterns()
        .italic_underscore
        .replace_all(&text, "<em>$1</em>")
        .into_owned();
    text = patterns()
        .strikethrough
        .replace_all(&text, "<del>$1</del>")
        .into_owned();

    text = patterns()
        .placeholder
        .replace_all(&text, |captures: &Captures<'_>| {
            decode_token_index(&captures[1])
                .and_then(|index| tokens.get(index))
                .cloned()
                .unwrap_or_default()
        })
        .into_owned();
    restore_safe_html(&text)
}

fn hold_token(tokens: &mut Vec<String>, html: String) -> String {
    let index = tokens.len();
    tokens.push(html);
    format!("\0x{}\0", encode_token_index(index))
}

fn capture_title<'a>(captures: &Captures<'a>) -> &'a str {
    (3..7)
        .find_map(|index| captures.get(index).map(|capture| capture.as_str()))
        .unwrap_or("")
}

fn encode_token_index(mut index: usize) -> String {
    let mut encoded = Vec::new();
    loop {
        encoded.push((b'a' + (index % 26) as u8) as char);
        index /= 26;
        if index == 0 {
            break;
        }
    }
    encoded.iter().rev().collect()
}

fn decode_token_index(value: &str) -> Option<usize> {
    value.chars().try_fold(0usize, |index, character| {
        index
            .checked_mul(26)?
            .checked_add((character as u8).checked_sub(b'a')? as usize)
    })
}

fn highlight(value: &str, enabled: bool) -> String {
    let mut code = escape_html(value);
    if !enabled {
        return code;
    }
    let mut tokens = Vec::new();
    code = replace_highlights(&code, &patterns().highlight_comment, "comment", &mut tokens);
    code = replace_highlights(&code, &patterns().highlight_string, "string", &mut tokens);
    code = replace_highlights(&code, &patterns().highlight_keyword, "keyword", &mut tokens);
    code = replace_highlights(&code, &patterns().highlight_number, "number", &mut tokens);
    patterns()
        .placeholder
        .replace_all(&code, |captures: &Captures<'_>| {
            decode_token_index(&captures[1])
                .and_then(|index| tokens.get(index))
                .cloned()
                .unwrap_or_default()
        })
        .into_owned()
}

fn replace_highlights(value: &str, regex: &Regex, class: &str, tokens: &mut Vec<String>) -> String {
    regex
        .replace_all(value, |captures: &Captures<'_>| {
            let index = tokens.len();
            tokens.push(format!(
                "<span class=\"hljs-{class}\">{}</span>",
                &captures[0]
            ));
            format!("\0x{}\0", encode_token_index(index))
        })
        .into_owned()
}

fn restore_safe_html(value: &str) -> String {
    patterns()
        .safe_tag
        .replace_all(value, |tag_match: &Captures<'_>| {
            let slash = &tag_match[1];
            let tag = tag_match[2].to_ascii_lowercase();
            let raw_attributes = &tag_match[3];
            if tag == "img" && !slash.is_empty() {
                return String::new();
            }
            let mut attributes = String::new();
            let mut valid_image_source = false;
            for attribute in patterns().safe_attribute.captures_iter(raw_attributes) {
                let name = attribute[1].to_ascii_lowercase();
                let attr_value = attribute
                    .get(2)
                    .or_else(|| attribute.get(3))
                    .or_else(|| attribute.get(4))
                    .map(|capture| capture.as_str())
                    .unwrap_or("");
                // 先还原 Markdown 渲染的转义，再解析原始 HTML 属性中的实体。
                let decoded_value = decode_html_attribute(&decode_html_attribute(attr_value));
                let allowed_attribute = if tag == "img" {
                    matches!(name.as_str(), "src" | "alt" | "title" | "width" | "height")
                } else {
                    matches!(name.as_str(), "id" | "name" | "class" | "title" | "href")
                };
                if !allowed_attribute
                    || (name == "href" && safe_url(&decoded_value, false).is_none())
                    || (tag == "img" && name == "src" && safe_url(&decoded_value, true).is_none())
                    || (tag == "img"
                        && name != "src"
                        && !is_safe_image_attribute(&name, &decoded_value))
                    || attr_value
                        .chars()
                        .any(|character| matches!(character, '<' | '>'))
                {
                    continue;
                }
                if tag == "img" && name == "src" {
                    valid_image_source = true;
                }
                attributes.push_str(&format!(" {name}=\"{}\"", escape_html(&decoded_value)));
            }
            if tag == "img" && !valid_image_source {
                return String::new();
            }
            format!("<{slash}{tag}{attributes}>")
        })
        .into_owned()
}

fn decode_html_attribute(value: &str) -> String {
    value
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&amp;", "&")
}

fn is_safe_image_attribute(name: &str, value: &str) -> bool {
    match name {
        "alt" | "title" => true,
        "width" | "height" => {
            !value.is_empty() && value.chars().all(|character| character.is_ascii_digit())
        }
        _ => false,
    }
}

fn safe_url(value: &str, image: bool) -> Option<String> {
    let url = value.trim();
    if image && is_raster_data_url(url) {
        return Some(url.to_string());
    }
    if starts_with_any(
        url,
        &[
            "http:", "https:", "mailto:", "#", "tauri:", "asset:", "blob:",
        ],
    ) {
        return Some(url.to_string());
    }
    if !url.is_empty() && !has_scheme(url) {
        return Some(url.to_string());
    }
    None
}

fn is_windows_absolute_path(value: &str) -> bool {
    let bytes = value.as_bytes();
    bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && matches!(bytes[2], b'\\' | b'/')
}

fn has_scheme(value: &str) -> bool {
    let Some((scheme, _)) = value.split_once(':') else {
        return false;
    };
    !scheme.is_empty()
        && scheme.chars().enumerate().all(|(index, character)| {
            if index == 0 {
                character.is_ascii_alphabetic()
            } else {
                character.is_ascii_alphanumeric() || matches!(character, '+' | '.' | '-')
            }
        })
}

fn starts_with_any(value: &str, prefixes: &[&str]) -> bool {
    let value = value.to_ascii_lowercase();
    prefixes.iter().any(|prefix| value.starts_with(prefix))
}

fn is_raster_data_url(value: &str) -> bool {
    starts_with_any(
        value,
        &[
            "data:image/png;base64,",
            "data:image/jpeg;base64,",
            "data:image/jpg;base64,",
            "data:image/gif;base64,",
            "data:image/webp;base64,",
            "data:image/bmp;base64,",
            "data:image/avif;base64,",
            "data:image/x-icon;base64,",
        ],
    )
}

fn is_video_url(url: &str) -> bool {
    let path = url
        .split(['?', '#'])
        .next()
        .unwrap_or(url)
        .to_ascii_lowercase();
    [".mp4", ".webm", ".ogg", ".mov"]
        .iter()
        .any(|extension| path.ends_with(extension))
}

fn split_table_row(line: &str) -> Vec<String> {
    let mut cells = Vec::new();
    let mut cell = String::new();
    let mut code_ticks = 0;
    let mut value = line.trim();
    if let Some(stripped) = value.strip_prefix('|') {
        value = stripped;
    }
    if value.ends_with('|') {
        let backslashes = value[..value.len() - 1]
            .chars()
            .rev()
            .take_while(|character| *character == '\\')
            .count();
        if backslashes % 2 == 0 {
            value = &value[..value.len() - 1];
        }
    }

    let characters: Vec<char> = value.chars().collect();
    let mut index = 0;
    while index < characters.len() {
        let character = characters[index];
        if character == '\\' && characters.get(index + 1) == Some(&'|') {
            cell.push('|');
            index += 2;
            continue;
        }
        if character == '`' {
            let start = index;
            while characters.get(index) == Some(&'`') {
                index += 1;
            }
            let ticks = index - start;
            code_ticks = if code_ticks == 0 || code_ticks == ticks {
                if code_ticks == 0 { ticks } else { 0 }
            } else {
                code_ticks
            };
            cell.extend(characters[start..index].iter());
            continue;
        }
        if character == '|' && code_ticks == 0 {
            cells.push(std::mem::take(&mut cell));
            index += 1;
            continue;
        }
        cell.push(character);
        index += 1;
    }
    cells.push(cell);
    cells
}

fn is_table_delimiter(line: &str, column_count: usize) -> bool {
    let cells = split_table_row(line);
    cells.len() == column_count
        && cells
            .iter()
            .all(|cell| patterns().table_delimiter.is_match(cell))
}

fn is_horizontal_rule(line: &str) -> bool {
    let trimmed = line.trim();
    ['-', '*', '_'].iter().any(|mark| {
        let mut count = 0;
        for character in trimmed.chars() {
            if character == *mark {
                count += 1;
            } else if !character.is_whitespace() {
                return false;
            }
        }
        count >= 3
    })
}

fn slug(value: &str) -> String {
    let mut output = String::new();
    let mut separator = false;
    for character in value.to_lowercase().chars() {
        if character.is_ascii_alphanumeric() || ('\u{4e00}'..='\u{9fff}').contains(&character) {
            output.push(character);
            separator = false;
        } else if !output.is_empty() && !separator {
            output.push('-');
            separator = true;
        }
    }
    if output.ends_with('-') {
        output.pop();
    }
    output
}

fn escape_html(value: &str) -> String {
    value
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&#39;")
}

fn add_external_link_attributes(html: &str) -> String {
    patterns()
        .external_link
        .replace_all(
            html,
            r#"<a href="$1" target="_blank" rel="noopener noreferrer">"#,
        )
        .into_owned()
}

#[cfg(test)]
mod codex_image_tests {
    use super::render;

    #[test]
    fn keeps_ordered_numbering_after_indented_bullets() {
        let html = render(concat!(
            "1. 交互方式\n2. B 扫\n    • 按间距\n    • 按数量\n",
            "3. C 扫\n4. 导出\n5. 其他\n    • 路径"
        ));
        assert_eq!(
            html,
            concat!(
                "<ol><li>交互方式</li><li>B 扫<ul><li>按间距</li><li>按数量</li></ul></li>",
                "<li>C 扫</li><li>导出</li><li>其他<ul><li>路径</li></ul></li></ol>"
            )
        );
    }

    #[test]
    fn closes_multiple_nested_levels_before_a_sibling() {
        assert_eq!(
            render("- A\n\t- B\n\t\t1. C\n- D\n1. E"),
            "<ul><li>A<ul><li>B<ol><li>C</li></ol></li></ul></li><li>D</li></ul><ol><li>E</li></ol>"
        );
    }

    #[test]
    fn renders_unicode_bullets_as_list_items() {
        assert_eq!(
            render("• A\n● B\n○ C\n▪ D\n◦ E"),
            "<ul><li>A</li><li>B</li><li>C</li><li>D</li><li>E</li></ul>"
        );
    }

    #[test]
    fn preserves_literal_bullets_in_text_and_code() {
        assert_eq!(render("•A • B"), "<p>•A • B</p>");
        let html = render("```text\n• A\n```");
        assert!(html.contains("• A"));
        assert!(!html.contains("<li>"));
    }

    #[test]
    fn renders_codex_image_and_preserves_fenced_code() {
        let input = "<image name=[Image #1] path=\"C:\\Temp\\cat.png\">\n\n[??]\n\n</image>\n\n```text\n<image name=[Image #1] path=\"C:\\Temp\\cat.png\">\n```";
        let html = render(input);
        assert!(html.contains("<img src=\"C:\\Temp\\cat.png\" alt=\"[Image #1]\">"));
        assert!(!html.contains("[??]"));
        assert!(html.contains("&lt;image name="));
    }

    #[test]
    fn rejects_unsafe_and_unclosed_images() {
        assert!(!render("<image name=x path=\"javascript:alert(1)\">\n</image>").contains("<img"));
        assert!(!render("<image name=x path=\"cat.png\">").contains("<img"));
    }
}
