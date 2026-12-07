use super::*;
use axum::body::{Body, to_bytes};
use hyper::{Request, Response, body::Incoming, service::service_fn};
use hyper_util::rt::TokioIo;
use std::{
    io,
    sync::atomic::{AtomicUsize, Ordering},
    time::Instant,
};
use tokio::net::TcpListener;

// These tests observe the same bounded process-wide client cache.
static TEST_GATE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

#[derive(Default)]
struct State {
    requests: AtomicUsize,
    connections: AtomicUsize,
    writes: AtomicUsize,
    transferred: AtomicUsize,
    failures: usize,
    status: u16,
    lose_response: bool,
    stored: Mutex<Option<Vec<u8>>>,
    metadata: Mutex<Vec<(String, String)>>,
}

struct Server {
    endpoint: String,
    state: Arc<State>,
    task: tokio::task::JoinHandle<()>,
}

impl Drop for Server {
    fn drop(&mut self) {
        self.task.abort();
    }
}

impl Server {
    async fn new(state: State) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = format!("http://{}", listener.local_addr().unwrap());
        let state = Arc::new(state);
        let shared = Arc::clone(&state);
        let task = tokio::spawn(async move {
            loop {
                let (stream, _) = listener.accept().await.unwrap();
                shared.connections.fetch_add(1, Ordering::SeqCst);
                let shared = Arc::clone(&shared);
                tokio::spawn(async move {
                    let _ = hyper::server::conn::http1::Builder::new()
                        .serve_connection(
                            TokioIo::new(stream),
                            service_fn(move |request| respond(request, Arc::clone(&shared))),
                        )
                        .await;
                });
            }
        });
        Self {
            endpoint,
            state,
            task,
        }
    }

    fn store(&self) -> S3Storage {
        S3Storage::for_bucket(
            &self.endpoint,
            "auto",
            "images",
            secret("secret"),
            Duration::from_secs(25),
        )
    }
}

fn secret(value: &str) -> Secret {
    Secret {
        access_key: "test-access-key".into(),
        secret_key: value.into(),
    }
}

async fn respond(request: Request<Incoming>, state: Arc<State>) -> io::Result<Response<Body>> {
    let attempt = state.requests.fetch_add(1, Ordering::SeqCst);
    let method = request.method().clone();
    let conditional = request.headers().get("if-none-match").is_some();
    let metadata = request
        .headers()
        .iter()
        .filter(|(name, _)| name.as_str().starts_with("x-amz-meta-"))
        .map(|(name, value)| (name.to_string(), value.to_str().unwrap().to_owned()))
        .collect();
    let bytes = to_bytes(Body::new(request.into_body()), 4 * 1024 * 1024)
        .await
        .unwrap()
        .to_vec();
    state.transferred.fetch_add(bytes.len(), Ordering::SeqCst);
    if attempt < state.failures && !state.lose_response {
        return Ok(Response::builder()
            .status(state.status)
            .header("x-amz-request-id", "local-request-id")
            .body(Body::from(format!(
                "<Error><Code>{}</Code><Message>untrusted body</Message></Error>",
                if state.status == 403 {
                    "AccessDenied"
                } else {
                    "SlowDown"
                }
            )))
            .unwrap());
    }
    match method.as_str() {
        "PUT" => {
            if conditional && state.stored.lock().unwrap().is_some() {
                return Ok(Response::builder()
                    .status(412)
                    .body(Body::from("<Error><Code>PreconditionFailed</Code></Error>"))
                    .unwrap());
            }
            *state.stored.lock().unwrap() = Some(bytes);
            *state.metadata.lock().unwrap() = metadata;
            state.writes.fetch_add(1, Ordering::SeqCst);
            if attempt < state.failures && state.lose_response {
                return Err(io::Error::new(
                    io::ErrorKind::ConnectionReset,
                    "response lost after write",
                ));
            }
        }
        "GET" => {
            return Ok(Response::builder()
                .body(Body::from(state.stored.lock().unwrap().clone().unwrap()))
                .unwrap());
        }
        "HEAD" => {
            let mut response = Response::builder().header("x-amz-version-id", "version-1");
            for (name, value) in state.metadata.lock().unwrap().iter() {
                response = response.header(name, value);
            }
            return Ok(response.body(Body::empty()).unwrap());
        }
        _ => {}
    }
    Ok(Response::new(Body::empty()))
}

#[tokio::test]
async fn s3_retries_transient_errors_and_reuses_connections_across_stores() {
    let _guard = TEST_GATE.lock().await;
    let server = Server::new(State {
        failures: 2,
        status: 503,
        ..State::default()
    })
    .await;
    let bytes = vec![17; 256 * 1024];
    server
        .store()
        .put("image.webp", "image/webp", bytes.clone())
        .await
        .unwrap();
    assert_eq!(server.state.requests.load(Ordering::SeqCst), 3);
    assert_eq!(server.store().get("image.webp").await.unwrap(), bytes);
    assert_eq!(server.state.connections.load(Ordering::SeqCst), 1);
    assert_eq!(
        server.state.transferred.load(Ordering::SeqCst),
        3 * bytes.len()
    );
}

