use super::{
    protocol::{Error, Request, Result},
    runtime::{Job, Runtime},
};
use crate::{
    commands::{
        media::video_cmds::find_ffmpeg,
        speech::stt_cmds::{
            MAX_SEGMENT_SAMPLES, MODEL_ID, SAMPLE_RATE, SILENCE_RMS, ensure_model, model_path,
            sample_rms, transcribe_file_segment,
        },
    },
    core::process::hidden_async_command,
};
use serde_json::{Value, json};
use std::{
    io::{self, Write},
    path::Path,
    process::Stdio,
};
use tokio::{
    io::{AsyncReadExt, copy, sink},
    sync::Mutex,
};

const SAMPLE_BYTES: usize = size_of::<f32>();
static FILE_TRANSCRIPTION: Mutex<()> = Mutex::const_new(());

pub(super) async fn transcribe(runtime: &Runtime, request: &Request, job: &Job) -> Result<Value> {
    let mut cancel = job.subscribe_cancel();
    let path = Path::new(request.args["path"].as_str().unwrap());
    let output = request
        .args
        .get("output")
        .and_then(Value::as_str)
        .map(Path::new);
    let (text, samples) = tokio::select! {
        biased;
        _ = cancel.wait_for(|value| *value) => return Err(canceled()),
        result = transcribe_media(runtime, request, job, path, output) => result?,
    };

    let text = if let Some(destination) = output {
        job.progress("write", json!({"outputPath": destination}));
        let destination = destination.to_path_buf();
        tokio::task::spawn_blocking(move || {
            let directory = destination
                .parent()
                .ok_or_else(|| Error::invalid("无效的输出路径"))?;
            let mut temporary = tempfile::NamedTempFile::new_in(directory).map_err(io_error)?;
            temporary.write_all(text.as_bytes()).map_err(io_error)?;
            temporary.as_file().sync_all().map_err(io_error)?;
            if *cancel.borrow() {
                return Err(canceled());
            }
            temporary.persist_noclobber(destination).map_err(|error| {
                if error.error.kind() == io::ErrorKind::AlreadyExists {
                    output_conflict()
                } else {
                    io_error(error.error)
                }
            })?;
            Ok::<_, Error>(text)
        })
        .await
        .map_err(|error| error.to_string())??
    } else if job.canceled() {
        return Err(canceled());
    } else {
        text
    };

    Ok(json!({
        "path": path,
        "outputPath": output,
        "text": text,
        "durationMs": samples * 1000 / SAMPLE_RATE as u64,
        "model": MODEL_ID,
    }))
}

