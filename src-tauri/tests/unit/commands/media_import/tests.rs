use super::*;

#[test]
fn import_copies_music_and_case_insensitive_cover_without_overwriting() {
    let root = std::env::temp_dir().join(format!(
        "nexusdesk-import-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    let source = root.join("source");
    let library = root.join("library");
    fs::create_dir_all(&source).unwrap();
    fs::create_dir_all(&library).unwrap();
    fs::write(source.join("Artist - Song.MP3"), b"new audio").unwrap();
    fs::write(
        source.join("Artist - Song.json"),
        serde_json::json!({
            "id": "12345",
            "artist": "歌手",
            "title": "歌曲",
            "album": "专辑",
            "duration": 277350,
            "path": "old/path.mp3",
            "coverPath": "old/path.jpg",
        })
        .to_string(),
    )
    .unwrap();
    fs::write(source.join("ARTIST - SONG.PNG"), b"new cover").unwrap();
    fs::write(library.join("Artist - Song.flac"), b"old audio").unwrap();
    fs::write(library.join("Artist - Song.jpg"), b"old cover").unwrap();
    let audio = source
        .join("Artist - Song.MP3")
        .to_string_lossy()
        .into_owned();
    let result = import_files(
        vec![
            audio.clone(),
            audio,
            source.join("missing.mp3").to_string_lossy().into_owned(),
        ],
        &library,
        true,
    )
    .unwrap();
    assert_eq!(
        (
            result.imported,
            result.covers,
            result.skipped,
            result.errors.len()
        ),
        (1, 1, 1, 1)
    );
    let copied = library.join("Artist - Song (1).mp3");
    assert_eq!(fs::read(&copied).unwrap(), b"new audio");
    let metadata: serde_json::Value =
        serde_json::from_slice(&fs::read(copied.with_extension("json")).unwrap()).unwrap();
    assert_eq!(
        metadata["id"].as_str().unwrap(),
        copied.canonicalize().unwrap().to_string_lossy()
    );
    assert_eq!(metadata["path"], metadata["id"]);
    assert_eq!(metadata["artist"], "歌手");
    assert_eq!(metadata["title"], "歌曲");
    assert_eq!(metadata["album"], "专辑");
    assert_eq!(metadata["duration"], 277350);
    assert!(metadata["coverPath"].is_null());
    assert_eq!(
        fs::read(matching_cover(&copied).unwrap()).unwrap(),
        b"new cover"
    );
    assert_eq!(
        fs::read(source.join("Artist - Song.MP3")).unwrap(),
        b"new audio"
    );
    assert_eq!(
        fs::read(library.join("Artist - Song.jpg")).unwrap(),
        b"old cover"
    );
    let result = import_files(vec![copied.to_string_lossy().into_owned()], &library, true).unwrap();
    assert_eq!((result.imported, result.skipped), (0, 1));
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn music_import_falls_back_to_filename_when_metadata_is_missing() {
    for source in [Path::new("123 - 歌手 - 歌曲"), Path::new("歌手 - 歌曲")] {
        let metadata = imported_music_metadata(source, source.to_str().unwrap());
        assert_eq!(metadata["artist"], "歌手");
        assert_eq!(metadata["title"], "歌曲");
        assert_eq!(metadata["album"], "");
    }
}

#[test]
fn video_import_continues_after_invalid_files_and_preserves_collisions() {
    let root = std::env::temp_dir().join(format!(
        "nexusdesk-video-import-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    let source = root.join("source");
    let library = root.join("library");
    fs::create_dir_all(&source).unwrap();
    fs::create_dir_all(&library).unwrap();
    fs::write(source.join("clip.MP4"), b"new video").unwrap();
    fs::write(source.join("clip.MP4.cover.png"), b"video cover").unwrap();
    fs::write(source.join("clip.jpg"), b"same stem cover").unwrap();
    fs::write(source.join("bad.txt"), b"text").unwrap();
    fs::write(library.join("clip.mp4"), b"old video").unwrap();
    let paths = ["bad.txt", "clip.MP4"]
        .iter()
        .map(|name| source.join(name).to_string_lossy().into_owned())
        .collect();
    let result = import_files(paths, &library, false).unwrap();
    assert_eq!(
        (result.imported, result.covers, result.errors.len()),
        (1, 1, 1)
    );
    assert_eq!(fs::read(library.join("clip.mp4")).unwrap(), b"old video");
    assert_eq!(
        fs::read(library.join("clip (1).mp4")).unwrap(),
        b"new video"
    );
    assert!(source.join("clip.MP4").is_file());
    let imported_cover = existing_video_cover(&library.join("clip (1).mp4")).unwrap();
    assert_eq!(imported_cover, library.join("clip (1).mp4.cover.png"));
    assert_eq!(fs::read(imported_cover).unwrap(), b"video cover");
    fs::write(library.join("clip.jpg"), b"existing cover").unwrap();
    assert_eq!(
        existing_video_cover(&library.join("clip.mp4")),
        Some(library.join("clip.jpg"))
    );
    fs::remove_dir_all(root).unwrap();
}
