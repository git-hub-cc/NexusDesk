use std::sync::OnceLock;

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
        safe_tag: Regex::new(r"(?i)&lt;(\/?)((?:table|thead|tbody|tfoot|tr|th|td|p|div|span|a|br|hr|strong|em|details|del|summary|u|kbd|sub|sup))(.*?)&gt;").unwrap(),
        safe_attribute: Regex::new(r"(?i)\s+(id|name|class|title|href)=(?:&quot;([^&]*)&quot;|&#39;([^&]*)&#39;|([^\s>]+))").unwrap(),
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
        list_item: Regex::new(r"^\s*([-+*]|\d+[.)])\s+(.+)$").unwrap(),
        task_item: Regex::new(r"^\[([ xX])\]\s+(.*)$").unwrap(),
        table_delimiter: Regex::new(r"^\s*:?-{3,}:?\s*$").unwrap(),
        external_link: Regex::new(r#"<a href="((?:https?://|mailto:)[^"]*)">"#).unwrap(),
    })
}

fn render(markdown: &str) -> String {
    let normalized = markdown.replace("\r\n", "\n").replace('\r', "\n");
    let lines: Vec<&str> = normalized.split('\n').collect();
    let mut output = Vec::new();
    let mut paragraph = Vec::new();
    let mut list: Option<(String, Vec<String>)> = None;
    let mut quote = Vec::new();
    let mut code: Option<(String, Vec<String>)> = None;
    let mut table: Option<Vec<Vec<String>>> = None;
    let mut skip_table_delimiter = false;

    for (index, line) in lines.iter().enumerate() {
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
            flush_paragraph(&mut output, &mut paragraph);
            flush_list(&mut output, &mut list);
            flush_quote(&mut output, &mut quote);
            flush_table(&mut output, &mut table);
            code = Some((fence[1].to_string(), Vec::new()));
            continue;
        }

        if line.trim().is_empty() {
            flush_paragraph(&mut output, &mut paragraph);
            flush_list(&mut output, &mut list);
            flush_quote(&mut output, &mut quote);
            flush_table(&mut output, &mut table);
            continue;
        }

        if let Some(heading) = patterns().heading.captures(line) {
            flush_paragraph(&mut output, &mut paragraph);
            flush_list(&mut output, &mut list);
            flush_quote(&mut output, &mut quote);
            flush_table(&mut output, &mut table);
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
            flush_paragraph(&mut output, &mut paragraph);
            flush_list(&mut output, &mut list);
            flush_quote(&mut output, &mut quote);
            flush_table(&mut output, &mut table);
            output.push("<hr>".to_string());
            continue;
        }

        if let Some(quote_line) = patterns().quote.captures(line) {
            flush_paragraph(&mut output, &mut paragraph);
            flush_list(&mut output, &mut list);
            flush_table(&mut output, &mut table);
            quote.push(quote_line[1].to_string());
            continue;
        }
        flush_quote(&mut output, &mut quote);

        if let Some(item) = patterns().list_item.captures(line) {
            flush_paragraph(&mut output, &mut paragraph);
            flush_quote(&mut output, &mut quote);
            flush_table(&mut output, &mut table);
            let list_type = if item[1]
                .chars()
                .next()
                .is_some_and(|character| character.is_ascii_digit())
            {
                "ol"
            } else {
                "ul"
            };
            if list.as_ref().is_some_and(|(kind, _)| kind != list_type) {
                flush_list(&mut output, &mut list);
            }
            let current = list.get_or_insert_with(|| (list_type.to_string(), Vec::new()));
            let body = &item[2];
            let list_item = if let Some(task) = patterns().task_item.captures(body) {
                let checked = task[1].to_ascii_lowercase() == "x";
                format!(
                    "<li><input type=\"checkbox\" disabled{}> {}</li>",
                    if checked { " checked" } else { "" },
                    inline(&task[2])
                )
            } else {
                format!("<li>{}</li>", inline(body))
            };
            current.1.push(list_item);
            continue;
        }
        if list.is_some() {
            flush_list(&mut output, &mut list);
        }

        if table.is_none()
            && line.contains('|')
            && lines
                .get(index + 1)
                .is_some_and(|next| is_table_delimiter(next, split_table_row(line).len()))
        {
            flush_paragraph(&mut output, &mut paragraph);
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
            flush_table(&mut output, &mut table);
        }

        paragraph.push(line.trim().to_string());
    }

    flush_code(&mut output, &mut code);
    flush_paragraph(&mut output, &mut paragraph);
    flush_list(&mut output, &mut list);
    flush_quote(&mut output, &mut quote);
    flush_table(&mut output, &mut table);
    let html = output.join("");
    add_external_link_attributes(&html)
}

fn flush_paragraph(output: &mut Vec<String>, paragraph: &mut Vec<String>) {
    if !paragraph.is_empty() {
        output.push(format!("<p>{}</p>", inline(&paragraph.join(" "))));
        paragraph.clear();
    }
}

fn flush_list(output: &mut Vec<String>, list: &mut Option<(String, Vec<String>)>) {
    if let Some((kind, items)) = list.take() {
        output.push(format!("<{kind}>{}</{kind}>", items.join("")));
    }
}

