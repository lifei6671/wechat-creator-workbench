CREATE TABLE analytics_accounts (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    wechat_account_key TEXT UNIQUE,
    created_at INTEGER NOT NULL
) STRICT;

CREATE TABLE analytics_publications (
    id TEXT PRIMARY KEY,
    account_id TEXT NOT NULL REFERENCES analytics_accounts(id),
    entry_id TEXT REFERENCES entries(id) ON DELETE SET NULL,
    published_title TEXT NOT NULL,
    published_url TEXT NOT NULL,
    url_key TEXT NOT NULL,
    external_key TEXT,
    published_on TEXT,
    identity_revision INTEGER NOT NULL DEFAULT 1,
    UNIQUE (account_id, external_key),
    UNIQUE (id, account_id)
) STRICT;
CREATE INDEX analytics_publications_account_date
    ON analytics_publications(account_id, published_on, id);
CREATE INDEX analytics_publications_entry ON analytics_publications(entry_id);

CREATE TABLE analytics_imports (
    id TEXT PRIMARY KEY,
    account_id TEXT REFERENCES analytics_accounts(id),
    publication_id TEXT,
    report_type TEXT NOT NULL CHECK (report_type IN ('wechat_article','wechat_fans')),
    file_sha256 TEXT NOT NULL,
    source_name TEXT NOT NULL,
    parser_version INTEGER NOT NULL,
    imported_at INTEGER NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('pending', 'matched', 'revoked')),
    normalized_payload TEXT NOT NULL CHECK (json_valid(normalized_payload)),
    confirmed_periods TEXT CHECK (confirmed_periods IS NULL OR json_valid(confirmed_periods)),
    FOREIGN KEY (publication_id, account_id) REFERENCES analytics_publications(id, account_id),
    CHECK ((publication_id IS NOT NULL) = (status='matched' AND report_type='wechat_article')
           AND (status<>'matched' OR account_id IS NOT NULL))
) STRICT;
CREATE UNIQUE INDEX analytics_imports_account_file
    ON analytics_imports(account_id, report_type, file_sha256) WHERE account_id IS NOT NULL;
CREATE UNIQUE INDEX analytics_imports_pending_file
    ON analytics_imports(report_type, file_sha256) WHERE account_id IS NULL;
CREATE INDEX analytics_imports_publication ON analytics_imports(publication_id);
CREATE INDEX analytics_imports_status_time ON analytics_imports(status, imported_at DESC, id);

-- The same row layout supports daily, snapshot and audience facts. A row's
-- metric values, sources and pending conflict keys are updated together.
CREATE TABLE analytics_article_facts (
    publication_id TEXT NOT NULL REFERENCES analytics_publications(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('daily', 'summary', 'conversion', 'audience')),
    period_end TEXT NOT NULL,
    period_start TEXT NOT NULL,
    dimension TEXT NOT NULL,
    bucket TEXT NOT NULL,
    metrics TEXT NOT NULL CHECK (json_valid(metrics)),
    provenance TEXT NOT NULL CHECK (json_valid(provenance)),
    pending_metrics TEXT NOT NULL CHECK (json_valid(pending_metrics)),
    comparable_read_users INTEGER GENERATED ALWAYS AS (
        CASE WHEN instr(pending_metrics, '"read_users"')=0 THEN metrics ->> '$.read_users' END
    ) VIRTUAL,
    comparable_read_count INTEGER GENERATED ALWAYS AS (
        CASE WHEN instr(pending_metrics, '"read_count"')=0 THEN metrics ->> '$.read_count' END
    ) VIRTUAL,
    has_dispute INTEGER GENERATED ALWAYS AS (pending_metrics<>'[]') VIRTUAL,
    PRIMARY KEY (publication_id, kind, period_end, period_start, dimension, bucket)
) STRICT, WITHOUT ROWID;
-- Keep the read-heavy chart and cohort scans on narrow pages, separate
-- from the metric JSON and provenance needed by article details.
CREATE TABLE analytics_daily_reading (
    publication_id TEXT NOT NULL,
    dimension TEXT NOT NULL,
    period_end TEXT NOT NULL,
    comparable_read_users INTEGER,
    comparable_read_count INTEGER,
    has_dispute INTEGER NOT NULL,
    PRIMARY KEY(publication_id,dimension,period_end)
) STRICT, WITHOUT ROWID;
CREATE INDEX analytics_daily_dimensions ON analytics_daily_reading(
    dimension,period_end,publication_id,comparable_read_users,comparable_read_count,has_dispute
);
CREATE TRIGGER analytics_daily_insert AFTER INSERT ON analytics_article_facts WHEN NEW.kind='daily' BEGIN
    INSERT INTO analytics_daily_reading VALUES(NEW.publication_id,NEW.dimension,NEW.period_end,
        NEW.comparable_read_users,NEW.comparable_read_count,NEW.has_dispute);
