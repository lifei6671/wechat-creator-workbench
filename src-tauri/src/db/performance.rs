use super::{Duration, LockTiming, Workspace, checkpoint};
use std::{cell::RefCell, collections::BTreeMap};

type Samples = BTreeMap<&'static str, Vec<Duration>>;
thread_local! {
    static STATS: RefCell<Option<Samples>> = const {RefCell::new(None)};
}

pub(super) fn record(timing: &LockTiming, held: Duration) {
    STATS.with(|s| {
        if let Some(samples) = &mut *s.borrow_mut() {
            if let Some(tx) = &timing.maintenance {
                let label = match tx.task {
                    "sync.plan" => "plan",
                    "sync.apply_outcome" => "receipt",
                    "sync.stage_outbox" => "outbox",
                    name if name.contains("save_entry") => "save",
                    _ => "other",
                };
                samples.entry(label).or_default().push(held);
                samples.entry("write").or_default().push(held);
                samples.entry("commit").or_default().push(tx.commit);
            } else {
                samples.entry("read_wait").or_default().push(timing.waited);
                samples.entry("read_hold").or_default().push(held);
            }
        }
    });
}

pub(crate) fn begin() {
    STATS.with(|s| *s.borrow_mut() = Some(Samples::new()));
}

pub(crate) fn finish() -> Samples {
    STATS.with(|s| s.take().unwrap())
}

pub(crate) fn configure(db: &Workspace, inline: bool) {
    let mut locked = db.lock();
    locked.background = None;
    let conn = locked.conn.as_mut().unwrap();
    checkpoint(conn).unwrap();
    if inline {
        *db.reader.lock().unwrap() = None;
        // Exercise the same save code with the former two inline FTS writes
        // and SQLite's default in-COMMIT checkpoint.
        conn.pragma_update(None, "wal_autocheckpoint", 1000)
            .unwrap();
        conn.execute_batch(
            "CREATE TEMP TRIGGER force_immediate BEFORE INSERT ON pending_search
            BEGIN SELECT RAISE(IGNORE); END;",
        )
        .unwrap();
    } else {
        locked.background = super::background::Worker::start(conn).unwrap();
    }
}
