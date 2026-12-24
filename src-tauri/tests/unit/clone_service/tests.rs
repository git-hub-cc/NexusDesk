use super::*;
use std::{net::TcpListener, path::Path, time::Instant};

fn create_repository(path: &Path) {
    let repo = git2::Repository::init(path).unwrap();
    let mut index = repo.index().unwrap();
    for i in 0..100 {
        let name = format!("file{i:03}.txt");
        std::fs::write(path.join(&name), "content").unwrap();
        index.add_path(Path::new(&name)).unwrap();
    }
    index.write().unwrap();
    let tree_id = index.write_tree().unwrap();
    let tree = repo.find_tree(tree_id).unwrap();
    let signature = git2::Signature::now("Test", "test@example.invalid").unwrap();
    repo.commit(Some("HEAD"), &signature, &signature, "initial", &tree, &[])
        .unwrap();
}

#[test]
fn local_clone_preserves_contents_and_errors() {
    let directory = tempfile::tempdir().unwrap();
    let source = directory.path().join("source");
    let target = directory.path().join("target");
    create_repository(&source);
    let input = CloneInput {
        url: source.to_str().unwrap().to_string(),
        target_path: target.to_str().unwrap().to_string(),
        token: String::new(),
        host: None,
    };
    clone_repository(input).unwrap();
    assert_eq!(
        std::fs::read_to_string(target.join("file099.txt")).unwrap(),
        "content"
    );
    assert!(git2::Repository::open(&target).is_ok());
    assert!(
        clone_repository(CloneInput {
            url: directory
                .path()
                .join("missing")
                .to_str()
                .unwrap()
                .to_string(),
            target_path: directory
                .path()
                .join("failed")
                .to_str()
                .unwrap()
                .to_string(),
            token: String::new(),
            host: None,
        })
        .is_err()
    );
}

#[test]
fn cancellation_interrupts_network_wait_and_checkout() {
    for stage in ["network", "checkout"] {
        let directory = tempfile::tempdir().unwrap();
        let target = directory.path().join("target");
        std::fs::create_dir(&target).unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let address = listener.local_addr().unwrap();
        let url = if stage == "network" {
            format!("http://{address}/repo.git")
        } else {
            let source = directory.path().join("source");
            create_repository(&source);
            source.to_str().unwrap().to_string()
        };
        let input = CloneInput {
            url,
            target_path: target.to_str().unwrap().to_string(),
            token: String::new(),
            host: None,
        };
        let mut command = Command::new(std::env::current_exe().unwrap());
        command
            .args([
                "--exact",
                "clone_service::tests::clone_worker",
                "--ignored",
                "--nocapture",
            ])
            .env(
                "NEXUSDESK_CLONE_TEST_INPUT",
                serde_json::to_string(&input).unwrap(),
            )
            .env("NEXUSDESK_CLONE_TEST_STAGE", stage)
            .env("NEXUSDESK_CLONE_TEST_ADDRESS", address.to_string())
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x08000000);
        }
        let mut child = CloneChild(command.spawn().unwrap());
        let deadline = Instant::now() + Duration::from_secs(10);
        let mut stream = loop {
            match listener.accept() {
                Ok((stream, _)) => break stream,
                Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                    assert!(Instant::now() < deadline, "{stage}: 工作进程未就绪");
                    assert!(
                        child.0.try_wait().unwrap().is_none(),
                        "{stage}: 工作进程提前退出"
                    );
                    std::thread::sleep(Duration::from_millis(10));
                }
                Err(error) => panic!("{error}"),
            }
        };
        if stage == "network" {
            stream.set_nonblocking(false).unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(5)))
                .unwrap();
            assert!(stream.read(&mut [0; 4096]).unwrap() > 0);
        } else {
            assert!(target.join("file000.txt").exists());
            assert!(!target.join("file099.txt").exists());
        }
        let started = Instant::now();
        let error = wait_for_child(&mut child, &AtomicBool::new(true)).unwrap_err();
        assert_eq!(error, "克隆已取消");
        assert!(started.elapsed() < Duration::from_secs(2), "{stage}");
        assert!(child.0.try_wait().unwrap().is_some());
        std::fs::remove_dir_all(&target).unwrap();
        assert!(!target.exists());
    }
}

#[test]
#[ignore = "由取消测试在独立进程中调用"]
fn clone_worker() {
    let input: CloneInput =
        serde_json::from_str(&std::env::var("NEXUSDESK_CLONE_TEST_INPUT").unwrap()).unwrap();
    if std::env::var("NEXUSDESK_CLONE_TEST_STAGE").unwrap() == "network" {
        let _ = clone_repository(input);
    } else {
        let mut checkout = git2::build::CheckoutBuilder::new();
        let mut notified = false;
        checkout.progress(move |_, completed, _| {
            if completed > 0 && !notified {
                notified = true;
                let _stream = std::net::TcpStream::connect(
                    std::env::var("NEXUSDESK_CLONE_TEST_ADDRESS").unwrap(),
                )
                .unwrap();
                std::thread::sleep(Duration::from_secs(10));
            }
        });
        let _ = git2::build::RepoBuilder::new()
            .with_checkout(checkout)
            .clone(&input.url, Path::new(&input.target_path));
    }
}