fn flush_quote(output: &mut Vec<String>, quote: &mut Vec<String>) {
    if !quote.is_empty() {
        let contents = quote
            .iter()
            .map(|line| format!("<p>{}</p>", inline(line)))
            .collect::<String>();
        output.push(format!("<blockquote>{contents}</blockquote>"));
        quote.clear();
    }
}

fn flush_table(output: &mut Vec<String>, table: &mut Option<Vec<Vec<String>>>) {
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

fn inline(value: &str) -> String {
    let mut text = escape_html(value);
    let mut tokens = Vec::new();

    text = patterns()
        .image
        .replace_all(&text, |captures: &Captures<'_>| {
            let alt = captures[1].to_string();
            let src = safe_url(&captures[2], true);
            let title = capture_title(&captures);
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
            let label = captures[1].to_string();
            let href = safe_url(&captures[2], false);
            let title = capture_title(&captures);
            let Some(href) = href else {
                return label;
            };
            let external = starts_with_any(&href, &["http:", "https:", "mailto:"]);
            let target = if external {
                " target=\"_blank\" rel=\"noopener noreferrer\""
            } else {
                ""
            };
            let title_attr = if title.is_empty() {
                String::new()
            } else {
                format!(" title=\"{}\"", escape_html(title))
            };
            hold_token(
                &mut tokens,
                format!(
                    "<a href=\"{}\"{target}{title_attr}>{label}</a>",
                    escape_html(&href)
                ),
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
            let mut attributes = String::new();
            for attribute in patterns().safe_attribute.captures_iter(raw_attributes) {
                let name = attribute[1].to_ascii_lowercase();
                let attr_value = attribute
                    .get(2)
                    .or_else(|| attribute.get(3))
                    .or_else(|| attribute.get(4))
                    .map(|capture| capture.as_str())
                    .unwrap_or("");
                if (name == "href" && safe_url(attr_value, false).is_none())
                    || attr_value
                        .chars()
                        .any(|character| matches!(character, '<' | '>'))
                {
                    continue;
                }
                attributes.push_str(&format!(" {name}=\"{}\"", escape_html(attr_value)));
            }
            format!("<{slash}{tag}{attributes}>")
        })
        .into_owned()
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
mod tests {
    use super::render;

    #[test]
    fn renders_tables_with_pipes_inside_code_spans() {
        let html = render(
            "Text with a | separator and `x|y` code.\n\n| 场景 | 避免使用 | 要求使用 |\n| --- | --- | --- |\n| PowerShell | `&&`、`||` | 分开执行 |",
        );
        assert!(html.contains("<p>Text with a | separator and <code>x|y</code> code.</p>"));
        assert_eq!(html.matches("<th>").count(), 3);
        assert_eq!(html.matches("<td>").count(), 3);
        assert!(html.contains("<code>&amp;&amp;</code>、<code>||</code>"));
    }

    #[test]
    fn preserves_escaped_pipes_at_the_end_of_table_rows_without_outer_pipes() {
        let html = render("left | right\n--- | ---\na | b\\|");
        assert!(html.contains("<td>b|</td>"));
    }

    #[test]
    fn renders_headings_tasks_and_basic_code_highlighting() {
        let html =
            render("# Hello, 世界!\n\n- [x] done\n- [ ] pending\n\n```js\nconst answer = 42;\n```");
        assert!(html.contains("id=\"user-content-hello-世界\""));
        assert!(html.contains("<input type=\"checkbox\" disabled checked>"));
        assert!(html.contains("class=\"language-js hljs\""));
        assert!(html.contains("class=\"hljs-keyword\">const</span>"));
        assert!(html.contains("class=\"hljs-number\">42</span>"));
    }

    #[test]
    fn escapes_unsafe_html_and_rejects_unsafe_urls() {
        let html = render(
            "<script>alert(1)</script><img src=\"data:text/html;base64,xxx\" onerror=\"alert(1)\"><a href=\"javascript:alert(1)\">bad</a>\n\n![](data:image/svg+xml;base64,xxx)",
        );
        assert!(!html.contains("<script"));
        assert!(!html.contains("<img src="));
        assert!(!html.contains("<a href=\"javascript:"));
        assert!(!html.contains("data:image/svg+xml"));
        assert!(html.contains("<a>bad</a>"));
    }

    #[test]
    fn retains_safe_raw_html_and_embedded_raster_images() {
        let html = render(
            "<a name=\"bookmark\"></a>\n\n<details><summary>更多</summary><p>正文</p></details>\n\n<table><tbody><tr><td><p>正文</p></td></tr></tbody></table>\n\n![](data:image/png;base64,aGVsbG8=)",
        );
        assert!(html.contains("name=\"bookmark\""));
        assert!(html.contains("<details><summary>更多</summary><p>正文</p></details>"));
        assert!(html.contains("<table><tbody><tr><td><p>正文</p></td></tr></tbody></table>"));
        assert!(html.contains("src=\"data:image/png;base64,aGVsbG8=\""));
    }

    #[test]
    fn makes_external_links_open_safely_and_preserves_video_previews() {
        let html = render("[site](https://example.com)\n\n![clip](movie.mp4 \"Trailer\")");
        assert!(html.contains(
            "href=\"https://example.com\" target=\"_blank\" rel=\"noopener noreferrer\""
        ));
        assert!(html.contains(
            "<video controls preload=\"metadata\" src=\"movie.mp4\" title=\"Trailer\">clip</video>"
        ));
    }
}
