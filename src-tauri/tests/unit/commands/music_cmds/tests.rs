#[test]
fn local_metadata_and_artwork_survive_reload() {
    let directory = std::env::temp_dir().join(format!(
        "nexusdesk-music-{}-{}",
        std::process::id(),
        super::signature_time_fallback()
    ));
    std::fs::create_dir_all(&directory).unwrap();
    let path = directory.join("123 - Artist - Song.mp3");
    let track = super::MusicTrack {
        id: "123".into(),
        title: "Song".into(),
        artist: "Artist".into(),
        album: "Album".into(),
        duration: 123000,
        path: Some(path.to_string_lossy().into_owned()),
        cover_path: None,
    };
    std::fs::write(
        path.with_extension("json"),
        serde_json::to_vec(&track).unwrap(),
    )
    .unwrap();
    std::fs::write(path.with_extension("jpg"), b"cached artwork").unwrap();
    let restored = super::restore_metadata(super::MusicTrack {
        album: String::new(),
        duration: 0,
        ..track
    });
    assert_eq!(restored.album, "Album");
    assert_eq!(restored.duration, 123000);
    assert_eq!(
        restored.cover_path,
        Some(path.with_extension("jpg").to_string_lossy().into_owned())
    );
    std::fs::remove_file(path.with_extension("jpg")).unwrap();
    assert!(super::restore_metadata(restored).cover_path.is_none());
    std::fs::remove_file(path.with_extension("json")).unwrap();
    std::fs::remove_dir(directory).unwrap();
}

#[test]
fn imported_numeric_filename_keeps_its_local_identity_after_reload() {
    let directory = std::env::temp_dir().join(format!(
        "nexusdesk-import-metadata-{}-{}",
        std::process::id(),
        super::signature_time_fallback()
    ));
    std::fs::create_dir_all(&directory).unwrap();
    let path = directory.join("123 - Artist - Song.mp3");
    std::fs::write(&path, b"audio").unwrap();
    let local_id = path.canonicalize().unwrap().to_string_lossy().into_owned();
    let saved = super::MusicTrack {
        id: local_id.clone(),
        title: "Song".into(),
        artist: "Artist".into(),
        album: "本地音乐".into(),
        duration: 0,
        path: Some(path.to_string_lossy().into_owned()),
        cover_path: None,
    };
    std::fs::write(
        path.with_extension("json"),
        serde_json::to_vec(&saved).unwrap(),
    )
    .unwrap();
    std::fs::write(path.with_extension("PNG"), b"cover").unwrap();
    let restored = super::restore_metadata(super::MusicTrack {
        id: "123".into(),
        title: String::new(),
        artist: String::new(),
        ..saved
    });
    assert_eq!(restored.id, local_id);
    assert_eq!(restored.title, "Song");
    assert_eq!(restored.artist, "Artist");
    assert_eq!(
        restored.cover_path,
        Some(path.with_extension("PNG").to_string_lossy().into_owned())
    );
    assert!(
        super::existing_track(&directory, "123", "Song", "Artist")
            .unwrap()
            .is_none()
    );
    std::fs::remove_dir_all(directory).unwrap();
}
