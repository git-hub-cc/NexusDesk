use super::*;

#[test]
fn overlays_counts_reverse_and_removal() {
    let path = std::env::temp_dir().join(format!("nexus-graph-index-{}.tree", std::process::id()));
    std::fs::write(&path, "root\n  shared // note\n    leaf\n  shared").unwrap();
    let path = path.to_string_lossy().into_owned();
    let mut index = Index::default();
    index.update(&path, None).unwrap();
    assert_eq!(index.counts["shared"], 1);
    let reverse = index.reverse("shared");
    assert_eq!(reverse.source_line, 2);
    assert_eq!(reverse.children.len(), 3);
    assert_eq!(reverse.children[0].name, "root");
    assert_eq!(reverse.children[1].name, "leaf");
    assert_eq!(reverse.children[1].source_line, 3);
    assert_eq!(reverse.children[2].chain_id, Some(1));
    let overlay = "edited\n  shared".to_string();
    index.update(&path, Some(&overlay)).unwrap();
    assert!(!index.counts.contains_key("leaf"));
    assert_eq!(index.reverse("shared").children[0].name, "edited");
    index.update(&path, None).unwrap();
    assert_eq!(index.counts["leaf"], 1);
    index.remove(&path);
    assert!(index.counts.is_empty());
    std::fs::remove_file(path).unwrap();
}

#[test]
fn parser_preserves_lines_tabs_bom_and_comment_indentation() {
    let (nodes, names) = parse(
        "\u{feff}root\r\n\tchild // note\r\n// comment\n  sibling\n\n",
        "test",
    );
    assert_eq!(nodes.len(), 2);
    assert_eq!(nodes[0].children[0].comment.as_deref(), Some("note"));
    assert_eq!(nodes[1].source_line, 4);
    assert_eq!(names["child"], vec![vec![0, 0]]);
}
