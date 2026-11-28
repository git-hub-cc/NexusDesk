use super::*;

#[test]
fn snippets_prioritize_the_matching_line_and_limit_leading_context() {
    let pattern = matcher("needle", &SearchOptions::default()).unwrap();
    assert_eq!(
        matching_snippet("heading\r\n\r\n    needle follows\r\nnext", &pattern),
        "…    needle follows\r\nnext"
    );
    assert_eq!(
        matching_snippet(&format!("{}needle tail", "中".repeat(100)), &pattern),
        format!("…{}needle tail", "中".repeat(24))
    );
    assert_eq!(matching_snippet("no match", &pattern), "");
}

#[test]
fn snippets_keep_complete_matches_and_indicate_truncated_context() {
    let query = "中".repeat(256);
    let pattern = matcher(&query, &SearchOptions::default()).unwrap();
    assert_eq!(
        matching_snippet(&format!("before {query} after"), &pattern),
        format!("before {query}…")
    );
    let pattern = matcher("needle", &SearchOptions::default()).unwrap();
    let snippet = matching_snippet(&format!("needle{}", "😀".repeat(220)), &pattern);
    assert!(snippet.starts_with("needle"));
    assert!(snippet.ends_with('…'));
    assert_eq!(snippet.chars().count(), 201);
    assert_eq!(matching_snippet("needle", &pattern), "needle");
}

#[test]
fn match_offsets_follow_editor_line_endings_and_utf16() {
    let content = "first\r\n😀 needle";
    let matched = matcher("needle", &SearchOptions::default())
        .unwrap()
        .find(content)
        .unwrap();
    assert_eq!(
        editor_offset(content, matched.start()),
        "first\n😀 ".encode_utf16().count()
    );
    assert_eq!(
        editor_offset(content, matched.end()),
        "first\n😀 needle".encode_utf16().count()
    );
}

#[test]
fn matching_options() {
    let mut options = SearchOptions::default();
    assert!(matcher("a.b", &options).unwrap().is_match("A.B"));
    assert!(!matcher("a.b", &options).unwrap().is_match("axb"));
    options.case_sensitive = true;
    assert!(!matcher("abc", &options).unwrap().is_match("ABC"));
    options.regex = true;
    options.whole_word = true;
    let re = matcher("ab+", &options).unwrap();
    assert!(re.is_match("abb"));
    assert!(!re.is_match("cabba"));
    assert!(matcher("[", &options).is_err());
    assert!(
        matching_snippet(
            &format!("{}needle", "中".repeat(100)),
            &matcher("needle", &SearchOptions::default()).unwrap()
        )
        .contains("needle")
    );
}
#[test]
fn parallel_search_keeps_deterministic_top_50() {
    let root = std::env::temp_dir().join(format!(
        "nexusdesk-search-top50-{}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    std::fs::create_dir_all(&root).unwrap();
    // 逆序创建，确保发现顺序不会决定前 50 个结果。
    for i in (0..120).rev() {
        std::fs::write(root.join(format!("file-{i:03}.md")), "needle").unwrap();
    }
    for i in (0..10).rev() {
        std::fs::write(root.join(format!("needle-{i:03}.md")), "title match").unwrap();
    }
    let expected: Vec<String> = (0..10)
        .map(|i| format!("needle-{i:03}.md"))
        .chain((0..40).map(|i| format!("file-{i:03}.md")))
        .collect();
    for _ in 0..3 {
        let results = search(
            &root,
            "needle",
            &SearchOptions::default(),
            &AtomicBool::new(false),
        )
        .unwrap();
        assert_eq!(
            results
                .iter()
                .map(|r| r.relative_path.clone())
                .collect::<Vec<_>>(),
            expected
        );
        assert!(results[..10].iter().all(|r| r.score == 20.0));
        assert!(results[10..].iter().all(|r| r.score == 1.0));
    }
    std::fs::remove_dir_all(root).unwrap();
}

#[test]
fn ignores_filters_and_cancels() {
    let root = std::env::temp_dir().join(format!(
        "nexusdesk-search-{}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    std::fs::create_dir_all(root.join("nested")).unwrap();
    std::fs::create_dir_all(root.join(".git/info")).unwrap();
    for (name, content) in [
        (".gitignore", "ignored.*\n"),
        (".git/info/exclude", "/02code.md\n"),
        ("02code.md", ""),
        ("ignored.md", "needle"),
        ("keep.md", "needle"),
        ("keep.txt", "needle"),
        ("nested/.gitignore", "*\n!keep.md\n"),
        ("nested/drop.md", "needle"),
        ("nested/keep.md", "needle"),
    ] {
        std::fs::write(root.join(name), content).unwrap();
    }
    let options = SearchOptions {
        extensions: "*.md".into(),
        ..Default::default()
    };
    let results = search(&root, "02code.md", &options, &AtomicBool::new(false)).unwrap();
    assert_eq!(results.len(), 1);
    assert_eq!(results[0].title, "02code.md");
    assert!(results[0].snippet.is_empty());
    assert_eq!(
        search(&root, "needle", &options, &AtomicBool::new(false))
            .unwrap()
            .len(),
        2
    );
    std::fs::write(root.join(".gitignore"), "*.md\nnested/\n").unwrap();
    assert!(
        search(&root, "needle", &options, &AtomicBool::new(false))
            .unwrap()
            .is_empty()
    );
    let include_ignored = SearchOptions {
        extensions: options.extensions.clone(),
        include_ignored: true,
        ..Default::default()
    };
    assert_eq!(
        search(&root, "needle", &include_ignored, &AtomicBool::new(false))
            .unwrap()
            .len(),
        4
    );
    assert!(
        search(&root, "needle", &options, &AtomicBool::new(true))
            .unwrap()
            .is_empty()
    );
    std::fs::remove_dir_all(root).unwrap();
}
