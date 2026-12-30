mod background;
#[cfg(test)]
pub(crate) mod performance;

use rusqlite::{
    Connection, OpenFlags, OptionalExtension, Transaction, TransactionBehavior, params,
};
use serde::{Serialize, de::DeserializeOwned};
use std::{
    path::Path,
    sync::{Mutex, MutexGuard},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use uuid::Uuid;

pub type Result<T> = std::result::Result<T, AppError>;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppError {
    code: &'static str,
    message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    current_version: Option<i64>,
}

impl AppError {
    pub fn code(&self) -> &'static str {
        self.code
    }
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            current_version: None,
        }
    }

    pub fn invalid(message: impl Into<String>) -> Self {
        Self::new("INVALID_INPUT", message)
    }

    pub fn conflict(version: i64) -> Self {
        Self {
            current_version: Some(version),
            ..Self::new("VERSION_CONFLICT", "内容已有新版本")
        }
    }
}

impl std::fmt::Display for AppError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.code, self.message)
    }
}
impl std::error::Error for AppError {}
impl From<rusqlite::Error> for AppError {
    fn from(error: rusqlite::Error) -> Self {
        match error {
            rusqlite::Error::QueryReturnedNoRows => Self::new("NOT_FOUND", "找不到这条记录"),
            error => Self::new("DATABASE", format!("数据库操作失败：{error}")),
        }
    }
}

#[derive(PartialEq)]
enum Phase {
    Running,
    SavingForExit,
    Cleaning,
    Exiting,
}

#[derive(PartialEq)]
enum WriteKind {
    Content,
    EditorSave,
    Analytics,
    Maintenance,
}

pub struct Workspace {
    reader: Mutex<Option<Connection>>,
    database: Mutex<Database>,
    exit_committed: std::sync::atomic::AtomicBool,
}

struct DatabaseGuard<'a> {
    guard: MutexGuard<'a, Database>,
    // Drop the database guard before emitting slow-operation diagnostics.
    _timing: LockTiming,
}

#[derive(Default)]
struct MaintenanceTiming {
    task: &'static str,
    begin: Duration,
    work: Duration,
    commit: Duration,
    restore: Duration,
    wal: Option<(i32,i32)>,
}

struct LockTiming {
    maintenance: Option<MaintenanceTiming>,
    acquired: std::time::Instant,
    waited: Duration,
    caller: &'static std::panic::Location<'static>,
}

impl std::ops::Deref for DatabaseGuard<'_> {
    type Target = Database;
    fn deref(&self) -> &Database { &self.guard }
}
impl std::ops::DerefMut for DatabaseGuard<'_> {
    fn deref_mut(&mut self) -> &mut Database { &mut self.guard }
}
impl LockTiming {
    fn slow_log(&self, held: Duration) -> Option<String> {
        if held.max(self.waited) < Duration::from_millis(50) {
            return None;
        }
        let detail = self.maintenance.as_ref().map(|m| {
            let mut detail = format!(" task={} begin={}ms work={}ms commit={}ms", m.task,
                m.begin.as_millis(), m.work.as_millis(), m.commit.as_millis());
            if let Some((frames, done)) = m.wal {
                detail.push_str(&format!(" wal_frames={frames} backfilled={done}"));
            }
            if !m.restore.is_zero() {
                detail.push_str(&format!(" restore={}ms", m.restore.as_millis()));
            }
            detail
        }).unwrap_or_default();
        Some(format!("workspace {} wait={}ms hold={}ms{detail}", self.caller, self.waited.as_millis(), held.as_millis()))
    }
}

impl Drop for LockTiming {
    fn drop(&mut self) {
        let held = self.acquired.elapsed();
        #[cfg(test)]
        performance::record(self, held);
        if let Some(line) = self.slow_log(held) {
            eprintln!("{line}");
        }
    }
}

pub struct Database {
    search_worker: Option<crate::search_index::Worker>,
    background: Option<background::Worker>,
    assets_root: Option<std::path::PathBuf>,
    conn: Option<Connection>,
    phase: Phase,
    running: tokio_util::sync::CancellationToken,
}

fn closed() -> AppError {
    AppError::new("EXIT_PENDING", "数据库已关闭，应用正在重启")
}

const ENTRY_SOURCE_DETAILS: &str = include_str!("../migrations/0023_entry_source_details.sql");
const TIMELINE_ENTRY_PINS: &str = include_str!("../migrations/0023_timeline_entry_pins.sql");
const EXTERNAL_ARTICLES: &str = include_str!("../migrations/0024_external_articles.sql");
const PREVIEW_MIGRATIONS: &[&str] = &[ENTRY_SOURCE_DETAILS, TIMELINE_ENTRY_PINS, EXTERNAL_ARTICLES];
const BEFORE_SOURCE_MIGRATIONS: i64 = 22;

