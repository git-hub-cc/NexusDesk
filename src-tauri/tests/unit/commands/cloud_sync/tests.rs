use super::*;

#[test]
fn rejects_invalid_repository_and_file_targets() {
    for repo in ["../repo", "owner/../repo", "owner/repo?token=x", "owner/"] {
        assert!(repository_url("github", repo).is_err());
    }
    assert!(file_url("github", "owner/repo", "../auth.json").is_err());
    assert_eq!(
        repository_url("gitlab", "owner/repo").unwrap(),
        "https://gitlab.com/api/v4/projects/owner%2Frepo"
    );
    assert!(private("github", &json!({"private":false})).is_err());
    assert!(private("gitlab", &json!({"visibility":"public"})).is_err());
    assert!(private("gitee", &json!({"private":true})).is_ok());
}

#[test]
fn logical_deletions_survive_stale_devices_and_explicit_recreation() {
    let old = json!({"folders":["notes"],"entries":[{"path":"C:/project/a.md","category":"notes","kind":"reference"}]});
    let empty = json!({"folders":[],"entries":[]});
    let deleted = cloud_merge("logical".into(), empty.clone(), old.clone(), old.clone()).unwrap();
    assert_eq!(deleted["deletedFolders"], json!(["notes"]));
    let stale = cloud_merge("logical".into(), old.clone(), deleted.clone(), old.clone()).unwrap();
    assert_eq!(stale["folders"], json!([]));
    assert_eq!(stale["entries"], json!([]));
    let recreated = cloud_merge("logical".into(), old, deleted, empty).unwrap();
    assert_eq!(recreated["folders"], json!(["notes"]));
    assert_eq!(recreated["entries"].as_array().unwrap().len(), 1);
}

#[test]
fn windows_entry_keys_and_legacy_tombstones_are_normalized() {
    assert_eq!(
        logical_path(r"\\?\UNC\Server\Share\A.md"),
        "//server/share/a.md"
    );
    let local = json!({"folders":["notes"],"entries":[{"path":"C:/PROJECT/A.md","category":"notes","kind":"reference"}]});
    let remote = json!({"folders":["notes"],"entries":[],"deletedEntries":[json!(["reference","c:\\project\\a.md","notes"]).to_string()]});
    let merged = cloud_merge("logical".into(), local, remote, Value::Null).unwrap();
    assert_eq!(merged["entries"], json!([]));
}

#[test]
fn graph_ignores_legacy_colors_and_removes_orphaned_files() {
    let baseline = json!({"categories":[{"name":"Notes","color":"red"}],"files":[]});
    let remote = json!({"categories":[{"name":"Notes","color":"blue"}],"files":[{"category":"Notes","path":"notes/map.tree"},{"category":"Missing","path":"a.md"}]});
    let result = cloud_merge("graph".into(), baseline.clone(), remote, baseline).unwrap();
    assert_eq!(result["categories"], json!([{"name":"Notes"}]));
    assert_eq!(
        result["files"],
        json!([{"category":"Notes","path":"notes/map.tree"}])
    );
    assert!(
        cloud_merge(
            "logical".into(),
            json!({"folders":[],"entries":[]}),
            json!({"folders":[]}),
            Value::Null
        )
        .is_err()
    );
}

#[test]
fn graph_deletions_match_absolute_windows_paths_across_devices() {
    let local = json!({"categories":[{"name":"Notes"}],"files":[
        {"category":"Notes","path":"C:/Project/A.tree"},
        {"category":"Notes","path":"D:/Other/A.tree"}
    ]});
    let remote = json!({"categories":[{"name":"Notes"}],"files":[],
        "deletedFiles":[json!(["NOTES",r"C:\PROJECT\A.tree"]).to_string()]});
    let merged = cloud_merge("graph".into(), local, remote, Value::Null).unwrap();
    assert_eq!(
        merged["files"],
        json!([{"category":"Notes","path":"D:/Other/A.tree"}])
    );
    assert_eq!(
        merged["deletedFiles"],
        json!([json!(["notes","c:/project/a.tree"]).to_string()])
    );
}

#[test]
fn navigation_merge_keeps_local_edits_and_deduplicates_urls() {
    let local = json!({"categories":[{"categoryId":"custom-user-sites","categoryName":"我的导航","sites":[{"id":"1","title":"本地","url":"https://EXAMPLE.com"}]}]});
    let remote = json!({"categories":[{"categoryId":"custom-user-sites","categoryName":"旧名称","sites":[{"id":"2","title":"远端","url":"https://example.com"},{"id":"3","title":"其他","url":"https://other.com"}]}]});
    let result = cloud_merge("navigation".into(), local, remote, Value::Null).unwrap();
    assert_eq!(
        result["categories"][0]["sites"].as_array().unwrap().len(),
        2
    );
    assert_eq!(result["categories"][0]["sites"][0]["title"], "本地");
}
