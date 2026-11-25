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
                _ = forward_output(reader, &mut parsed, &key.1, |data| events.send(Response::new(data)).is_ok()) => {}
            }
            log::info!(target: "terminal", "session output forwarder ended id={} owner={} parsed_batches={}", key.1, key.0, *parsed.borrow());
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
    id: &str,
    mut send: impl FnMut(Vec<u8>) -> bool,
) {
    let mut sent = 0;
    loop {
        if !wait_for_acknowledgement(parsed, sent, IN_FLIGHT_BATCHES, id).await {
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
        let batch_bytes = batch.len();
        if !send(batch) {
            return;
        }
        sent += 1;
        if sent % 32 == 1 {
            log::debug!(target: "terminal", "session output batch sent id={id} sent={sent} parsed={} bytes={batch_bytes}", *parsed.borrow());
        }
    }
    // 空帧表示退出。等尾部输出解析完成后再更新会话状态。
    if wait_for_acknowledgement(parsed, sent, 1, id).await {
        send(Vec::new());
    }
}

async fn wait_for_acknowledgement(
    parsed: &mut watch::Receiver<u64>,
    sent: u64,
    capacity: u64,
    id: &str,
) -> bool {
    let started = Instant::now();
    loop {
        match tokio::time::timeout(
            Duration::from_secs(5),
            parsed.wait_for(|count| sent - (*count).min(sent) < capacity),
        )
        .await
        .map(|result| result.is_ok())
        {
            Ok(open) => {
                if started.elapsed() >= Duration::from_millis(500) {
                    log::info!(target: "terminal", "session output acknowledgement resumed id={id} sent={sent} parsed={} elapsed_ms={} open={open}", *parsed.borrow(), started.elapsed().as_millis());
                }
                return open;
            }
            Err(_) => {
                log::warn!(target: "terminal", "session output acknowledgement stalled id={id} sent={sent} parsed={} elapsed_ms={}", *parsed.borrow(), started.elapsed().as_millis())
            }
        }
    }
}

#[tauri::command]
pub fn acknowledge_terminal_output(
    window: Window,
    id: String,
    parsed_batches: u64,
    state: State<'_, TerminalOutputState>,
) {
    let now = std::time::Instant::now();
    let sessions = state.0.lock().unwrap_or_else(|error| error.into_inner());
    let key = (window.label().into(), id);
    if let Some(sender) = sessions.get(&key) {
        let previous = *sender.borrow();
        sender.send_if_modified(|count| {
            let changed = parsed_batches > *count;
            *count = (*count).max(parsed_batches);
            changed
        });
        if parsed_batches > previous
            && (parsed_batches - previous >= 32 || parsed_batches % 32 == 0)
        {
            log::debug!(target: "terminal", "session output acknowledged id={} previous={previous} parsed={parsed_batches} elapsed_us={}", key.1, now.elapsed().as_micros());
        }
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
            forward_output(reader, &mut parsed, "test", |batch| {
                send.send(batch).is_ok()
            })
            .await;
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

    #[tokio::test]
    async fn closing_acknowledgements_releases_a_blocked_output_queue() {
        let (input, reader) = mpsc::channel(1);
        let (ack, mut parsed) = watch::channel(0);
        let task = tokio::spawn(async move {
            forward_output(reader, &mut parsed, "cancel-test", |_| true).await;
        });
        for _ in 0..4 {
            input.send(vec![0; BATCH_TARGET_BYTES]).await.unwrap();
        }
        input.send(vec![0; BATCH_TARGET_BYTES]).await.unwrap();
        drop(ack);
        tokio::time::timeout(Duration::from_secs(1), task)
            .await
            .unwrap()
            .unwrap();
        assert!(input.send(vec![0]).await.is_err());
    }
}