async fn transcribe_media(
    runtime: &Runtime,
    request: &Request,
    job: &Job,
    path: &Path,
    output: Option<&Path>,
) -> Result<(String, u64)> {
    match tokio::fs::metadata(path).await {
        Ok(info) if info.is_file() => {}
        Ok(_) => return Err(Error::invalid("输入路径必须指向本地音频或视频文件")),
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            return Err(Error::missing("输入文件不存在"));
        }
        Err(error) => return Err(io_error(error)),
    }
    if let Some(output) = output {
        match tokio::fs::symlink_metadata(output).await {
            Ok(_) => return Err(output_conflict()),
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => return Err(io_error(error)),
        }
        let parent = output
            .parent()
            .ok_or_else(|| Error::invalid("无效的输出路径"))?;
        if !tokio::fs::metadata(parent)
            .await
            .is_ok_and(|info| info.is_dir())
        {
            return Err(Error::invalid("输出文件的父目录不存在或不可访问"));
        }
    }

    job.progress("prepare", json!({}));
    let _permit = FILE_TRANSCRIPTION.lock().await;
    let ffmpeg = find_ffmpeg(None)
        .await
        .ok_or_else(|| Error::new(3, "DEPENDENCY_MISSING", "转写媒体文件需要 FFmpeg"))?;
    let model = model_path(runtime.desktop_app(), MODEL_ID)?;
    let language = request.args["language"].as_str().unwrap();
    let filter_noise = request.args["filterNoise"].as_bool().unwrap();

    let mut decoder = hidden_async_command(ffmpeg)
        .args(["-nostdin", "-hide_banner", "-loglevel", "error", "-xerror"])
        .args(["-protocol_whitelist", "file,pipe", "-i"])
        .arg(path)
        .args(["-map", "0:a:0", "-vn", "-sn", "-dn", "-ac", "1", "-ar"])
        .arg(SAMPLE_RATE.to_string())
        .args(["-c:a", "pcm_f32le", "-f", "f32le", "pipe:1"])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map_err(io_error)?;
    let mut pcm = decoder.stdout.take().unwrap();
    let mut stderr = decoder.stderr.take().unwrap();
    let diagnostics = tokio::spawn(async move {
        let mut prefix = Vec::new();
        (&mut stderr).take(8192).read_to_end(&mut prefix).await?;
        copy(&mut stderr, &mut sink()).await?;
        Ok::<_, io::Error>(prefix)
    });

    let mut bytes = vec![0; MAX_SEGMENT_SAMPLES * SAMPLE_BYTES];
    let mut pending = 0;
    let mut processed = 0;
    let mut text = String::new();
    loop {
        let count = pcm.read(&mut bytes[pending..]).await.map_err(io_error)?;
        pending += count;
        if pending == 0 {
            break;
        }
        if count != 0 && pending < bytes.len() {
            continue;
        }
        if !pending.is_multiple_of(SAMPLE_BYTES) {
            return Err(Error::new(
                1,
                "DECODE_FAILED",
                "FFmpeg 返回了不完整的 PCM 采样",
            ));
        }
        if processed == 0 {
            job.progress("model", json!({"model": MODEL_ID}));
            ensure_model(&model)
                .await
                .map_err(|error| Error::new(3, "MODEL_UNAVAILABLE", error))?;
        }

        let (sample_bytes, _) = bytes[..pending].as_chunks::<SAMPLE_BYTES>();
        let mut samples = sample_bytes
            .iter()
            .copied()
            .map(f32::from_le_bytes)
            .collect::<Vec<_>>();
        let end = if count == 0 {
            samples.len()
        } else {
            segment_end(&samples)
        };
        samples.truncate(end);
        let segment = transcribe_file_segment(
            model.clone(),
            language.to_owned(),
            samples,
            filter_noise,
            job.subscribe_cancel(),
        )
        .await?;
        if !segment.is_empty() {
            if !text.is_empty() {
                text.push('\n');
            }
            text.push_str(&segment);
        }
        let consumed = end * SAMPLE_BYTES;
        bytes.copy_within(consumed..pending, 0);
        pending -= consumed;
        processed += end as u64;
        job.progress(
            "transcribe",
            json!({"processedMs": processed * 1000 / SAMPLE_RATE as u64}),
        );
    }

    let status = decoder.wait().await.map_err(io_error)?;
    let diagnostics = diagnostics
        .await
        .map_err(|error| error.to_string())?
        .map_err(io_error)?;
    let diagnostics = String::from_utf8_lossy(&diagnostics);
    if diagnostics.contains("matches no streams") || (status.success() && processed == 0) {
        return Err(Error::new(1, "NO_AUDIO", "文件不含可转写的音轨"));
    }
    if !status.success() {
        return Err(Error::new(1, "DECODE_FAILED", "FFmpeg 无法解码输入文件")
            .detail(json!({"diagnostics": diagnostics.trim()})));
    }
    Ok((text, processed))
}

fn segment_end(samples: &[f32]) -> usize {
    const FRAME: usize = SAMPLE_RATE / 50;
    const SEARCH_FRAMES: usize = 150;
    const QUIET_FRAMES: usize = 6;
    let mut quiet = 0;
    // 在窗口末尾三秒内寻找至少 120 毫秒的停顿，从停顿中间切开。
    for (index, frame) in samples.rchunks_exact(FRAME).take(SEARCH_FRAMES).enumerate() {
        if sample_rms(frame) < SILENCE_RMS {
            quiet += 1;
            if quiet == QUIET_FRAMES {
                return samples.len() - (index + 1 - QUIET_FRAMES / 2) * FRAME;
            }
        } else {
            quiet = 0;
        }
    }
    samples.len()
}

fn canceled() -> Error {
    Error::new(1, "CANCELED", "语音转写已取消")
}

fn output_conflict() -> Error {
    Error::new(4, "CONFLICT", "输出文件已存在")
}

fn io_error(error: io::Error) -> Error {
    Error::from(error.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cuts_at_a_pause_or_the_sample_limit() {
        let mut samples = vec![0.5; MAX_SEGMENT_SAMPLES];
        assert_eq!(segment_end(&samples), MAX_SEGMENT_SAMPLES);

        let pause_end = MAX_SEGMENT_SAMPLES - SAMPLE_RATE / 2;
        let pause_start = pause_end - 6 * (SAMPLE_RATE / 50);
        samples[pause_start..pause_end].fill(0.0);
        assert_eq!(segment_end(&samples), (pause_start + pause_end) / 2);
    }
}
