use super::*;
use tokio_tungstenite::{connect_async, tungstenite::client::IntoClientRequest};

#[test]
fn expired_frames_require_a_fresh_key_with_config() {
    let mut queue = Queue::default();
    let now = Instant::now();
    assert!(queue.push(vec![0x40], &[0x80], now));
    assert!(queue.push(vec![0], &[0x80], now));

    let later = now + MAX_AGE + Duration::from_millis(1);
    assert!(queue.pop(later).is_none());
    assert!(!queue.push(vec![0], &[0x80], later));
    assert!(queue.push(vec![0x40], &[0x81], later));
    let frame = queue.pop(later).unwrap();
    assert_eq!(frame.config.unwrap().as_ref(), &[0x81]);
    assert_eq!(frame.packet.as_ref(), &[0x40]);
    assert_eq!(queue.dropped, 3);
}

#[test]
fn queue_capacity_discards_the_dependent_chain() {
    let mut queue = Queue::default();
    let now = Instant::now();
    assert!(queue.push(vec![0x40], &[0x80], now));
    for _ in 1..MAX_FRAMES {
        assert!(queue.push(vec![0], &[0x80], now));
    }
    assert!(!queue.push(vec![0], &[0x80], now));
    assert!(queue.pop(now).is_none());
    assert!(queue.push(vec![0x40], &[0x80], now));
    assert!(queue.pop(now).unwrap().config.is_some());
}

#[tokio::test]
async fn loopback_requires_matching_origin_and_acknowledgement_before_next_packet() {
    let origin = "http://tauri.localhost";
    let (transport, address) = VideoSocket::bind("test".into(), origin.into())
        .await
        .unwrap();
    let request = |origin: &'static str| {
        let mut request = address.as_str().into_client_request().unwrap();
        request
            .headers_mut()
            .insert("origin", origin.parse().unwrap());
        request
    };
    let rejected = connect_async(request("http://example.com")).await;
    assert!(
        matches!(rejected, Err(tokio_tungstenite::tungstenite::Error::Http(response))
        if response.status().as_u16() == 403)
    );

    let (mut client, _) = connect_async(request(origin)).await.unwrap();
    assert_eq!(transport.push(vec![0x40], &[0x80]), Ok(true));
    assert_eq!(
        client.next().await.unwrap().unwrap().into_data().as_ref(),
        &[0x80]
    );
    assert!(
        timeout(Duration::from_millis(25), client.next())
            .await
            .is_err()
    );
    client.send(Message::Text("ack".into())).await.unwrap();
    assert_eq!(
        client.next().await.unwrap().unwrap().into_data().as_ref(),
        &[0x40]
    );
    client.send(Message::Close(None)).await.unwrap();

    timeout(Duration::from_secs(2), async {
        loop {
            if transport.push(vec![0x40], &[0x80]).is_err() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .expect("落回兼容通道");
}