const MIGRATIONS: &[&str] = &[
    include_str!("../migrations/0001_initial.sql"),
    include_str!("../migrations/0002_assets.sql"),
    include_str!("../migrations/0003_wechat.sql"),
    include_str!("../migrations/0004_ai.sql"),
    include_str!("../migrations/0005_category_icons.sql"),
    include_str!("../migrations/0006_folder_icon_set.sql"),
    include_str!("../migrations/0007_wechat_import_origin.sql"),
    include_str!("../migrations/0008_entry_folder_order.sql"),
    include_str!("../migrations/0009_default_folders.sql"),
    include_str!("../migrations/0010_asset_retention.sql"),
    include_str!("../migrations/0011_hosted_image_hash.sql"),
    include_str!("../migrations/0012_ai_chat.sql"),
    include_str!("../migrations/0013_ai_conversations.sql"),
    include_str!("../migrations/0014_ai_current_thread.sql"),
    include_str!("../migrations/0015_entry_pins.sql"),
    include_str!("../migrations/0016_collection_canvas.sql"),
    include_str!("../migrations/0017_collection_node_color.sql"),
    include_str!("../migrations/0018_collection_node_custom_color.sql"),
    include_str!("../migrations/0019_collection_node_web.sql"),
    include_str!("../migrations/0020_sync.sql"),
    include_str!("../migrations/0021_content_sync.sql"),
    include_str!("../migrations/0022_canvas_sync.sql"),
    TIMELINE_ENTRY_PINS,
    EXTERNAL_ARTICLES,
    ENTRY_SOURCE_DETAILS,
    include_str!("../migrations/0026_sync_reconciliation.sql"),
    include_str!("../migrations/0027_trash_retention.sql"),
    include_str!("../migrations/0028_category_icon_color.sql"),
    include_str!("../migrations/0029_publication_platforms.sql"),
    include_str!("../migrations/0030_wechat_publication.sql"),
    include_str!("../migrations/0031_word_search.sql"),
    include_str!("../migrations/0032_background_word_search.sql"),
    include_str!("../migrations/0033_wechat_author_options.sql"),
    include_str!("../migrations/0034_sync_baseline_failure.sql"),
    include_str!("../migrations/0035_sync_issue_codes.sql"),
    include_str!("../migrations/0036_editor_recovery.sql"),
    include_str!("../migrations/0037_asset_lifecycle.sql"),
    include_str!("../migrations/0038_image_canvas.sql"),
    include_str!("../migrations/0039_image_version_cleanup.sql"),
    include_str!("../migrations/0040_image_public_registration.sql"),
    include_str!("../migrations/0041_public_protection_upsert.sql"),
    include_str!("../migrations/0042_client_sync_planning.sql"),
    include_str!("../migrations/0043_entry_author.sql"),
    include_str!("../migrations/0044_wechat_analytics.sql"),
    include_str!("../migrations/0045_analytics_sync.sql"),
    include_str!("../migrations/0046_pending_search.sql"),
];
pub const SCHEMA_VERSION: i64 = MIGRATIONS.len() as i64;

impl Workspace {
    pub fn open(path: &Path) -> Result<Self> {
        Self::initialize(Connection::open(path)?)
    }

