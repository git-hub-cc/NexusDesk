use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::Duration,
};
use tauri::{
    State, Window,
    ipc::{Channel, Response},
};
use tokio::{
    sync::{mpsc, watch},
    time::{Instant, timeout_at},
};

pub(super) const READ_SIZE: usize = 8 * 1024;
const QUEUE_CHUNKS: usize = 16;
const BATCH_TARGET_BYTES: usize = 16 * 1024;
const BATCH_DELAY: Duration = Duration::from_millis(8);
const IN_FLIGHT_BATCHES: u64 = 4;

#[derive(Default, Clone)]
pub struct TerminalOutputState(Arc<Mutex<HashMap<(String, String), watch::Sender<u64>>>>);

impl TerminalOutputState {
    pub(super) fn open(
        &self,
        owner: &str,
        id: &str,
        events: Channel<Response>,
    ) -> Result<mpsc::Sender<Vec<u8>>, String> {
        let key = (owner.into(), id.into());
        let (acknowledge, mut parsed) = watch::channel(0);
        {
            let mut sessions = self.0.lock().unwrap_or_else(|error| error.into_inner());
            if sessions.contains_key(&key) {
                return Err("终端输出通道已开启".into());
            }
            sessions.insert(key.clone(), acknowledge);
        }
        let (writer, reader) = mpsc::channel(QUEUE_CHUNKS);
        let state = self.clone();
        tauri::async_runtime::spawn(async move {
            let mut cancelled = parsed.clone();
            tokio::select! {
                biased;
                _ = cancelled.wait_for(|_| false) => {}
                _ = forward_output(reader, &mut parsed, |data| events.send(Response::new(data)).is_ok()) => {}
            }
            let mut sessions = state.0.lock().unwrap_or_else(|error| error.into_inner());
            if sessions
                .get(&key)
                .is_some_and(|sender| sender.subscribe().same_channel(&parsed))
            {
                sessions.remove(&key);
            }
        });
        Ok(writer)
    }

    pub(super) fn close(&self, owner: &str, id: &str) {
        self.0
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .remove(&(owner.into(), id.into()));
    }

    pub fn close_window(&self, owner: &str) {
        self.0
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .retain(|(label, _), _| label != owner);
    }

    pub fn shutdown(&self) {
        self.0
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .clear();
    }
}

async fn forward_output(
    mut reader: mpsc::Receiver<Vec<u8>>,
    parsed: &mut watch::Receiver<u64>,
    mut send: impl FnMut(Vec<u8>) -> bool,
) {
    let mut sent = 0;
    loop {
        if parsed
            .wait_for(|count| sent - (*count).min(sent) < IN_FLIGHT_BATCHES)
            .await
            .is_err()
        {
            return;
        }
        let Some(mut batch) = reader.recv().await else {
            break;
        };
        let deadline = Instant::now() + BATCH_DELAY;
        while batch.len() < BATCH_TARGET_BYTES {
            match timeout_at(deadline, reader.recv()).await {
                Ok(Some(chunk)) => batch.extend_from_slice(&chunk),
                _ => break,
            }
        }
        if !send(batch) {
            return;
        }
        sent += 1;
    }
    // 空帧表示退出。等尾部输出解析完成后再更新会话状态。
    if parsed.wait_for(|count| *count >= sent).await.is_ok() {
        send(Vec::new());
    }
}

#[tauri::command]
pub fn acknowledge_terminal_output(
    window: Window,
    id: String,
    parsed_batches: u64,
    state: State<'_, TerminalOutputState>,
) {
    let sessions = state.0.lock().unwrap_or_else(|error| error.into_inner());
    if let Some(sender) = sessions.get(&(window.label().into(), id)) {
        sender.send_if_modified(|count| {
            let changed = parsed_batches > *count;
            *count = (*count).max(parsed_batches);
            changed
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn output_stays_ordered_and_bounded_until_the_frontend_acknowledges_it() {
        let (input, reader) = mpsc::channel(QUEUE_CHUNKS);
        let (ack, mut parsed) = watch::channel(0);
        let (send, mut received) = mpsc::unbounded_channel();
        let task = tokio::spawn(async move {
            forward_output(reader, &mut parsed, |batch| send.send(batch).is_ok()).await;
        });
        let data: Vec<_> = (1..=11).map(|index| vec![index; READ_SIZE]).collect();
        for chunk in &data {
            input.send(chunk.clone()).await.unwrap();
        }
        drop(input);

        tokio::time::timeout(Duration::from_secs(5), async {
            for chunks in data[..8].chunks(2) {
                assert_eq!(received.recv().await.unwrap(), chunks.concat());
            }
            assert!(
                tokio::time::timeout(BATCH_DELAY * 2, received.recv())
                    .await
                    .is_err()
            );
            ack.send(4).unwrap();
            assert_eq!(received.recv().await.unwrap(), data[8..10].concat());
            assert_eq!(received.recv().await.unwrap(), data[10]);
            assert!(
                tokio::time::timeout(BATCH_DELAY * 2, received.recv())
                    .await
                    .is_err()
            );
            ack.send(6).unwrap();
            assert_eq!(received.recv().await.unwrap(), Vec::<u8>::new());
            task.await.unwrap();
        })
        .await
        .unwrap();
    }
}
