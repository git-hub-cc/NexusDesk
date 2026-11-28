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
    assert!(
        profile_key(Some(&cwd))
            .unwrap()
            .bytes()
            .all(|letter| letter.is_ascii_lowercase())
    );
}

#[test]
fn profile_names_keep_only_lowercase_ascii_letters() {
    assert_eq!(
        profile_name(r"\\?\C:\Users\User\Desktop\NexusDesk-123_项目").unwrap(),
        "cusersuserdesktopnexusdesk"
    );
    assert!(profile_name("/项目/123-_").is_err());
    assert!(profile_name("/Launcher").is_err());
}

#[test]
fn legacy_profile_data_survives_directory_migration() {
    let root = tempfile::tempdir().unwrap();
    let project = tempfile::tempdir().unwrap();
    let path = std::fs::canonicalize(project.path()).unwrap();
    let legacy = root.path().join(legacy_profile_key(&path));
    std::fs::create_dir_all(legacy.join("browser")).unwrap();
    std::fs::write(legacy.join(".instance.lock"), "").unwrap();
    std::fs::write(legacy.join("browser/data"), "saved browser data").unwrap();
    let profile = allocate(root.path(), Some(project.path())).unwrap();
    assert_eq!(
        profile.directory,
        root.path().join(profile_key(Some(project.path())).unwrap())
    );
    assert!(!legacy.exists());
    assert_eq!(
        std::fs::read_to_string(profile.directory.join("browser/data")).unwrap(),
        "saved browser data"
    );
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
