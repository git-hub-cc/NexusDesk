use super::*;

#[tokio::test]
async fn output_stays_ordered_and_bounded_until_the_frontend_acknowledges_it() {
    let chunks_per_batch = BATCH_TARGET_BYTES / READ_SIZE;
    let chunk_count = 5 * chunks_per_batch + 3;
    let (input, reader) = mpsc::channel(chunk_count);
    let data: Vec<_> = (0..chunk_count)
        .map(|index| vec![index as u8; READ_SIZE])
        .collect();
    for chunk in &data {
        input.send(chunk.clone()).await.unwrap();
    }
    drop(input);

    let (ack, mut parsed) = watch::channel(0);
    let (send, mut received) = mpsc::unbounded_channel();
    let task = tokio::spawn(async move {
        forward_output(reader, &mut parsed, "test", |batch| {
            send.send(batch).is_ok()
        })
        .await;
    });
    tokio::time::timeout(Duration::from_secs(5), async {
        let mut batches = data.chunks(chunks_per_batch);
        for chunks in batches.by_ref().take(4) {
            assert_eq!(received.recv().await.unwrap(), chunks.concat());
        }
        assert!(
            tokio::time::timeout(BATCH_DELAY * 2, received.recv())
                .await
                .is_err()
        );
        ack.send(4).unwrap();
        for chunks in batches {
            assert_eq!(received.recv().await.unwrap(), chunks.concat());
        }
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
