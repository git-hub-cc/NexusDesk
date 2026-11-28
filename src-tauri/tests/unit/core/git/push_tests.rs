use super::*;
use std::io::{Read, Write};

#[cfg(any())]
#[test]
fn saved_token_does_not_require_local_credential_helper() {
    let config = git2::Config::new().unwrap();
    for url in [
        "https://github.com/me/project.git",
        "HTTPS://github.com/me/project.git",
    ] {
        let credential = push_https_credentials(&config, url, None, "", " test-token ").unwrap();
        assert!(credential.has_username());
    }
}

#[cfg(any())]
#[test]
fn missing_token_and_insecure_address_have_actionable_errors() {
    let config = git2::Config::new().unwrap();
    let missing =
        push_https_credentials(&config, "https://github.com/me/project.git", None, "", "")
            .err()
            .unwrap();
    assert!(missing.message().contains("填写并保存访问 Token"));
    let insecure = push_https_credentials(
        &config,
        "http://github.com/me/project.git",
        None,
        "",
        "test-token",
    )
    .err()
    .unwrap();
    assert!(insecure.message().contains("不是 HTTPS"));
}

fn packet(value: &str) -> String {
    format!("{:04x}{value}", value.len() + 4)
}

// 验证 libgit2 的实际 HTTP 传输：HTTP 200 和解包成功
// 不代表服务器接受了请求的分支更新。
fn http_push(rejected: bool) {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    listener.set_nonblocking(true).unwrap();
    let address = listener.local_addr().unwrap();
    let server = std::thread::spawn(move || {
        let advertisement = format!(
            "{}0000{}0000",
            packet("# service=git-receive-pack\n"),
            packet("0000000000000000000000000000000000000000 capabilities^{}\0report-status\n")
        );
        let status = if rejected {
            "ng refs/heads/main permission denied\n"
        } else {
            "ok refs/heads/main\n"
        };
        let report = format!("{}{}0000", packet("unpack ok\n"), packet(status));
        for (kind, body) in [("advertisement", advertisement), ("result", report)] {
            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
            let (mut stream, _) = loop {
                match listener.accept() {
                    Ok(connection) => break connection,
                    Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                        assert!(
                            std::time::Instant::now() < deadline,
                            "timed out waiting for {kind}"
                        );
                        std::thread::sleep(std::time::Duration::from_millis(10));
                    }
                    Err(error) => panic!("{kind}: failed to accept connection: {error}"),
                }
            };
            // Windows 接收的连接可能继承监听器的非阻塞模式，读取前显式恢复阻塞。
            stream
                .set_nonblocking(false)
                .unwrap_or_else(|error| panic!("{kind}: failed to enable blocking reads: {error}"));
            stream
                .set_read_timeout(Some(std::time::Duration::from_secs(10)))
                .unwrap_or_else(|error| panic!("{kind}: failed to set read timeout: {error}"));
            let mut header = Vec::new();
            while !header.ends_with(b"\r\n\r\n") {
                let mut byte = [0];
                stream.read_exact(&mut byte).unwrap_or_else(|error| {
                    panic!("{kind}: failed to read request header: {error}")
                });
                header.push(byte[0]);
            }
            let header = String::from_utf8(header).unwrap();
            let length = header
                .lines()
                .find_map(|line| {
                    let (name, value) = line.split_once(':')?;
                    name.eq_ignore_ascii_case("content-length")
                        .then(|| value.trim().parse::<usize>().unwrap())
                })
                .unwrap_or(0);
            stream
                .read_exact(&mut vec![0; length])
                .unwrap_or_else(|error| panic!("{kind}: failed to read request body: {error}"));
            if header
                .to_ascii_lowercase()
                .contains("transfer-encoding: chunked")
            {
                loop {
                    let mut line = Vec::new();
                    while !line.ends_with(b"\r\n") {
                        let mut byte = [0];
                        stream.read_exact(&mut byte).unwrap_or_else(|error| {
                            panic!("{kind}: failed to read chunk size: {error}")
                        });
                        line.push(byte[0]);
                    }
                    let size =
                        usize::from_str_radix(String::from_utf8(line).unwrap().trim(), 16).unwrap();
                    stream
                        .read_exact(&mut vec![0; size + 2])
                        .unwrap_or_else(|error| {
                            panic!("{kind}: failed to read chunk body: {error}")
                        });
                    if size == 0 {
                        break;
                    }
                }
            }
            write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/x-git-receive-pack-{kind}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len())
                .unwrap_or_else(|error| panic!("{kind}: failed to write response: {error}"));
        }
    });
    let directory = std::env::temp_dir().join(format!(
        "nexusdesk-push-{}-{}",
        std::process::id(),
        address.port()
    ));
    std::fs::create_dir_all(&directory).unwrap();
    let repo = Repository::init(&directory).unwrap();
    repo.set_head("refs/heads/main").unwrap();
    let blob = repo.blob(b"project content").unwrap();
    let mut builder = repo.treebuilder(None).unwrap();
    builder.insert("README.md", blob, 0o100644).unwrap();
    let tree = repo.find_tree(builder.write().unwrap()).unwrap();
    let signature = git2::Signature::now("Test", "test@example.com").unwrap();
    let commit = repo
        .commit(Some("HEAD"), &signature, &signature, "initial", &tree, &[])
        .unwrap();
    repo.remote("origin", &format!("http://{address}/project.git"))
        .unwrap();
    // 保持测试独立于用户的代理配置。
    repo.config().unwrap().set_str("http.proxy", "").unwrap();
    let result = push(directory.to_str().unwrap());
    server.join().unwrap();
    if rejected {
        assert!(result.unwrap_err().contains("permission denied"));
        assert!(repo.find_reference("refs/remotes/origin/main").is_err());
        assert!(!log(directory.to_str().unwrap(), 10).unwrap()[0].pushed);
    } else {
        result.unwrap();
        assert_eq!(
            repo.find_reference("refs/remotes/origin/main")
                .unwrap()
                .target(),
            Some(commit)
        );
        assert!(log(directory.to_str().unwrap(), 10).unwrap()[0].pushed);
    }
    drop(tree);
    drop(builder);
    drop(repo);
    std::fs::remove_dir_all(directory).unwrap();
}

#[test]
fn rejected_first_push_does_not_mark_commits_as_pushed() {
    http_push(true);
}

#[test]
fn accepted_first_push_updates_tracking_reference() {
    http_push(false);
}
