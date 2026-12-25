use super::{
    protocol::{Error, Request, Result},
    runtime::{Job, Runtime, desktop_required, page},
};
use crate::commands::media::{media_import, video_cmds, video_cmds::LocalVideo};
use serde_json::{Value, json};
use std::{collections::HashSet, path::Path};
use tauri::{Emitter, Listener};
use tokio::sync::oneshot;
use uuid::Uuid;

fn video_json(video: &LocalVideo) -> Value {
    json!({"id":video.path,"path":video.path,"name":video.name,
        "sizeBytes":video.size,"coverPath":video.cover_path})
}

fn changed(runtime: &Runtime) {
    if let Some(app) = runtime.desktop_app() {
        let _ = app.emit("nexusdesk-cli-video-changed", ());
    }
}

async fn library(_runtime: &Runtime) -> Result<Vec<LocalVideo>> {
    #[cfg(test)]
    let directory = _runtime.video_library_directory().map(Path::to_path_buf);
    tokio::task::spawn_blocking(move || {
        #[cfg(test)]
        if let Some(directory) = directory {
            return video_cmds::list_local_videos_in(&directory);
        }
        video_cmds::list_local_videos()
    })
    .await
    .map_err(|error| error.to_string())?
    .map_err(Error::from)
}

pub(super) async fn run(runtime: &Runtime, request: &Request) -> Result<Value> {
    let args = &request.args;
    match request.action.as_str() {
        "tools" => {
            let status = video_cmds::video_tool_status().await;
            Ok(json!({"ytDlpAvailable":status.yt_dlp_available,
                "ffmpegAvailable":status.ffmpeg_available,"ytDlpPath":status.path}))
        }
        "library-list" => {
            let query = args
                .get("query")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .trim()
                .to_lowercase();
            let items = library(runtime)
                .await?
                .iter()
                .filter(|video| {
                    Path::new(&video.path)
                        .file_name()
                        .is_some_and(|name| name.to_string_lossy().to_lowercase().contains(&query))
                })
                .map(video_json)
                .collect();
            page(items, args, "video-library")
        }
        "delete" | "reveal" => {
            let videos = library(runtime).await?;
            let video = videos
                .iter()
                .find(|video| args["videoId"] == video.path)
                .ok_or_else(|| Error::missing("本地视频不存在"))?;
            if request.action == "delete" {
                video_cmds::delete_local_video(video.path.clone()).await?;
                changed(runtime);
            } else {
                tauri_plugin_opener::reveal_item_in_dir(&video.path)
                    .map_err(|error| error.to_string())?;
            }
            Ok(json!({"applied":true}))
        }
        _ => Err(Error::invalid("未知视频操作")),
    }
}

fn canceled() -> Error {
    Error::new(1, "CANCELED", "视频任务已取消")
}

async fn wait_cancel(job: &Job) {
    let _ = job.subscribe_cancel().wait_for(|value| *value).await;
}

async fn import(runtime: &Runtime, request: &Request, job: &Job) -> Result<Value> {
    let paths = request.args["paths"].as_array().unwrap();
    let mut items = Vec::new();
    let mut seen = HashSet::new();
    for (index, path) in paths.iter().enumerate() {
        if job.canceled() {
            break;
        }
        let source = path.as_str().unwrap().to_owned();
        let (result, updated_seen) = tokio::task::spawn_blocking(move || {
            let path = Path::new(&source);
            let unique = seen.insert(path.canonicalize().unwrap_or_else(|_| path.to_path_buf()));
            let result = if unique {
                media_import::import_video_path(path)
            } else {
                Ok(None)
            };
            (result, seen)
        })
        .await
        .map_err(|error| error.to_string())?;
        seen = updated_seen;
        items.push(match result {
            Ok(Some(destination)) => json!({"path":path,"destination":destination,"ok":true}),
            Ok(None) => json!({"path":path,"ok":true,"skipped":true}),
            Err(error) => json!({"path":path,"ok":false,"error":Error::from(error)}),
        });
        job.progress(
            "import",
            json!({"percent": (index + 1) * 100 / paths.len()}),
        );
    }
    changed(runtime);
    let result = json!({"items":items});
    if job.canceled() {
        return Err(canceled().detail(json!({"result":result})));
    }
    Ok(result)
}

async fn download(runtime: &Runtime, request: &Request, job: &Job) -> Result<Value> {
    let app = runtime.desktop_app().ok_or_else(desktop_required)?;
    let destination = video_cmds::video_directory()?;
    let request_id = Uuid::new_v4().to_string();
    let progress_job = job.clone();
    let listener = app.listen(
        format!("video-download-progress-{request_id}"),
        move |event| {
            if let Ok(progress) = serde_json::from_str::<Value>(event.payload())
                && let Some(stage) = progress["stage"].as_str()
            {
                progress_job.progress(
                    stage,
                    json!({"percent":progress["percent"],
                "receivedBytes":progress["received"],"totalBytes":progress["total"],
                "estimated":progress["estimated"]}),
                );
            }
        },
    );
    let (cancel_tx, mut cancel_rx) = oneshot::channel();
    let result = {
        let operation = video_cmds::download_video_inner(
            app.clone(),
            request.args["input"].as_str().unwrap().to_owned(),
            destination.to_string_lossy().into_owned(),
            &request_id,
            &mut cancel_rx,
            false,
        );
        tokio::pin!(operation);
        tokio::select! {
            result = &mut operation => result,
            _ = wait_cancel(job) => {
                let _ = cancel_tx.send(());
                operation.await
            }
        }
    };
    app.unlisten(listener);
    let (path, _) = result.map_err(|error| match error.as_str() {
        "VIDEO_DOWNLOAD_EXISTS" => Error::new(4, "CONFLICT", "该视频已存在"),
        "下载已取消" => canceled(),
        _ if error.contains("请安装 yt-dlp")
            || error.contains("需要安装 yt-dlp")
            || error.contains("请安装 FFmpeg") =>
        {
            Error::new(3, "DEPENDENCY_MISSING", error)
        }
        _ => Error::new(1, "UPSTREAM_ERROR", error),
    })?;
    changed(runtime);
    let video = library(runtime)
        .await?
        .into_iter()
        .find(|video| Path::new(&video.path).file_name() == path.file_name())
        .ok_or_else(|| Error::missing("下载文件未在视频库中找到"))?;
    Ok(video_json(&video))
}

pub(super) async fn task(runtime: &Runtime, request: &Request, job: &Job) -> Result<Value> {
    if job.canceled() {
        return Err(canceled());
    }
    match request.action.as_str() {
        "import" => import(runtime, request, job).await,
        "download" => download(runtime, request, job).await,
        "convert-mkv" => {
            let path = request.args["path"].as_str().unwrap();
            let output = video_cmds::convert_mkv_with_cancel(path.to_owned(), wait_cancel(job))
                .await
                .map_err(|error| match error.as_str() {
                    "转码已取消" => canceled(),
                    "仅支持将 MKV 文件转换为 MP4" => Error::invalid(error),
                    "MKV 文件不存在或无法访问" => Error::missing(error),
                    "该 MKV 文件正在转码" => Error::new(4, "CONFLICT", error),
                    _ if error.starts_with("未检测到 FF") => {
                        Error::new(3, "DEPENDENCY_MISSING", error)
                    }
                    _ => Error::from(error),
                })?;
            changed(runtime);
            Ok(json!({"path":output,"mimeType":"video/mp4"}))
        }
        _ => Err(Error::invalid("未知视频任务")),
    }
}