END;
CREATE TRIGGER analytics_daily_update AFTER UPDATE ON analytics_article_facts WHEN NEW.kind='daily' BEGIN
    UPDATE analytics_daily_reading SET publication_id=NEW.publication_id,
        comparable_read_users=NEW.comparable_read_users,comparable_read_count=NEW.comparable_read_count,has_dispute=NEW.has_dispute
    WHERE publication_id=OLD.publication_id AND dimension=OLD.dimension AND period_end=OLD.period_end;
END;
CREATE TRIGGER analytics_daily_delete AFTER DELETE ON analytics_article_facts WHEN OLD.kind='daily' BEGIN
    DELETE FROM analytics_daily_reading WHERE publication_id=OLD.publication_id AND dimension=OLD.dimension AND period_end=OLD.period_end;
END;

CREATE TABLE analytics_conflicts (
    publication_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    period_end TEXT NOT NULL,
    period_start TEXT NOT NULL,
    dimension TEXT NOT NULL,
    bucket TEXT NOT NULL,
    metric TEXT NOT NULL,
    revision TEXT NOT NULL,
    candidates TEXT NOT NULL CHECK (json_valid(candidates)),
    selected_candidate TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('pending', 'resolved_policy', 'resolved_manual')),
    decision_version INTEGER NOT NULL DEFAULT 0,
    resolved_at INTEGER,
    PRIMARY KEY (publication_id, kind, period_end, period_start, dimension, bucket, metric),
    FOREIGN KEY (publication_id, kind, period_end, period_start, dimension, bucket)
        REFERENCES analytics_article_facts(publication_id, kind, period_end, period_start, dimension, bucket)
        ON DELETE CASCADE
) STRICT, WITHOUT ROWID;
CREATE INDEX analytics_conflicts_status ON analytics_conflicts(status, publication_id);

CREATE TABLE analytics_account_daily (
    account_id TEXT NOT NULL REFERENCES analytics_accounts(id),
    stat_date TEXT NOT NULL,
    followers_total INTEGER CHECK (followers_total >= 0),
    new_followers INTEGER CHECK (new_followers >= 0),
    unfollows INTEGER CHECK (unfollows >= 0),
    net_followers INTEGER,
    read_users INTEGER CHECK (read_users >= 0),
    read_count INTEGER CHECK (read_count >= 0),
    source TEXT NOT NULL,
    provenance TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(provenance)),
    pending_metrics TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(pending_metrics)),
    PRIMARY KEY(account_id, stat_date)
) STRICT, WITHOUT ROWID;

CREATE TABLE analytics_manual_followers (
    account_id TEXT NOT NULL REFERENCES analytics_accounts(id),
    stat_date TEXT NOT NULL,
    total INTEGER NOT NULL CHECK(total >= 0),
    PRIMARY KEY(account_id,stat_date)
) STRICT, WITHOUT ROWID;

CREATE TABLE analytics_account_conflicts (
    account_id TEXT NOT NULL,
    stat_date TEXT NOT NULL,
    metric TEXT NOT NULL,
    revision TEXT NOT NULL,
    candidates TEXT NOT NULL CHECK(json_valid(candidates)),
    selected_candidate TEXT NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('pending','resolved_policy','resolved_manual')),
    decision_version INTEGER NOT NULL DEFAULT 0,
    resolved_at INTEGER,
    PRIMARY KEY(account_id,stat_date,metric),
    FOREIGN KEY(account_id,stat_date) REFERENCES analytics_account_daily(account_id,stat_date) ON DELETE CASCADE
) STRICT, WITHOUT ROWID;
