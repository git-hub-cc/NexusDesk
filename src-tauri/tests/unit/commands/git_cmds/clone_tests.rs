use super::*;
use serde_json::json;

#[test]
fn cancelling_unknown_request_does_not_create_a_record() {
    let request_id = "unknown-clone-request".to_string();
    assert!(!cancel_git_clone(request_id.clone()));
    assert!(!clone_requests().lock().unwrap().contains_key(&request_id));
}

#[test]
fn finishing_request_observes_cancellation_and_rejects_late_cancels() {
    let request_id = "cancelled-clone-request".to_string();
    clone_requests()
        .lock()
        .unwrap()
        .insert(request_id.clone(), Arc::new(AtomicBool::new(false)));
    let request = CloneRequestGuard(Some(request_id.clone()));
    assert!(cancel_git_clone(request_id.clone()));
    assert!(request.finish());
    assert!(!cancel_git_clone(request_id.clone()));
    assert!(!clone_requests().lock().unwrap().contains_key(&request_id));
}

#[test]
fn failed_and_completed_requests_release_their_records() {
    for (request_id, completed) in [
        ("failed-clone-request", false),
        ("completed-clone-request", true),
    ] {
        clone_requests()
            .lock()
            .unwrap()
            .insert(request_id.to_string(), Arc::new(AtomicBool::new(false)));
        let request = CloneRequestGuard(Some(request_id.to_string()));
        if completed {
            assert!(!request.finish());
        } else {
            drop(request);
        }
        assert!(!cancel_git_clone(request_id.to_string()));
    }
}

#[test]
fn token_clone_requires_selected_https_host() {
    assert!(validate_clone_host("https://github.com/me/project.git", "github").is_ok());
    for url in [
        "http://github.com/me/project.git",
        "https://github.com.evil.test/project.git",
        "https://github.com@evil.test/project.git",
        "https://user:secret@github.com/me/project.git",
        "https://gitlab.com/me/project.git",
        "git@github.com:me/project.git",
    ] {
        assert!(validate_clone_host(url, "github").is_err(), "{url}");
    }
    assert!(validate_clone_host("https://github.com/me/project.git", "unknown").is_err());
}

#[test]
fn maps_github_and_gitlab_private_repositories() {
    let github = parse_repository("github", &json!({"name":"project", "full_name":"me/project", "clone_url":"https://github.com/me/project.git", "private":true})).unwrap();
    assert_eq!(github.full_name, "me/project");
    assert!(github.private);
    let gitlab = parse_repository("gitlab", &json!({"name":"Display name", "path_with_namespace":"me/project", "http_url_to_repo":"https://gitlab.com/me/project.git", "visibility":"private"})).unwrap();
    assert_eq!(gitlab.clone_url, "https://gitlab.com/me/project.git");
    assert!(gitlab.private);
    assert!(parse_repository("github", &json!({})).is_none());
}

#[test]
fn gitee_can_derive_clone_url_from_web_url() {
    let repository = parse_repository("gitee", &json!({"name":"project", "full_name":"me/project", "html_url":"https://gitee.com/me/project", "private":false})).unwrap();
    assert_eq!(repository.clone_url, "https://gitee.com/me/project.git");
    assert!(!repository.private);
}
