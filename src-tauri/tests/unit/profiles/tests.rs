use super::*;
#[test]
fn stable_paths_are_isolated_and_aliases_resolve() {
    let root = std::env::temp_dir();
    let cwd = std::env::current_dir().unwrap();
    assert_eq!(
        profile_key(Some(&cwd)).unwrap(),
        profile_key(Some(&cwd.join("."))).unwrap()
    );
    assert_ne!(
        profile_key(Some(&cwd)).unwrap(),
        profile_key(Some(&root)).unwrap()
    );
    assert_ne!(profile_key(Some(&cwd)).unwrap(), profile_key(None).unwrap());
}

#[test]
fn project_profile_directories_preserve_names_and_isolate_same_named_projects() {
    let root = tempfile::tempdir().unwrap();
    let profiles = root.path().join("profiles");
    let mut directories = std::collections::HashSet::new();
    for (parent, name) in [("a", "app1"), ("a", "app2"), ("a", "项目"), ("b", "项目")] {
        let path = root.path().join(parent).join(name);
        std::fs::create_dir_all(&path).unwrap();
        let profile = allocate(&profiles, Some(&path)).unwrap();
        let directory = profile.directory.file_name().unwrap().to_str().unwrap();
        let hash = profile_key(Some(&path)).unwrap();
        assert_eq!(directory, format!("{name}-{}", &hash[..32]));
        assert!(directories.insert(profile.directory.clone()));
    }
}

#[test]
fn simultaneous_instances_never_share_a_profile() {
    let root = std::env::temp_dir().join(format!("nexusdesk-profile-test-{}", std::process::id()));
    let first = allocate(&root, None).unwrap();
    let second = allocate(&root, None).unwrap();
    assert_ne!(first.directory, second.directory);
    let stable = first.directory.clone();
    drop(first);
    let next = allocate(&root, None).unwrap();
    assert_eq!(next.directory, stable);
    drop(next);
    drop(second);
    std::fs::remove_dir_all(root).unwrap();
}
