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
            None,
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
fn partial_paths_rank_before_content_and_open_at_file_level() {
    let root = tempfile::tempdir().unwrap();
    let folder = root.path().join("src/components/search");
    let target = folder.join("SearchEverywhere.tsx");
    let query = "components/search/sear";
    std::fs::create_dir_all(&folder).unwrap();
    std::fs::write(&target, query).unwrap();
    std::fs::write(root.path().join("a-reference.md"), query).unwrap();

    let cancelled = AtomicBool::new(false);
    let options = SearchOptions::default();
    let results = search(root.path(), Some(root.path()), query, &options, &cancelled).unwrap();
    assert_eq!(results.len(), 2);
    assert_eq!(results[0].title, "SearchEverywhere.tsx");
    assert_eq!(results[0].match_start, None);
    assert_eq!(results[0].match_end, None);
    assert_eq!(results[1].title, "a-reference.md");
    assert_eq!(results[1].match_start, Some(0));

    for scope in [&folder, &target] {
        let results = search(scope, Some(root.path()), query, &options, &cancelled).unwrap();
        assert_eq!(results.len(), 1);
        assert_eq!(results[0].title, "SearchEverywhere.tsx");
        assert_eq!(
            results[0].relative_path,
            "src/components/search/SearchEverywhere.tsx"
        );
        assert_eq!(results[0].path_match_range, Some([4, 4 + query.len()]));
        assert_eq!(results[0].match_start, None);
    }
    let case_sensitive = SearchOptions {
        case_sensitive: true,
        ..options
    };
    let results = search(
        root.path(),
        Some(root.path()),
        query,
        &case_sensitive,
        &cancelled,
    )
    .unwrap();
    assert!(results.iter().all(|result| result.match_start.is_some()));
}

#[test]
fn project_ancestors_do_not_displace_content_matches() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("clients/acme/project");
    std::fs::create_dir_all(&root).unwrap();
    for index in 0..55 {
        std::fs::write(root.join(format!("a-{index:02}.md")), "unrelated").unwrap();
    }
    std::fs::write(root.join("z-reference.md"), "find clients/acme here").unwrap();

    let results = search(
        &root,
        Some(&root),
        "clients/acme",
        &SearchOptions::default(),
        &AtomicBool::new(false),
    )
    .unwrap();
    assert_eq!(results.len(), 1);
    assert_eq!(results[0].title, "z-reference.md");
    assert_eq!(results[0].match_start, Some(5));
}

#[test]
fn external_scopes_match_relative_paths_and_explicit_absolute_paths() {
    let temp = tempfile::tempdir().unwrap();
    let project = temp.path().join("project");
    let scope = temp.path().join("external/library");
    let folder = scope.join("docs");
    let file = folder.join("guide.md");
    std::fs::create_dir_all(&project).unwrap();
    std::fs::create_dir_all(&folder).unwrap();
    std::fs::write(&file, "").unwrap();
    let options = SearchOptions::default();
    let cancelled = AtomicBool::new(false);
    let find = |scope: &Path, query: &str| {
        search(scope, Some(&project), query, &options, &cancelled).unwrap()
    };

    assert!(find(&scope, "external/library").is_empty());
    let results = find(&scope, "docs/guide");
    assert_eq!(results.len(), 1);
    assert_eq!(results[0].relative_path, "docs/guide.md");
    assert!(find(&file, "docs/guide").is_empty());
    assert_eq!(find(&file, "guide.md")[0].relative_path, "guide.md");

    let absolute = super::super::fs::transfer_path(&file).replace(std::path::MAIN_SEPARATOR, "/");
    let results = find(&scope, &absolute);
    assert_eq!(results.len(), 1);
    assert_eq!(results[0].relative_path, absolute);
    assert_eq!(
        results[0].path_match_range,
        Some([0, absolute.encode_utf16().count()])
    );
    #[cfg(windows)]
    assert_eq!(
        find(&scope, &file.to_string_lossy())[0].relative_path,
        absolute
    );
}

#[test]
fn path_matching_uses_search_options_and_reports_utf16_highlight() {
    let root = tempfile::tempdir().unwrap();
    let folder = root.path().join("😀/src");
    std::fs::create_dir_all(&folder).unwrap();
    std::fs::write(folder.join("foo.tsx"), "").unwrap();
    std::fs::write(folder.join("file[1].txt"), "").unwrap();
    let cancelled = AtomicBool::new(false);
    let find = |query, options: &SearchOptions| {
        search(root.path(), Some(root.path()), query, options, &cancelled).unwrap()
    };
    let whole_word = SearchOptions {
        whole_word: true,
        ..Default::default()
    };
    assert!(find("src/foo.ts", &whole_word).is_empty());
    assert_eq!(find("src/foo.tsx", &whole_word)[0].title, "foo.tsx");

    let regex = SearchOptions {
        regex: true,
        ..Default::default()
    };
    assert!(find(r"src/file[1].txt", &regex).is_empty());
    let results = find(r"src/file\[1\]\.txt", &regex);
    assert_eq!(results.len(), 1);
    assert_eq!(results[0].relative_path, "😀/src/file[1].txt");
    assert_eq!(results[0].path_match_range, Some([3, 18]));
}

#[test]
fn zero_width_path_matches_do_not_displace_content_matches() {
    let root = tempfile::tempdir().unwrap();
    let folder = root.path().join("a-folder");
    std::fs::create_dir(&folder).unwrap();
    for index in 0..55 {
        let name = char::from_u32(0x4e00 + index).unwrap().to_string();
        std::fs::write(folder.join(name), "A B C").unwrap();
    }
    std::fs::write(root.path().join("z-link.md"), "A https://example.com").unwrap();
    let options = SearchOptions {
        regex: true,
        ..Default::default()
    };

    let results = search(
        root.path(),
        Some(root.path()),
        r"https?://\S+|\B",
        &options,
        &AtomicBool::new(false),
    )
    .unwrap();

    assert_eq!(results.len(), 1);
    assert_eq!(results[0].title, "z-link.md");
    assert_eq!(results[0].path_match_range, None);
    assert_eq!(results[0].match_start, Some(2));
    assert_eq!(results[0].match_end, Some(21));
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
    let results = search(&root, None, "02code.md", &options, &AtomicBool::new(false)).unwrap();
    assert_eq!(results.len(), 1);
    assert_eq!(results[0].title, "02code.md");
    assert!(results[0].snippet.is_empty());
    assert_eq!(
        search(&root, None, "needle", &options, &AtomicBool::new(false))
            .unwrap()
            .len(),
        2
    );
    std::fs::write(root.join(".gitignore"), "*.md\nnested/\n").unwrap();
    assert!(
        search(&root, None, "needle", &options, &AtomicBool::new(false))
            .unwrap()
            .is_empty()
    );
    let include_ignored = SearchOptions {
        extensions: options.extensions.clone(),
        include_ignored: true,
        ..Default::default()
    };
    assert_eq!(
        search(
            &root,
            None,
            "needle",
            &include_ignored,
            &AtomicBool::new(false)
        )
        .unwrap()
        .len(),
        4
    );
    assert!(
        search(&root, None, "needle", &options, &AtomicBool::new(true))
            .unwrap()
            .is_empty()
    );
    std::fs::remove_dir_all(root).unwrap();
}
