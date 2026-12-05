mod markdown_link_tests {
    use crate::core::{db, fs};
    use std::path::Path;

    fn collect(source: &Path, content: &str) -> Vec<(String, String)> {
        fs::collect_links(source, content)
            .unwrap()
            .into_iter()
            .map(|(path, anchor)| (path.replace('\\', "/"), anchor))
            .collect()
    }

    #[test]
    fn collects_relative_markdown_files_alongside_wiki_links() {
        let source = Path::new("/project/README.md");
        let links = collect(
            source,
            "[官网维护](docs/development/website.md) [[other]] [许可](LICENSE)",
        );
        let expected = [
            "/project/other.md",
            "/project/docs/development/website.md",
            "/project/LICENSE",
        ]
        .map(|path| {
            (
                Path::new(path).to_string_lossy().into_owned(),
                String::new(),
            )
        });
        assert_eq!(links, expected);
    }

    #[test]
    fn resolves_parent_paths_fragments_titles_and_encoded_filenames() {
        let links = collect(
            Path::new("/project/docs/source.md"),
            "[标题](../guide%20one.md?view=1#%E6%A0%87%E9%A2%98 \"说明\") \
             [括号](../guide(v2).md) [空格](<../guide two.md>) [本页](#local)",
        );
        let expected = [
            ("/project/guide one.md", "标题"),
            ("/project/guide(v2).md", ""),
            ("/project/guide two.md", ""),
            ("/project/docs/source.md", "local"),
        ]
        .map(|(path, anchor)| {
            (
                Path::new(path).to_string_lossy().into_owned(),
                anchor.into(),
            )
        });
        assert_eq!(links, expected);
    }

    #[test]
    fn ignores_external_links_images_and_code_examples() {
        let links = collect(
            Path::new("/project/source.md"),
            r#"[网站](https://example.com/docs.md)
[邮件](mailto:user@example.com)
[其他协议](custom:document.md)
[协议相对](//example.com/file.md)
![图片](image.png)
`[内联示例](inline.md)`
`[[内联双链]]`
````md
```
[围栏示例](fenced.md)
[[围栏双链|示例]]
````
    [缩进示例](indented.md)
    [[缩进双链]]

\[转义示例](escaped.md)
[空链接]()
[实际文件](real.md)
"#,
        );
        assert_eq!(
            links,
            vec![(
                Path::new("/project/real.md").to_string_lossy().into_owned(),
                String::new()
            )]
        );
    }

    #[test]
    fn tree_nodes_share_preview_links_with_the_workspace_index() {
        let root = tempfile::tempdir().unwrap();
        let folder = root.path().join("功能树");
        std::fs::create_dir(&folder).unwrap();
        let source = folder.join("编辑区.TREE");
        let target = root.path().join("EditorTabs.tsx");
        let content = "\u{feff}编辑区\r\n\r\n      打开 [标签栏](../EditorTabs.tsx) [状态](../workspaceStore.ts#tabs) [[同级|笔记]]";
        std::fs::write(&source, content).unwrap();

        let preview = serde_json::to_value(fs::tree_file_links(&source, content)).unwrap();
        assert_eq!(preview[0]["line"], 3);
        assert_eq!(preview[0]["title"], "打开 标签栏 状态 笔记");
        assert_eq!(preview[0]["files"][0]["label"], "标签栏");
        assert_eq!(preview[0]["files"][1]["anchor"], "tabs");
        assert_eq!(preview[0]["files"].as_array().unwrap().len(), 3);

        let conn = rusqlite::Connection::open_in_memory().unwrap();
        conn.execute_batch("CREATE TABLE file_meta(path TEXT UNIQUE, logical_type TEXT, tags TEXT, last_modified INTEGER);
            CREATE TABLE links(source_path TEXT, target_path TEXT, anchor TEXT);").unwrap();
        let files = fs::collect_workspace_metadata(root.path()).unwrap();
        fs::apply_workspace_metadata(&files, &conn).unwrap();
        assert_eq!(db::get_links(&conn, source.to_str().unwrap(), false).unwrap().len(), 3);
        assert_eq!(
            db::get_links(&conn, target.to_str().unwrap(), true).unwrap(),
            vec![(source.to_string_lossy().replace('\\', "/"), String::new())]
        );
    }

    #[test]
    fn index_refresh_adds_forward_and_backlinks_and_removes_deleted_links() {
        let root = tempfile::tempdir().unwrap();
        let source = root.path().join("README.md");
        let target = root.path().join("docs/development/website.md");
        std::fs::write(&source, "[官网维护](docs/development/website.md)").unwrap();
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        conn.execute_batch("CREATE TABLE file_meta(path TEXT UNIQUE, logical_type TEXT, tags TEXT, last_modified INTEGER);
            CREATE TABLE links(source_path TEXT, target_path TEXT, anchor TEXT);").unwrap();
        let files = fs::collect_workspace_metadata(root.path()).unwrap();
        fs::apply_workspace_metadata(&files, &conn).unwrap();
        // 模拟旧版已索引但未识别 Markdown 链接，文件修改时间保持不变。
        db::replace_links(&conn, source.to_str().unwrap(), &[]).unwrap();
        fs::apply_workspace_metadata(&files, &conn).unwrap();
        assert_eq!(
            db::get_links(&conn, source.to_str().unwrap(), false).unwrap(),
            vec![(target.to_string_lossy().replace('\\', "/"), String::new())]
        );
        assert_eq!(
            db::get_links(&conn, target.to_str().unwrap(), true).unwrap(),
            vec![(source.to_string_lossy().replace('\\', "/"), String::new())]
        );
        std::fs::write(&source, "链接已删除").unwrap();
        let files = fs::collect_workspace_metadata(root.path()).unwrap();
        fs::apply_workspace_metadata(&files, &conn).unwrap();
        assert!(
            db::get_links(&conn, source.to_str().unwrap(), false)
                .unwrap()
                .is_empty()
        );
        assert!(
            db::get_links(&conn, target.to_str().unwrap(), true)
                .unwrap()
                .is_empty()
        );
    }
}
