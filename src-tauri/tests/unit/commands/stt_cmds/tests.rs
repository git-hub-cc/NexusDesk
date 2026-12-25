use super::*;

#[test]
fn noise_annotations_are_filtered_without_losing_speech() {
    assert_eq!(
        filter_transcription("[Motor] [BLANK_AUDIO] [BLANK_AUDIO] [BLANK_AUDIO]", true),
        ""
    );
    assert_eq!(
        filter_transcription("你好[Motor]，世界。 [BLANK_AUDIO]", true),
        "你好，世界。"
    );
    assert_eq!(
        filter_transcription("Hello [music] [APPLAUSE] world", true),
        "Hello world"
    );
    assert_eq!(
        filter_transcription("[ blank_audio ] [背景噪音] [no speech]", true),
        ""
    );
    assert_eq!(
        filter_transcription("保留[项目名称]和正常文字", true),
        "保留[项目名称]和正常文字"
    );
    assert_eq!(filter_transcription("(拍攝) (字幕:J Chong)", true), "");
    assert_eq!(
        filter_transcription("正常文字（字幕：某某）继续", true),
        "正常文字继续"
    );
    assert_eq!(
        filter_transcription("[Motor] [BLANK_AUDIO]", false),
        "[Motor] [BLANK_AUDIO]"
    );
}

#[test]
fn sensevoice_tags_are_hidden_even_without_noise_filtering() {
    let text = "<|zh|><|NEUTRAL|><|Speech|><|withitn|>你好，世界。";
    assert_eq!(filter_transcription(text, true), "你好，世界。");
    assert_eq!(filter_transcription(text, false), "你好，世界。");
    assert_eq!(filter_transcription("<|nospeech|><|Event_UNK|>", true), "");
}

#[test]
fn validates_audio_and_supported_languages() {
    assert!(validate_samples(&[]).is_err());
    assert!(validate_samples(&[f32::NAN]).is_err());
    assert!(validate_samples(&[f32::INFINITY]).is_err());
    assert!(validate_samples(&vec![0.0; SAMPLE_RATE * 12 + 1]).is_err());
    assert!(validate_samples(&vec![0.0; SAMPLE_RATE * 12]).is_ok());
    assert_eq!(normalize_language(None).unwrap(), "auto");
    assert_eq!(normalize_language(Some("yue")).unwrap(), "yue");
    assert!(normalize_language(Some("fr")).is_err());
}

// 手动集成验证：模型目录和 16 kHz 单声道小端 float32 音频。
#[test]
#[ignore = "requires NEXUSDESK_STT_MODEL and NEXUSDESK_STT_AUDIO"]
fn hardware_transcription() {
    let path = PathBuf::from(std::env::var("NEXUSDESK_STT_MODEL").unwrap());
    let bytes = std::fs::read(std::env::var("NEXUSDESK_STT_AUDIO").unwrap()).unwrap();
    assert_eq!(bytes.len() % 4, 0);
    let samples: Vec<f32> = bytes
        .chunks_exact(4)
        .map(|bytes| f32::from_le_bytes(bytes.try_into().unwrap()))
        .collect();
    let engine = load_engine(path, "auto").unwrap();
    let generation = CANCEL_GENERATION.load(Ordering::SeqCst);
    for _ in 0..2 {
        let text = transcribe(&engine, &samples, || check_cancelled(generation)).unwrap();
        eprintln!("{text}");
        assert!(!text.trim().is_empty());
        if let Ok(expected) = std::env::var("NEXUSDESK_STT_EXPECT") {
            assert!(
                text.to_lowercase().contains(&expected.to_lowercase()),
                "{text}"
            );
        }
    }
    assert!(
        transcribe(&engine, &samples, || check_cancelled(
            generation.wrapping_add(1)
        ))
        .is_err()
    );
}
