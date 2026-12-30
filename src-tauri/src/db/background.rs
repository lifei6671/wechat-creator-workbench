use super::{AppError, Result};
use rusqlite::{Connection, OpenFlags, hooks::Wal, wal::CheckpointMode};
use std::{
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicI32, Ordering},
        mpsc,
    },
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};

const IDLE: Duration = Duration::from_millis(900);
const BUSY_IDLE: Duration = Duration::from_millis(250);
const MAX_DELAY: Duration = Duration::from_secs(4);
const TARGET: i32 = 1000;
const HIGH_WATER: i32 = 4096;

#[derive(Default)]
struct State {
    frames: AtomicI32,
    stop: AtomicBool,
}

pub(super) struct Worker {
    state: Arc<State>,
    wake: mpsc::SyncSender<()>,
    handle: Option<JoinHandle<()>>,
}

impl Worker {
    pub(super) fn start(writer: &mut Connection) -> Result<Option<Self>> {
        let Some(path) = writer.path().filter(|p| !p.is_empty()) else {
            return Ok(None);
        };
        let conn = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_WRITE)?;
        conn.busy_timeout(Duration::ZERO)?;
        conn.pragma_update(None, "synchronous", "FULL")?;
        conn.pragma_update(None, "wal_autocheckpoint", 0)?;
        let state = Arc::new(State::default());
        let (wake, events) = mpsc::sync_channel(1);
        let task = Arc::clone(&state);
        let handle = thread::Builder::new()
            .name("workspace-maintenance".into())
            .spawn(move || run(conn, task, events))
            .map_err(|e| AppError::new("DATABASE", format!("无法启动数据库维护线程：{e}")))?;
        let worker = Self {
            state: state.clone(),
            wake: wake.clone(),
            handle: Some(handle),
        };
        // Replaces SQLite's inline auto-checkpoint. Never do I/O or wait for
        // queue capacity here: SQLite is still returning from COMMIT.
        writer.wal_hook(Some(move |_: &mut Wal, pages: i32| {
            state.frames.store(pages, Ordering::Release);
            let _ = wake.try_send(());
            Ok(())
        }))?;
        let _ = worker.wake.try_send(());
        Ok(Some(worker))
    }
}

impl Drop for Worker {
    fn drop(&mut self) {
        self.state.stop.store(true, Ordering::Release);
        let _ = self.wake.try_send(());
        if let Some(handle) = self.handle.take()
            && handle.join().is_err()
        {
            eprintln!("workspace maintenance worker panicked");
        }
    }
}

fn run(conn: Connection, state: Arc<State>, events: mpsc::Receiver<()>) {
    let mut retry = None;
    let mut next_allowed = Instant::now();
    while !state.stop.load(Ordering::Acquire) {
        match retry {
            None => {
                if events.recv().is_err() {
                    break;
                }
            }
            Some(delay) => {
                let _ = events.recv_timeout(delay);
            }
        }
        let deadline = Instant::now() + MAX_DELAY;
        // A successful PASSIVE can leave a large WAL until a writer is able
        // to restart it. Avoid another disk flush for every few new frames.
        while !state.stop.load(Ordering::Acquire) {
            let pages = state.frames.load(Ordering::Acquire);
            let idle = if pages >= HIGH_WATER {
                break;
            } else if pages >= TARGET {
                BUSY_IDLE
            } else {
                IDLE
            };
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() || events.recv_timeout(idle.min(left)).is_err() {
                break;
            }
        }
        if state.stop.load(Ordering::Acquire) {
            break;
        }
        let pages = state.frames.load(Ordering::Acquire);
        let now = Instant::now();
        if now < next_allowed {
            retry = Some(next_allowed - now);
            continue;
        }
        let indexed = crate::search_index::flush_pending(&conn);
        if let Err(e) = &indexed
            && !matches!(
                e.sqlite_error_code(),
                Some(rusqlite::ErrorCode::DatabaseBusy | rusqlite::ErrorCode::DatabaseLocked)
            )
        {
            eprintln!("workspace search.flush: {e}");
        }
        let started = Instant::now();
        match conn.wal_checkpoint_v2(Some("main"), CheckpointMode::PASSIVE) {
            Ok((total, done)) => {
                let elapsed = started.elapsed();
                if elapsed.as_millis() >= 50 || total >= HIGH_WATER {
                    eprintln!(
                        "workspace task=wal.passive elapsed={}ms frames={total} backfilled={done}",
                        elapsed.as_millis()
                    );
                }
                retry = (indexed.is_err() || total > done).then_some(if pages >= HIGH_WATER {
                    BUSY_IDLE
                } else {
                    Duration::from_secs(2)
                });
            }
            Err(e) => {
                eprintln!("workspace wal.passive: {e}");
                retry = Some(Duration::from_secs(2));
            }
        }
        next_allowed = Instant::now() + retry.unwrap_or(BUSY_IDLE);
    }
}

#[cfg(test)]
mod tests;
