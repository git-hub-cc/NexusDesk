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
fn retains_common_raw_html_headings_and_emphasis_tags() {
    let html = render(
        "<h2 id=\"section\">Section</h2>\n\n<h3>Details</h3>\n\n<p><b>Bold</b> and <i>italic</i>, <s>struck</s>, <code>code</code>.</p>",
    );
    assert!(html.contains("<h2 id=\"section\">Section</h2>"));
    assert!(html.contains("<h3>Details</h3>"));
    assert!(html.contains("<b>Bold</b> and <i>italic</i>, <s>struck</s>, <code>code</code>.</p>"));
}

#[test]
fn renders_safe_raw_html_images_and_rejects_unsafe_attributes() {
    let html = render(
        "<img src=\"https://example.com/image.png?width=180&amp;height=90\" alt=\"Sponsor\" width=\"180\" height=\"90\" onerror=\"alert(1)\" style=\"display:none\">\n\n<img src=\"javascript:alert(1)\" alt=\"unsafe\">\n\n<img alt=\"missing source\">",
    );
    assert!(html.contains(
        "<img src=\"https://example.com/image.png?width=180&amp;height=90\" alt=\"Sponsor\" width=\"180\" height=\"90\">"
    ));
    assert!(!html.contains("onerror"));
    assert!(!html.contains("style="));
    assert!(!html.contains("javascript:"));
    assert!(!html.contains("missing source"));
}

#[test]
fn makes_external_links_open_safely_and_preserves_video_previews() {
    let html = render("[site](https://example.com)\n\n![clip](movie.mp4 \"Trailer\")");
    assert!(
        html.contains("href=\"https://example.com\" target=\"_blank\" rel=\"noopener noreferrer\"")
    );
    assert!(html.contains(
        "<video controls preload=\"metadata\" src=\"movie.mp4\" title=\"Trailer\">clip</video>"
    ));
}