#[tokio::test]
async fn s3_retry_budget_and_permission_failures_are_bounded() {
    let _guard = TEST_GATE.lock().await;
    for (status, expected, kind) in [(503, 3, "S3_SERVICE"), (403, 1, "S3_PERMISSION")] {
        let server = Server::new(State {
            failures: usize::MAX,
            status,
            ..State::default()
        })
        .await;
        let error = server
            .store()
            .put("image.png", "image/png", vec![1])
            .await
            .unwrap_err();
        assert_eq!(error.code(), kind);
        let message = error.to_string();
        assert!(message.contains(&format!("HTTP {status}")));
        assert!(message.contains("local-request-id"));
        assert!(!message.contains("untrusted body"));
        assert_eq!(server.state.requests.load(Ordering::SeqCst), expected);
    }
    let server = Server::new(State {
        failures: usize::MAX,
        status: 503,
        ..State::default()
    })
    .await;
    assert!(server.store().delete("image.png").await.is_err());
    assert_eq!(server.state.requests.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn managed_s3_lost_response_does_not_create_duplicate_versions() {
    let _guard = TEST_GATE.lock().await;
    let server = Server::new(State {
        failures: 1,
        lose_response: true,
        ..State::default()
    })
    .await;
    let managed = crate::assets::version_cleanup::s3::Managed {
        id: "copy".into(),
        key: "generation.webp".into(),
        generation: "generation".into(),
    };
    let store = server.store();
    let version =
        crate::assets::version_cleanup::s3::put(&store, &managed, "image/webp", vec![5; 1024])
            .await
            .unwrap();
    assert_eq!(version.as_deref(), Some("version-1"));
    assert_eq!(store.get(&managed.key).await.unwrap(), vec![5; 1024]);
    assert_eq!(server.state.writes.load(Ordering::SeqCst), 1);
    assert_eq!(server.state.requests.load(Ordering::SeqCst), 4); // PUT, replay/412, HEAD, readback.
    let other = crate::assets::version_cleanup::s3::Managed {
        generation: "other".into(),
        ..managed
    };
    assert_eq!(
        crate::assets::version_cleanup::s3::put(&store, &other, "image/webp", vec![5; 1024])
            .await
            .unwrap_err()
            .code(),
        "IMAGE_CLEANUP_CHANGED"
    );
}

#[tokio::test]
async fn s3_transport_error_keeps_its_source_chain_without_request_secrets() {
    let _guard = TEST_GATE.lock().await;
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}", listener.local_addr().unwrap());
    drop(listener);
    let store = S3Storage::for_bucket(
        &endpoint,
        "auto",
        "images",
        secret("private-secret"),
        Duration::from_secs(2),
    );
    let error = store
        .put("private/path.png", "image/png", vec![1])
        .await
        .unwrap_err();
    assert!(matches!(error.code(), "S3_TIMEOUT" | "S3_NETWORK"));
    let message = error.to_string();
    assert!(message.contains("原因："));
    for value in [
        "private-secret",
        "test-access-key",
        "Authorization",
        "private/path.png",
    ] {
        assert!(!message.contains(value), "{message}");
    }
    assert!(
        !error_context(&io::Error::other(
            "connect https://host/path?X-Amz-Signature=private-secret failed"
        ))
        .contains("private-secret")
    );
}

#[tokio::test]
async fn s3_pool_reuse_is_bounded_and_changes_with_credentials_or_timeout() {
    let _guard = TEST_GATE.lock().await;
    let server = Server::new(State::default()).await;
    let first = server.store();
    assert!(Arc::ptr_eq(&first.client, &server.store().client));
    let changed = S3Storage::for_bucket(
        &server.endpoint,
        "auto",
        "images",
        secret("rotated"),
        Duration::from_secs(25),
    );
    assert!(!Arc::ptr_eq(&first.client, &changed.client));
    let changed_timeout = S3Storage::for_bucket(
        &server.endpoint,
        "auto",
        "images",
        secret("secret"),
        Duration::from_secs(1),
    );
    assert!(!Arc::ptr_eq(&first.client, &changed_timeout.client));
    for index in 0..5 {
        S3Storage::for_bucket(
            &server.endpoint,
            "auto",
            "images",
            secret(&format!("key-{index}")),
            Duration::from_secs(25),
        );
    }
    assert!(!Arc::ptr_eq(&first.client, &server.store().client));
}

#[tokio::test]
async fn s3_repeated_uploads_keep_one_pool_and_one_request_per_object() {
    let _guard = TEST_GATE.lock().await;
    let server = Server::new(State::default()).await;
    let start = Instant::now();
    let mut latencies = Vec::new();
    for index in 0..100 {
        let before = Instant::now();
        server
            .store()
            .put(&format!("{index}.webp"), "image/webp", vec![3; 256 * 1024])
            .await
            .unwrap();
        latencies.push(before.elapsed());
    }
    latencies.sort_unstable();
    assert_eq!(server.state.requests.load(Ordering::SeqCst), 100);
    assert_eq!(server.state.connections.load(Ordering::SeqCst), 1);
    assert_eq!(
        server.state.transferred.load(Ordering::SeqCst),
        100 * 256 * 1024
    );
    eprintln!(
        "S3 loopback: 100 x 256KiB, elapsed={:?}, p50={:?}, p95={:?}, p99={:?}, requests=100, connections=1, uploaded=25MiB",
        start.elapsed(),
        latencies[49],
        latencies[94],
        latencies[98]
    );
}
