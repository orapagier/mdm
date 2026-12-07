//! Exercise queue admission and bulk controls using a browser-supplied file.
#![cfg(unix)]

use mdm_core::engine::{job_from_url, Engine};
use mdm_core::model::{Queue, Settings, Status};
use std::time::Duration;

#[tokio::test]
async fn a_closed_queue_keeps_its_files_through_pause_and_resume() {
    let mut random = [0u8; 8];
    getrandom::fill(&mut random).unwrap();
    let root = std::env::temp_dir().join(format!("mdm-queue-{:x}", u64::from_ne_bytes(random)));
    std::fs::create_dir(&root).unwrap();
    for key in [
        "XDG_DATA_HOME",
        "XDG_CONFIG_HOME",
        "XDG_CACHE_HOME",
        "XDG_RUNTIME_DIR",
    ] {
        std::env::set_var(key, &root);
    }
    let engine = Engine::start(Settings {
        download_dir: root.to_string_lossy().into_owned(),
        categorize: false,
        notify: false,
        ytdlp_auto_update: false,
        ..Settings::default()
    })
    .await
    .unwrap();
    let mut queue = Queue {
        name: "Evening".into(),
        enabled: false,
        ..Queue::default()
    };
    engine.save_queue(&queue).unwrap();

    let mut held = job_from_url("https://example.invalid/one-use");
    held.queue = Some(queue.name.clone());
    assert!(engine
        .preempt(held)
        .await
        .unwrap_err()
        .to_string()
        .contains("queue is closed"));

    let mut file = job_from_url("blob:https://example.invalid/download");
    file.filename = "example.txt".into();
    file.data = Some("TURN".into());
    file.queue = Some(queue.name.clone());
    let id = engine.submit(file).await.unwrap();
    engine.pause_all().await.unwrap();
    assert_eq!(engine.download(id).unwrap().status, Status::Paused);
    engine.resume_all().await.unwrap();
    assert_eq!(engine.download(id).unwrap().status, Status::Queued);

    queue.enabled = true;
    let mut snapshots = engine.subscribe();
    engine.save_queue(&queue).unwrap();
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let snapshot = snapshots.recv().await.unwrap();
            if snapshot
                .downloads
                .iter()
                .any(|d| d.id == id && d.status == Status::Complete)
            {
                break;
            }
        }
    })
    .await
    .unwrap();
    assert_eq!(std::fs::read(root.join("example.txt")).unwrap(), b"MDM");
    std::fs::remove_dir_all(root).unwrap();
}