    pub fn open_existing(path: &Path) -> Result<Self> {
        let conn = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_WRITE)?;
        let version = conn.pragma_query_value::<i64, _>(None, "user_version", |row| row.get(0))?;
        if !(1..=SCHEMA_VERSION).contains(&version) {
            return Err(AppError::new(
                "BACKUP_SCHEMA",
                format!("不支持数据库版本 {version}"),
            ));
        }
        Self::initialize(conn)
    }

    fn initialize(mut conn: Connection) -> Result<Self> {
        conn.busy_timeout(Duration::from_secs(2))?;
        conn.pragma_update(None, "foreign_keys", true)?;
        conn.pragma_update(None, "journal_mode", "WAL")?;
        conn.pragma_update(None, "synchronous", "FULL")?;

        let version = conn.pragma_query_value::<i64, _>(None, "user_version", |row| row.get(0))?;
        if !(0..=SCHEMA_VERSION).contains(&version) {
            return Err(AppError::new(
                "DATABASE",
                format!("不支持数据库版本 {version}"),
            ));
        }
        migrate(&mut conn, version, SCHEMA_VERSION)?;
        crate::search_index::prepare_empty(&conn)?;
        check_integrity(&conn)?;
        crate::assets::version_cleanup::prepare_connection(&conn)?;
        crate::assets::version_cleanup::prepare_restore_tracking(&conn)?;
        Ok(Self {
            reader: Mutex::new(Self::open_reader(&conn)?),
            database: Mutex::new(Database {
                search_worker: None,
                background: background::Worker::start(&mut conn)?,
                assets_root: None,
                conn: Some(conn),
                phase: Phase::Running,
                running: tokio_util::sync::CancellationToken::new(),
            }),
            exit_committed: false.into(),
        })
    }

    #[track_caller]
    fn lock(&self) -> DatabaseGuard<'_> {
        let start = std::time::Instant::now();
        let guard = self.database.lock().expect("workspace database lock poisoned");
        let acquired = std::time::Instant::now();
        DatabaseGuard {
            guard,
            _timing: LockTiming {
                maintenance: None,
                acquired,
                waited: acquired - start,
                caller: std::panic::Location::caller(),
            },
        }
    }

    fn open_reader(writer: &Connection) -> Result<Option<Connection>> {
        let Some(path) = writer.path().filter(|path| !path.is_empty()) else {
            return Ok(None);
        };
        let reader = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
        reader.busy_timeout(Duration::from_secs(2))?;
        Ok(Some(reader))
    }

    // Pure UI reads can use the last committed WAL snapshot during a write.
    // Never acquire the writer mutex while holding the reader mutex.
    #[track_caller]
    pub(crate) fn read_snapshot<T>(&self, operation: impl FnOnce(&Connection) -> Result<T>) -> Result<T> {
        let start = std::time::Instant::now();
        let reader = self.reader.lock().expect("workspace reader lock poisoned");
        if let Some(conn) = reader.as_ref() {
            let acquired = std::time::Instant::now();
            let timing = LockTiming {
                maintenance: None,
                acquired,
                waited: acquired - start,
                caller: std::panic::Location::caller(),
            };
            let result = conn.unchecked_transaction().map_err(AppError::from)
                .and_then(|tx| operation(&tx));
            drop(reader);
            drop(timing);
            return result;
        }
        drop(reader);
        self.read(|conn| {
            let tx = conn.unchecked_transaction()?;
            operation(&tx)
        })
    }

    #[track_caller]
    pub fn read<T>(&self, operation: impl FnOnce(&Connection) -> Result<T>) -> Result<T> {
        operation(self.lock().conn.as_ref().ok_or_else(closed)?)
    }

    pub(crate) fn start_search_index(&self, notify: impl Fn() + Send + Sync + 'static) -> Result<()> {
        let mut db = self.lock();
        let conn = db.conn.as_ref().ok_or_else(closed)?;
        if crate::search_index::state(conn)?.table.is_some() { return Ok(()); }
        let path = conn.path().filter(|path| !path.is_empty())
            .ok_or_else(|| AppError::invalid("后台索引需要文件工作区"))?;
        let path = std::path::PathBuf::from(path);
        db.search_worker.get_or_insert_with(|| crate::search_index::Worker::start(path, notify));
        Ok(())
    }

    pub(crate) fn search_index_error(&self) -> Option<String> {
        self.lock().search_worker.as_ref().and_then(crate::search_index::Worker::error)
    }

    #[track_caller]
    pub fn read_running<T>(&self, operation: impl FnOnce(&Connection) -> Result<T>) -> Result<T> {
        let db = self.lock();
        if db.phase != Phase::Running {
            return Err(AppError::new("EXIT_PENDING", "正在保存并退出"));
        }
        operation(db.conn.as_ref().ok_or_else(closed)?)
    }

    #[track_caller]
    pub fn setting<T: DeserializeOwned>(&self, key: &str) -> Result<Option<T>> {
        self.read(|conn| {
            conn.query_row(
                "SELECT value FROM app_settings WHERE key=?1",
                [key],
                |row| row.get::<_, String>(0),
            )
            .optional()?
            .map(|value| {
                serde_json::from_str(&value)
                    .map_err(|_| AppError::new("SETTINGS", "无法读取已保存的设置"))
            })
            .transpose()
        })
    }

    #[track_caller]
    pub fn set_setting<T: Serialize>(&self, key: &str, value: &T) -> Result<()> {
        self.set_setting_with(key, value, || Ok(()))
    }

    #[track_caller]
    pub fn set_setting_with<T: Serialize>(
        &self,
        key: &str,
        value: &T,
        apply: impl FnOnce() -> Result<()>,
    ) -> Result<()> {
        let value =
            serde_json::to_string(value).map_err(|_| AppError::new("SETTINGS", "无法保存设置"))?;
        self.write(|tx| {
            tx.execute("INSERT INTO app_settings VALUES (?1,?2) ON CONFLICT(key) DO UPDATE SET value=excluded.value", params![key, value])?;
            apply()
        })
    }

    #[track_caller]
    pub fn write<T>(&self, operation: impl FnOnce(&Transaction<'_>) -> Result<T>) -> Result<T> {
        self.transaction(WriteKind::Content, operation)
    }

    #[track_caller]
    pub(crate) fn write_analytics<T>(
        &self,
        operation: impl FnOnce(&Transaction<'_>) -> Result<T>,
    ) -> Result<T> {
        self.transaction(WriteKind::Analytics, operation)
    }

    pub(crate) fn bind_assets_root(&self, root: &Path) {
        self.lock().assets_root = Some(root.to_owned());
    }

    #[track_caller]
    pub fn save<T>(&self, operation: impl FnOnce(&Transaction<'_>) -> Result<T>) -> Result<T> {
        self.transaction(WriteKind::EditorSave, operation)
    }

    #[track_caller]
    pub(crate) fn maintenance<T>(
        &self,
        operation: impl FnOnce(&Transaction<'_>) -> Result<T>,
    ) -> Result<T> {
        let task = std::any::type_name_of_val(&operation).trim_end_matches("::{{closure}}");
        self.maintenance_named(task, operation)
    }

    #[track_caller]
    pub(crate) fn maintenance_named<T>(
        &self,
        task: &'static str,
        operation: impl FnOnce(&Transaction<'_>) -> Result<T>,
    ) -> Result<T> {
        self.transaction_named(WriteKind::Maintenance, task, operation)
    }

    #[track_caller]
    pub(crate) fn write_named<T>(
        &self,
        task: &'static str,
        operation: impl FnOnce(&Transaction<'_>) -> Result<T>,
    ) -> Result<T> {
        self.transaction_named(WriteKind::Content, task, operation)
    }

    #[track_caller]
    pub(crate) fn cleanup_assets<T>(&self, operation: impl FnOnce(&Transaction<'_>) -> Result<T>) -> Result<Option<T>> {
        let mut db = self.lock();
        if db.phase != Phase::Cleaning { return Ok(None); }
        let tx = db.conn.as_mut().ok_or_else(closed)?.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let result = operation(&tx)?;
        tx.commit()?;
        Ok(Some(result))
    }

    #[track_caller]
    fn transaction<T>(
        &self,
        kind: WriteKind,
        operation: impl FnOnce(&Transaction<'_>) -> Result<T>,
    ) -> Result<T> {
        let task = std::any::type_name_of_val(&operation).trim_end_matches("::{{closure}}");
        self.transaction_named(kind, task, operation)
    }

    #[track_caller]
    fn transaction_named<T>(
        &self,
        kind: WriteKind,
        task: &'static str,
        operation: impl FnOnce(&Transaction<'_>) -> Result<T>,
    ) -> Result<T> {
        let mut db = self.lock();
        if kind != WriteKind::Maintenance && db.phase != Phase::Running
            && !(kind == WriteKind::EditorSave && db.phase == Phase::SavingForExit)
        {
            return Err(AppError::new("EXIT_PENDING", "正在保存并退出"));
        }
        let assets_root = match kind {
            WriteKind::Content | WriteKind::EditorSave => db.assets_root.clone(),
            _ => None,
        };
        let acquired = db._timing.acquired;
        let timing = db._timing.maintenance.insert(MaintenanceTiming { task, ..Default::default() });
        let conn = db.guard.conn.as_mut().ok_or_else(closed)?;
        let start = std::time::Instant::now();
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate);
        timing.begin = start.elapsed();
        let tx = tx?;
        let start = std::time::Instant::now();
        let result = operation(&tx);
        timing.work = start.elapsed();
        let result = result?;
        if let Some(root) = assets_root {
            let start = std::time::Instant::now();
            let restored = crate::assets::version_cleanup::restore_changed_references(&tx, &root);
            timing.restore = start.elapsed();
            restored?;
        }
        let start = std::time::Instant::now();
        let committed = tx.commit();
        timing.commit = start.elapsed();
        committed?;
        if acquired.elapsed() >= Duration::from_millis(50) {
            timing.wal = conn.wal_checkpoint_v2(Some("main"), rusqlite::wal::CheckpointMode::NOOP).ok();
        }
        Ok(result)
    }

    pub fn begin_exit(&self) {
        let mut db = self.lock();
        db.phase = Phase::SavingForExit;
        self.exit_committed.store(false, std::sync::atomic::Ordering::Release);
        db.running.cancel();
        *self.reader.lock().expect("workspace reader lock poisoned") = None;
        db.background = None;
        if let Some(worker) = &mut db.search_worker { worker.stop(); }
    }
    pub fn cancel_exit(&self) {
        let mut db = self.lock();
        db.phase = Phase::Running;
        self.exit_committed.store(false, std::sync::atomic::Ordering::Release);
        if db.running.is_cancelled() {
            db.running = tokio_util::sync::CancellationToken::new();
        }
        if let Some(conn) = db.conn.as_ref() {
            let mut reader = self.reader.lock().expect("workspace reader lock poisoned");
            if reader.is_none() {
                match Self::open_reader(conn) {
                    Ok(reopened) => *reader = reopened,
                    Err(err) => eprintln!("workspace reader restart: {err}"),
                }
            }
        }
        if db.background.is_none() && let Some(conn) = db.conn.as_mut() {
            match background::Worker::start(conn) {
                Ok(worker) => db.background = worker,
                Err(err) => {
                    eprintln!("workspace maintenance restart: {err}");
                    if let Err(err) = conn.pragma_update(None, "wal_autocheckpoint", 1000) {
                        eprintln!("workspace auto-checkpoint: {err}");
                    }
                }
            }
        }
        if let Some(worker) = &mut db.search_worker { worker.resume(); }
    }
    pub(crate) fn running_lifetime(&self) -> tokio_util::sync::CancellationToken {
        self.lock().running.clone()
    }
    pub fn start_cleaning(&self) {
        self.lock().phase = Phase::Cleaning;
    }
    pub fn prepare_update_install(&self) -> Result<()> {
        let mut db = self.lock();
        if db.phase != Phase::SavingForExit {
            return Err(AppError::new("UPDATE_PHASE", "请先保存并停止工作区"));
        }
        if let Some(worker) = &mut db.search_worker { worker.stop(); }
        checkpoint(db.conn.as_ref().ok_or_else(closed)?)?;
        db.phase = Phase::Cleaning;
        Ok(())
    }
    pub fn finish_exit(&self) {
        let mut db = self.lock();
        if let Some(worker) = &mut db.search_worker { worker.stop(); }
        *self.reader.lock().expect("workspace reader lock poisoned") = None;
        db.background = None;
        if let Some(conn) = &db.conn && let Err(err) = checkpoint(conn) {
            eprintln!("workspace exit checkpoint: {err}");
        }
        db.phase = Phase::Exiting;
        self.exit_committed.store(true, std::sync::atomic::Ordering::Release);
    }
    pub fn exit_committed(&self) -> bool {
        self.exit_committed.load(std::sync::atomic::Ordering::Acquire)
    }

    pub fn close_for_restore(&self, mark: impl FnOnce() -> Result<()>) -> Result<()> {
        let mut db = self.lock();
        if db.phase != Phase::SavingForExit {
            return Err(AppError::new(
                "RESTORE_PHASE",
                "请先保存并停止工作区，再重启恢复",
            ));
        }
        if let Some(worker) = &mut db.search_worker { worker.stop(); }
        let conn = db.conn.as_ref().ok_or_else(closed)?;
        checkpoint(conn)?;
        mark()?;
        let conn = db
            .conn
            .take()
            .expect("workspace connection was checkpointed");
        if let Err((conn, error)) = conn.close() {
            db.conn = Some(conn);
            return Err(error.into());
        }
        db.search_worker = None;
        db.phase = Phase::Exiting;
        self.exit_committed.store(true, std::sync::atomic::Ordering::Release);
        Ok(())
    }

    pub(crate) fn relocate_storage(
        &self,
        source: &Path,
        relocate: impl FnOnce() -> Result<()>,
    ) -> Result<()> {
        self.close_for_restore(|| Ok(()))?;
        if let Err(error) = relocate() {
            let reopened = Self::open_existing(&source.join("content.db"))?;
            reopened.begin_exit();
            let mut db = self.lock();
            let mut source = reopened.lock();
            db.conn = source.conn.take();
            db.phase = Phase::SavingForExit;
            self.exit_committed.store(false, std::sync::atomic::Ordering::Release);
            return Err(error);
        }
        Ok(())
    }
}

fn migrate(conn: &mut Connection, from: i64, to: i64) -> Result<()> {
    // The first sync-merge build inserted source details ahead of two shipped migrations.
    let preview = (23..=24).contains(&from)
        && conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_info('entries') WHERE name='source_details')",
            [],
            |row| row.get::<_, bool>(0),
        )?;
    apply_migrations(conn, from, to, preview)
}

fn apply_migrations(conn: &mut Connection, from: i64, to: i64, preview: bool) -> Result<()> {
    crate::search_index::register(conn)?;
    for (version, sql) in (from + 1..=to).zip(&MIGRATIONS[from as usize..to as usize]) {
        let sql = if preview && (23..=25).contains(&version) {
            PREVIEW_MIGRATIONS[(version - BEFORE_SOURCE_MIGRATIONS - 1) as usize]
        } else {
            sql
        };
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        // Copying existing source metadata leaves the synced document unchanged.
        let suspend_capture = sql == ENTRY_SOURCE_DETAILS
            && tx.query_row("SELECT capture FROM sync_progress WHERE id=1", [], |row| {
                row.get::<_, bool>(0)
            })?;
        if suspend_capture {
            tx.execute("UPDATE sync_progress SET capture=0 WHERE id=1", [])?;
        }
        tx.execute_batch(sql)?;
        if suspend_capture {
            tx.execute("UPDATE sync_progress SET capture=1 WHERE id=1", [])?;
        }
        if version == 1 {
            tx.execute(
                "INSERT INTO app_settings VALUES ('workspace_id',?1)",
                [id()],
            )?;
        }
        tx.pragma_update(None, "user_version", version)?;
        tx.commit()?;
    }
    Ok(())
}

pub fn validate_backup_schema(conn: &Connection) -> Result<i64> {
    let version = conn.pragma_query_value::<i64, _>(None, "user_version", |row| row.get(0))?;
    if !(1..=SCHEMA_VERSION).contains(&version) {
        return Err(AppError::new(
            "BACKUP_SCHEMA",
            format!("不支持数据库版本 {version}"),
        ));
    }
    fn definitions(conn: &Connection) -> Result<Vec<(String, String, String)>> {
        let mut query = conn.prepare(
            "SELECT type,name,sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY type,name",
        )?;
        Ok(query
            .query_map([], |row| {
                let sql: String = row.get(2)?;
                Ok((row.get(0)?, row.get(1)?, sql.replace("\r\n", "\n")))
            })?
            .collect::<rusqlite::Result<_>>()?)
    }
    let mut reference = Connection::open_in_memory()?;
    reference.pragma_update(None, "foreign_keys", true)?;
    let actual = definitions(conn)?;
    migrate(&mut reference, 0, version)?;
    if actual == definitions(&reference)? {
        return Ok(version);
    }
    if version > BEFORE_SOURCE_MIGRATIONS {
        let mut preview = Connection::open_in_memory()?;
        preview.pragma_update(None, "foreign_keys", true)?;
        apply_migrations(&mut preview, 0, version, true)?;
        if actual == definitions(&preview)? {
            return Ok(version);
        }
    }
    Err(AppError::new(
        "BACKUP_SCHEMA",
        "快照的表、索引或触发器与工作台的数据库结构不一致",
    ))
}

pub fn checkpoint(conn: &Connection) -> Result<()> {
    let busy: i64 = conn.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |row| row.get(0))?;
    if busy != 0 {
        return Err(AppError::new(
            "BACKUP_BUSY",
            "无法收尾数据库 WAL，请稍后重试",
        ));
    }
    Ok(())
}

pub fn check_integrity(conn: &Connection) -> Result<()> {
    let report: String = conn.pragma_query_value(None, "integrity_check", |row| row.get(0))?;
    let broken_reference: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_foreign_key_check)",
        [],
        |row| row.get(0),
    )?;
    if report != "ok" || broken_reference {
        return Err(AppError::new(
            "INTEGRITY",
            if report == "ok" {
                "数据库中的关联记录不完整".to_string()
            } else {
                report
            },
        ));
    }
    Ok(())
}

pub fn id() -> String {
    Uuid::new_v4().to_string()
}

pub fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("system time before Unix epoch")
        .as_millis() as i64
}

pub fn workspace_id(conn: &Connection) -> Result<String> {
    Ok(conn.query_row(
        "SELECT value FROM app_settings WHERE key = ?1",
        params!["workspace_id"],
        |r| r.get(0),
    )?)
}

#[cfg(test)]
pub(crate) fn legacy_database(path:&Path,version:i64)->Result<Connection> {
    let mut conn=Connection::open(path)?;
    conn.pragma_update(None,"foreign_keys",true)?;
    migrate(&mut conn,0,version)?;
    Ok(conn)
}

#[cfg(test)]
mod tests {
    #[test]
    fn slow_maintenance_log_separates_wait_and_transaction_phases() {
        let ms = std::time::Duration::from_millis;
        let timing = super::LockTiming {
            acquired: std::time::Instant::now(), waited: ms(4), caller: std::panic::Location::caller(),
            maintenance: Some(super::MaintenanceTiming {
                task: "image_gc.import", begin: ms(2), work: ms(40), commit: ms(8), ..Default::default()
            }),
        };
        assert!(timing.slow_log(ms(49)).is_none());
        assert!(timing.slow_log(ms(50)).unwrap().ends_with(
            "wait=4ms hold=50ms task=image_gc.import begin=2ms work=40ms commit=8ms"
        ));
    }

    #[test]
    #[ignore = "requires an isolated migration-probe.db copy of an existing workspace"]
    fn upgrades_existing_workspace_probe() {
        let path = std::path::PathBuf::from(std::env::var("WCB_MIGRATION_PROBE").unwrap());
        assert_eq!(path.file_name().unwrap(), "migration-probe.db");
        let before = rusqlite::Connection::open(&path).unwrap();
        assert_eq!(
            before
                .pragma_query_value(None, "user_version", |r| r.get::<_, i64>(0))
                .unwrap(),
            41
        );
        drop(before);
        let db = super::Workspace::open(&path).unwrap();
        assert_eq!(
            db.read(|c| Ok(c.pragma_query_value(None, "user_version", |r| r.get::<_, i64>(0))?))
                .unwrap(),
            super::SCHEMA_VERSION
        );
    }

    #[test]
    fn category_icon_color_migration_preserves_existing_folders() {
        let mut conn = rusqlite::Connection::open_in_memory().unwrap();
        super::migrate(&mut conn, 0, 27).unwrap();
        conn.execute_batch("UPDATE categories SET icon='rocket' WHERE id='builtin-articles';
            UPDATE sync_progress SET cursor=17;").unwrap();
        super::migrate(&mut conn, 27, super::SCHEMA_VERSION).unwrap();
        let state: (String, Option<String>, i64) = conn.query_row(
            "SELECT icon,icon_color,(SELECT cursor FROM sync_progress) FROM categories WHERE id='builtin-articles'",
            [], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?))).unwrap();
        assert_eq!(state, ("rocket".into(), None, 17));
    }

    #[test]
    fn reconciliation_migration_freezes_old_operation_origin_and_pause_reason() {
        let mut conn = rusqlite::Connection::open_in_memory().unwrap();
        super::migrate(&mut conn, 0, 25).unwrap();
        conn.execute_batch(
            "INSERT INTO sync_binding VALUES (1,'https://sync.example.test/','instance','epoch','original-device',1);
             INSERT INTO sync_outbox VALUES (1,'{\"operationId\":\"frozen\",\"mutations\":[]}','[]');
             UPDATE sync_progress SET cursor=41;",
        ).unwrap();
        super::migrate(&mut conn, 25, super::SCHEMA_VERSION).unwrap();
        let state = conn
            .query_row(
                "SELECT origin_device_id,pause_reason,(SELECT cursor FROM sync_progress)
             FROM sync_outbox CROSS JOIN sync_binding",
                [],
                |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, i64>(2)?,
                    ))
                },
            )
            .unwrap();
        assert_eq!(
            state,
            ("original-device".into(), "legacy_review".into(), 41)
        );
        conn.execute("UPDATE sync_binding SET device_id='registered-again'", [])
            .unwrap();
        assert_eq!(
            conn.query_row("SELECT origin_device_id FROM sync_outbox", [], |row| row
                .get::<_, String>(
                0
            ))
            .unwrap(),
            "original-device"
        );
    }

    #[test]
    fn canvas_migration_enrolls_existing_items_without_resetting_the_sync_cursor() {
        let mut conn = rusqlite::Connection::open_in_memory().unwrap();
        super::migrate(&mut conn, 0, 21).unwrap();
        conn.execute_batch(
            "UPDATE sync_progress SET capture=1,initialized=1,cursor=41;
             INSERT INTO collections (id,title,created_at,updated_at) VALUES ('topic','专题',1,1);
             INSERT INTO collection_nodes (id,collection_id,kind,created_at,updated_at) VALUES
                ('card-a','topic','text',1,1),('card-b','topic','text',1,1);
             INSERT INTO collection_edges VALUES ('edge','topic','card-a','card-b','备注',1);",
        )
        .unwrap();
        super::migrate(&mut conn, 21, super::SCHEMA_VERSION).unwrap();
        let (cursor, pending): (i64, i64) = conn
            .query_row(
                "SELECT cursor,(SELECT count(*) FROM sync_dirty) FROM sync_progress",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        assert_eq!((cursor, pending), (41, 4));
    }
    use super::*;

    #[test]
    fn source_details_upgrade_preserves_shipped_and_preview_workspaces() {
        let shipped = [TIMELINE_ENTRY_PINS, EXTERNAL_ARTICLES];
        for history in [shipped.as_slice(), PREVIEW_MIGRATIONS] {
            for applied in 1..=history.len() {
                let mut conn = Connection::open_in_memory().unwrap();
                conn.pragma_update(None, "foreign_keys", true).unwrap();
                migrate(&mut conn, 0, BEFORE_SOURCE_MIGRATIONS).unwrap();
                let version = BEFORE_SOURCE_MIGRATIONS + applied as i64;
                for sql in &history[..applied] {
                    conn.execute_batch(sql).unwrap();
                }
                conn.pragma_update(None, "user_version", version).unwrap();
                assert_eq!(validate_backup_schema(&conn).unwrap(), version);
                conn.execute_batch(
                    "INSERT INTO sources VALUES ('source','https://example.com/article','作者','账号',1,2);
                     INSERT INTO entries(id,kind,title,content_md,status,created_at,updated_at,source_id)
                     VALUES ('doc','reference','测试文档','保留正文','unread',1,1,'source'),
                            ('clean','reference','已同步的文档','','unread',1,1,'source');
                     INSERT INTO sync_binding(id,url,instance_id,epoch,device_id)
                     VALUES (1,'https://example.com','instance','epoch','device');
                     UPDATE sync_progress SET initialized=1,cursor=23;",
                )
                .unwrap();
                if history == shipped && applied == shipped.len() {
                    conn.execute_batch(
                        "UPDATE entries SET external_imported=1,
                         custom_properties='[{\"name\":\"分类\",\"value\":\"测试\"}]';
                         INSERT INTO timeline_entry_pins VALUES ('all','doc',4);",
                    )
                    .unwrap();
                }
                conn.execute_batch(
                    "UPDATE sync_progress SET capture=1;
                     INSERT INTO sync_dirty (entity_type,entity_id,generation) VALUES ('entry','doc',7);",
                )
                .unwrap();
                migrate(&mut conn, version, SCHEMA_VERSION).unwrap();
                let state: (String, i64, String, i64) = conn
                    .query_row(
                        "SELECT content_md,external_imported,(SELECT device_id FROM sync_binding),
                            (SELECT cursor FROM sync_progress) FROM entries WHERE id='doc'",
                        [],
                        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
                    )
                    .unwrap();
                let has_prior_properties = history == shipped && applied == shipped.len();
                assert_eq!(
                    state,
                    (
                        "保留正文".into(),
                        i64::from(has_prior_properties),
                        "device".into(),
                        23
                    )
                );
                if has_prior_properties {
                    assert_eq!(
                        conn.query_row("SELECT pin_order FROM timeline_entry_pins", [], |row| row
                            .get::<_, i64>(
                            0
                        ))
                        .unwrap(),
                        4
                    );
                    assert_eq!(conn.query_row("SELECT json_extract(custom_properties,'$[0].value') FROM entries WHERE id='doc'", [], |row| row.get::<_, String>(0)).unwrap(), "测试");
                }
                let queue: (i64, i64, i64) = conn.query_row(
                    "SELECT capture,(SELECT count(*) FROM sync_dirty),
                            (SELECT generation FROM sync_dirty WHERE entity_id='doc') FROM sync_progress",
                    [],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
                ).unwrap();
                assert_eq!(queue, (1, 1, 7));
                if history == shipped {
                    let details: String = conn
                        .query_row(
                            "SELECT source_details->>'$.author' FROM entries WHERE id='clean'",
                            [],
                            |row| row.get(0),
                        )
                        .unwrap();
                    assert_eq!(details, "作者");
                }
                assert_eq!(validate_backup_schema(&conn).unwrap(), SCHEMA_VERSION);
                check_integrity(&conn).unwrap();
            }
        }
    }

    #[test]
    fn adding_custom_card_colors_preserves_existing_presets() {
        let mut conn = Connection::open_in_memory().unwrap();
        migrate(&mut conn, 0, 17).unwrap();
        conn.execute_batch(
            "INSERT INTO collections(id,title,created_at,updated_at) VALUES ('topic','专题',0,0);
             INSERT INTO collection_nodes(id,collection_id,kind,color,created_at,updated_at)
             VALUES ('card','topic','text','blue',0,0);",
        )
        .unwrap();
        migrate(&mut conn, 17, SCHEMA_VERSION).unwrap();
        let (preset, custom): (String, Option<String>) = conn
            .query_row(
                "SELECT color, custom_color FROM collection_nodes WHERE id='card'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        assert_eq!(preset, "blue");
        assert_eq!(custom, None);
        assert_eq!(validate_backup_schema(&conn).unwrap(), SCHEMA_VERSION);
    }

    #[test]
    fn adding_web_cards_preserves_canvas_nodes_edges_and_foreign_keys() {
        let mut conn = Connection::open_in_memory().unwrap();
        conn.pragma_update(None, "foreign_keys", true).unwrap();
        migrate(&mut conn, 0, 18).unwrap();
        conn.execute_batch(
            "INSERT INTO collections(id,title,created_at,updated_at) VALUES ('topic','专题',0,0);
             INSERT INTO entries(id,kind,title,content_md,status,created_at,updated_at)
                 VALUES ('doc','article','文章','','draft',0,0);
             INSERT INTO assets(id,kind,sha256,created_at) VALUES ('asset','original','hash',0);
             INSERT INTO collection_nodes(id,collection_id,kind,entry_id,asset_id,content_md,x,width,color,custom_color,created_at,updated_at)
                 VALUES ('article','topic','entry','doc',NULL,'',12,384,'blue',NULL,0,0),
                        ('screenshot','topic','image',NULL,'asset','',20,240,NULL,'#abcdef',0,0),
                        ('note','topic','text',NULL,NULL,'# 文本',30,320,NULL,NULL,0,0);
             INSERT INTO collection_edges(id,collection_id,source_node_id,target_node_id,label,created_at)
                 VALUES ('first','topic','article','screenshot','参考',0), ('second','topic','screenshot','note','笔记',0);",
        ).unwrap();
        migrate(&mut conn, 18, SCHEMA_VERSION).unwrap();
        let preserved: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM collection_nodes WHERE external_url IS NULL AND (
                 (id='article' AND entry_id='doc' AND x=12 AND width=384 AND color='blue') OR
                 (id='screenshot' AND asset_id='asset' AND custom_color='#abcdef') OR
                 (id='note' AND content_md='# 文本'))",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(preserved, 3);
        let edges: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM collection_edges WHERE label IN ('参考','笔记')",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(edges, 2);
        conn.execute_batch("DELETE FROM collection_nodes WHERE id='screenshot';")
            .unwrap();
        assert_eq!(
            conn.query_row("SELECT COUNT(*) FROM collection_edges", [], |row| row
                .get::<_, i64>(0))
                .unwrap(),
            0
        );
        assert_eq!(validate_backup_schema(&conn).unwrap(), SCHEMA_VERSION);
    }

    #[test]
    fn adding_ai_chat_preserves_saved_job_details() {
        let mut conn = Connection::open_in_memory().unwrap();
        migrate(&mut conn, 0, 11).unwrap();
        conn.execute_batch(
            "INSERT INTO jobs(id,kind,status,created_at,updated_at) VALUES ('previous','ai','completed',1,2);
             INSERT INTO ai_job_details VALUES ('previous','titles','local-model',3,4,7);",
        )
        .unwrap();
        migrate(&mut conn, 11, SCHEMA_VERSION).unwrap();
        let details: (String, String, i64, i64, i64) = conn.query_row(
            "SELECT operation, model, input_tokens, output_tokens, total_tokens FROM ai_job_details WHERE job_id='previous'",
            [], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?)),
        ).unwrap();
        assert_eq!(details, ("titles".into(), "local-model".into(), 3, 4, 7));
    }

    #[test]
    fn migration_separates_existing_current_threads_from_history() {
        let mut conn = Connection::open_in_memory().unwrap();
        migrate(&mut conn, 0, 13).unwrap();
        conn.execute_batch(
            "INSERT INTO entries(id,kind,title,content_md,status,created_at,updated_at)
             VALUES ('doc','article','标题','','draft',0,0);
             INSERT INTO ai_threads(id,entry_id,title,archived,created_at,updated_at) VALUES
             ('general-old',NULL,'旧会话',0,1,3),('general-current',NULL,'当前会话',0,2,3),
             ('general-history',NULL,'已归档',1,5,5),('doc-current','doc','文章会话',0,1,3);
             INSERT INTO ai_messages(id,thread_id,role,content_json,created_at) VALUES
             ('old-message','general-old','user','{}',2);",
        )
        .unwrap();
        migrate(&mut conn, 13, SCHEMA_VERSION).unwrap();
        let current = conn
            .prepare("SELECT id FROM ai_threads WHERE archived=0 ORDER BY id")
            .unwrap()
            .query_map([], |row| row.get::<_, String>(0))
            .unwrap()
            .collect::<rusqlite::Result<Vec<_>>>()
            .unwrap();
        assert_eq!(current, ["doc-current", "general-current"]);
        let old_message: String = conn
            .query_row(
                "SELECT id FROM ai_messages WHERE thread_id='general-old'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(old_message, "old-message");
    }

    #[test]
    fn public_protection_upgrade_allows_upload_upserts_without_changing_existing_protection() {
        let mut conn = Connection::open_in_memory().unwrap();
        conn.pragma_update(None, "foreign_keys", true).unwrap();
        migrate(&mut conn, 0, 40).unwrap();
        let workspace = workspace_id(&conn).unwrap();
        conn.execute_batch(
            "INSERT INTO storage_profiles VALUES ('images','images','https://s3.example.test','auto','images','','https://cdn.example.test','unused');
             INSERT INTO asset_locations(sha256,storage_profile_id,object_key,public_url,uploaded_at)
             VALUES('legacy','images','old-key','https://cdn.example.test/old-key',17);
             UPDATE asset_public_protection SET created_at=7 WHERE sha256='legacy';
             INSERT INTO asset_public_protection VALUES('preprotected',19);
             INSERT INTO image_public_copies(id,sha256,profile_id,scope,object_key,generation,content_sha256,bytes,public_url,state,remote)
             VALUES('managed-copy','managed','images','scope','managed-key','generation','content',1,'https://cdn.example.test/managed-key','live',0);
             INSERT INTO asset_locations(sha256,storage_profile_id,object_key,public_url)
             VALUES('managed','images','managed-key','https://cdn.example.test/managed-key');
             UPDATE sync_progress SET cursor=41;",
        )
        .unwrap();

        migrate(&mut conn, 40, SCHEMA_VERSION).unwrap();
        assert_eq!(workspace_id(&conn).unwrap(), workspace);
        assert_eq!(
            conn.query_row("SELECT count(*) FROM asset_locations", [], |row| row
                .get::<_, i64>(0))
                .unwrap(),
            2
        );
        conn.execute_batch(
            "INSERT INTO asset_locations(sha256,storage_profile_id,object_key,public_url) VALUES
             ('legacy','images','retry-key','https://cdn.example.test/retry-key'),
             ('preprotected','images','new-key','https://cdn.example.test/new-key'),
             ('managed','images','managed-key','https://cdn.example.test/managed-key')
             ON CONFLICT(sha256,storage_profile_id) DO UPDATE
             SET object_key=excluded.object_key,public_url=excluded.public_url;",
        )
        .unwrap();
        let state: (i64, i64, i64, i64, i64) = conn
            .query_row(
                "SELECT (SELECT created_at FROM asset_public_protection WHERE sha256='legacy'),
                 (SELECT created_at FROM asset_public_protection WHERE sha256='preprotected'),
                 (SELECT count(*) FROM asset_public_protection WHERE sha256='managed'),
                 (SELECT uploaded_at FROM asset_locations WHERE sha256='legacy'),cursor FROM sync_progress",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?)),
            )
            .unwrap();
        assert_eq!(state, (7, 19, 0, 17, 41));
        assert_eq!(validate_backup_schema(&conn).unwrap(), SCHEMA_VERSION);
    }

    #[test]
    fn legacy_assets_keep_present_originals_when_origin_is_unknown() {
        let mut conn = Connection::open_in_memory().unwrap();
        migrate(&mut conn, 0, 9).unwrap();
        conn.execute_batch(
            "INSERT INTO assets(id, kind, sha256, created_at) VALUES
             ('original', 'original', 'hash', 0), ('derived', 'derived', 'other', 0),
             ('pending', 'original', NULL, 0);",
        )
        .unwrap();
        migrate(&mut conn, 9, SCHEMA_VERSION).unwrap();
        let mut kept = conn
            .prepare("SELECT id FROM assets WHERE retain_on_exit = 1")
            .unwrap();
        let ids = kept
            .query_map([], |row| row.get::<_, String>(0))
            .unwrap()
            .collect::<rusqlite::Result<Vec<_>>>()
            .unwrap();
        assert_eq!(ids, ["original"]);
        assert_eq!(validate_backup_schema(&conn).unwrap(), SCHEMA_VERSION);
    }
}
