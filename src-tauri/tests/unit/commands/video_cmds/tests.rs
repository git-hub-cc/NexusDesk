use super::*;

#[test]
fn cover_paths_keep_video_extension_and_parse_final_download_output() {
    let video = Path::new("目录 with spaces/clip.mp4");
    assert_eq!(
        video_cover_path(video, "jpg"),
        Path::new("目录 with spaces/clip.mp4.cover.jpg")
    );
    assert_ne!(
        video_cover_path(video, "jpg"),
        video_cover_path(Path::new("目录 with spaces/clip.webm"), "jpg")
    );
    let path = "C:\\视频 with spaces\\clip.mp4";
    let output = format!(
        "download progress\nnexus-file:{}\nfinished\n",
        serde_json::to_string(path).unwrap()
    );
    assert_eq!(
        downloaded_video_path(output.as_bytes()),
        Some(PathBuf::from(path))
    );
    assert!(downloaded_video_path(b"nexus-file:invalid\n").is_none());
}

#[test]
fn progress_distinguishes_tracks_and_estimated_totals() {
    let video = parse_ytdlp_progress(r#"nexus-progress:{"progress":{"downloaded_bytes":100,"total_bytes":100,"status":"finished"},"format_id":"137","vcodec":"avc1","acodec":"none"}"#).unwrap();
    let audio = parse_ytdlp_progress(r#"nexus-progress:{"progress":{"downloaded_bytes":10,"total_bytes_estimate":200},"format_id":"140","vcodec":"none","acodec":"aac"}"#).unwrap();
    assert_eq!(video["stage"], "video");
    assert_eq!(video["percent"], 100.0);
    assert_eq!(video["estimated"], false);
    assert_eq!(audio["stage"], "audio");
    assert_eq!(audio["percent"], 5.0);
    assert_eq!(audio["estimated"], true);
    assert_ne!(video["formatId"], audio["formatId"]);
    let processing = parse_ytdlp_progress("nexus-postprocess:{}").unwrap();
    assert_eq!(processing["stage"], "processing");
    assert!(processing["percent"].is_null());
}

#[test]
fn progress_handles_unknown_size_and_ignores_regular_output() {
    let unknown = parse_ytdlp_progress(r#"nexus-progress:{"progress":{"downloaded_bytes":512,"total_bytes":0},"vcodec":"h264","acodec":"aac"}"#).unwrap();
    assert_eq!(unknown["stage"], "media");
    assert!(unknown["percent"].is_null());
    assert_eq!(unknown["received"], 512);
    assert!(parse_ytdlp_progress("[download] 100% of 1MiB").is_none());
    assert!(parse_ytdlp_progress("nexus-progress:invalid").is_none());
}

#[test]
fn download_format_requires_audio_and_only_merges_with_ffmpeg() {
    let url = parse_video_input("https://www.youtube.com/watch?v=abc123").unwrap();
    let program = Path::new("yt-dlp");
    let destination = Path::new("videos");
    let args = |command: Command| {
        command
            .as_std()
            .get_args()
            .map(|arg| arg.to_string_lossy().into_owned())
            .collect::<Vec<_>>()
    };
    let without = args(ytdlp_download_command(
        program,
        destination,
        &url,
        None,
        None,
    ));
    assert!(
        without
            .windows(2)
            .any(|pair| pair == ["-o", "%(id)s.%(ext)s"])
    );
    assert!(
        without
            .windows(2)
            .any(|pair| pair == ["-f", "best[vcodec!=none][acodec!=none]"])
    );
    assert!(!without.iter().any(|arg| arg == "--ffmpeg-location"));

    let ffmpeg = Path::new("tools with spaces/ffmpeg.exe");
    let with = args(ytdlp_download_command(
        program,
        destination,
        &url,
        Some(ffmpeg),
        None,
    ));
    assert!(
        with.windows(2)
            .any(|pair| pair == ["--ffmpeg-location", "tools with spaces/ffmpeg.exe"])
    );
    assert!(
        with.windows(2)
            .any(|pair| pair == ["-f", "bestvideo+bestaudio/best[vcodec!=none][acodec!=none]"])
    );
}

#[test]
fn extended_download_links_are_passed_as_a_single_url() {
    for value in [
        "https://www.youtube.com/watch?v=abc123&list=playlist",
        "https://cdn.example.com/live/index.m3u8?token=a%2Bb&expires=123",
    ] {
        let url = parse_video_input(value).unwrap();
        let command = ytdlp_download_command(
            Path::new("yt-dlp"),
            Path::new("videos with spaces"),
            &url,
            None,
            None,
        );
        let args: Vec<_> = command
            .as_std()
            .get_args()
            .map(|arg| arg.to_string_lossy().into_owned())
            .collect();
        assert_eq!(&args[args.len() - 2..], &["--", value]);
        assert!(args.iter().any(|arg| arg == "--no-playlist"));
        assert!(args.iter().any(|arg| arg == "--hls-prefer-native"));
        assert!(
            args.windows(2)
                .any(|pair| pair == ["-P", "videos with spaces"])
        );
    }
}

#[test]
fn hls_manifests_are_not_saved_as_video_files() {
    let stream = parse_video_input("https://example.com/INDEX.M3U8?token=123").unwrap();
    assert!(is_hls(&stream, "application/octet-stream"));
    let endpoint = parse_video_input("https://example.com/stream?id=123").unwrap();
    for mime in [
        "application/vnd.apple.mpegurl",
        "application/x-mpegURL; charset=utf-8",
        "video/x-mpegurl",
    ] {
        assert!(is_hls(&endpoint, mime));
    }
    assert!(!is_hls(&endpoint, "video/mp4"));
    assert!(!is_hls(&endpoint, "video/webm"));
}

#[test]
fn douyin_supported_links() {
    let id = "7647476676246875035";
    for value in [
        format!("https://www.douyin.com/video/{id}"),
        format!("https://www.douyin.com/note/{id}/?from=share"),
        format!("https://www.iesdouyin.com/share/video/{id}/"),
        format!("https://www.douyin.com/user/abc?modal_id={id}"),
        format!("https://www.douyin.com/?aweme_id={id}"),
        format!("https://www.iesdouyin.com/share/?item_id={id}"),
    ] {
        assert_eq!(
            douyin_target(&parse_video_input(&value).unwrap())
                .unwrap()
                .as_str(),
            format!("https://www.douyin.com/video/{id}/")
        );
    }
    let share = "2.51 :9pm 01/29 zTy:/ h@b.nD 娶不到这样的我就不死了 # cos # 芙宁娜 # 私设 # 原神  https://v.douyin.com/ty73Ij6q1Bo/ 复制此链接，打开Dou音搜索，直接观看视频！";
    assert_eq!(
        douyin_target(&parse_video_input(share).unwrap())
            .unwrap()
            .as_str(),
        "https://v.douyin.com/ty73Ij6q1Bo/"
    );
    assert_eq!(
        parse_video_input("分享（https://v.douyin.com/ty73Ij6q1Bo/）。")
            .unwrap()
            .as_str(),
        "https://v.douyin.com/ty73Ij6q1Bo/"
    );
}

#[test]
fn rejects_invalid_video_inputs() {
    for value in [
        "",
        "只有分享文案",
        "file:///tmp/video.mp4",
        "javascript:alert(1)",
    ] {
        assert!(parse_video_input(value).is_err());
    }
    for value in [
        "https://www.douyin.com/video/abc",
        "https://www.douyin.com/?modal_id=abc",
        "https://www.douyin.com/user/123",
        "https://douyin.com.example.com/video/123",
    ] {
        assert!(douyin_target(&parse_video_input(value).unwrap()).is_err());
    }
    assert_eq!(
        parse_video_input("https://example.com/video.mp4?token=a&x=2")
            .unwrap()
            .as_str(),
        "https://example.com/video.mp4?token=a&x=2"
    );
}
