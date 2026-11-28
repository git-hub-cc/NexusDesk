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
    fs::write(source.join("bad.txt"), b"text").unwrap();
    fs::write(library.join("clip.mp4"), b"old video").unwrap();
    let paths = ["bad.txt", "clip.MP4"]
        .iter()
        .map(|name| source.join(name).to_string_lossy().into_owned())
        .collect();
    let result = import_files(paths, &library, false).unwrap();
    assert_eq!((result.imported, result.errors.len()), (1, 1));
    assert_eq!(fs::read(library.join("clip.mp4")).unwrap(), b"old video");
    assert_eq!(
        fs::read(library.join("clip (1).mp4")).unwrap(),
        b"new video"
    );
    assert!(source.join("clip.MP4").is_file());
    assert!(matching_cover(&library.join("clip (1).mp4")).is_none());
    fs::remove_dir_all(root).unwrap();
}
