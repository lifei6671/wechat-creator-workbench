use super::{
    collection, facts, followers,
    importer::{self, Period, Section, Value},
    query::{self, Filters, Sort},
    repository::{self, Binding, PreparedImport},
};
use crate::db::Workspace;
use std::{
    fs,
    io::{Cursor, Write},
    path::{Path, PathBuf},
    time::Instant,
};

#[test]
fn supplied_biff8_reports_match_independent_cell_inspection() {
    let Some(fixtures) = std::env::var_os("WCB_ANALYTICS_SAMPLE_DIR") else {
        return;
    };
    let fixtures = PathBuf::from(fixtures);
    let mut files: Vec<_> = fs::read_dir(fixtures)
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .filter(|path| {
            path.file_name()
                .is_some_and(|name| name.to_string_lossy().starts_with("数据明细"))
        })
        .collect();
    files.sort();
    assert_eq!(files.len(), 2);
    let expectations = [
        (
            "不到两个月狂揽 7.3K Star！这款开源神器，让安卓手机和电脑无缝互联！",
            482,
            44,
            11,
            59.0,
            0.209544,
            "2026-11-29",
            33,
            1691,
            82,
            0.166,
        ),
        (
            "自媒体人的效率神器！监控、采集、下载、发布，一个开源免费工具全搞定！",
            2436,
            549,
            76,
            47.0,
            0.256158,
            "2026-11-17",
            108,
            761,
            35,
            0.1999,
        ),
    ];
    for (
        path,
        (
            title,
            read,
            share,
            follow,
            seconds,
            completion,
            start,
            rows,
            delivered,
            message,
            guangdong,
        ),
    ) in files.iter().zip(expectations)
    {
        let file = importer::read(path).unwrap();
        let report = file.report;
        assert_eq!(report.title, title);
        assert_eq!(report.summary.period, None);
        assert_eq!(
            report.summary.data["read_users"],
            Some(Value::Integer(read))
        );
        assert_eq!(
            report.summary.data["share_users"],
            Some(Value::Integer(share))
        );
        assert_eq!(
            report.summary.data["follow_users"],
            Some(Value::Integer(follow))
        );
        assert_eq!(
            report.summary.data["average_read_seconds"],
            Some(Value::Decimal(seconds))
        );
        assert_eq!(
            report.summary.data["completion_rate"],
            Some(Value::Decimal(completion))
        );
        let conversion = report.conversion.unwrap();
        assert_eq!(conversion.period, None);
        assert_eq!(
            conversion.data["delivered_users"],
            Some(Value::Integer(delivered))
        );
        assert_eq!(
            conversion.data["message_read_users"],
            Some(Value::Integer(message))
        );
        assert_eq!(report.daily.data.len(), rows);
        assert_eq!(report.daily.period.unwrap().start.to_string(), start);
        assert_eq!(report.daily.period.unwrap().end.to_string(), "2026-12-03");
        assert_eq!(report.audiences.len(), 3);
        let ratio = &report.audiences[&Section::Region].data["广东省"]["ratio"];
        let Some(Value::Decimal(ratio)) = ratio else {
            panic!("regional ratio missing")
        };
        assert!((ratio - guangdong).abs() < 1e-9);
    }
}

fn day(date: &str) -> chrono::NaiveDate {
    date.parse().unwrap()
}

fn xlsx(title: &str, strict: bool) -> Vec<u8> {
    let cmp = if strict {
        "http://purl.oclc.org/ooxml"
    } else {
        "http://schemas.openxmlformats.org"
    };
    let main = format!("{cmp}/spreadsheetml/main");
    let document_rels = format!("{cmp}/officeDocument/relationships");
    let options = zip::write::SimpleFileOptions::default();
    let mut zip = zip::ZipWriter::new(Cursor::new(Vec::new()));
    let sheets = r#"
<row r="8"><c r="B8" t="inlineStr"><is><t>数据概况</t></is></c></row>
<row r="9"><c r="B9" t="inlineStr"><is><t>数据指标</t></is></c><c r="C9" t="inlineStr"><is><t>数值</t></is></c></row>
<row r="10"><c r="B10" t="inlineStr"><is><t>阅读(人)</t></is></c><c r="C10"><v>40</v></c></row>
<row r="11"><c r="B11" t="inlineStr"><is><t>完读率</t></is></c><c r="C11" s="1"><v>0.5</v></c></row>
<row r="12"><c r="B12" t="inlineStr"><is><t>收藏(人)</t></is></c><c r="C12"><v>0</v></c></row>
<row r="13"><c r="B13" t="inlineStr"><is><t>分享(人)</t></is></c></row>
<row r="14"><c r="B14" t="inlineStr"><is><t>新指标（单位）</t></is></c><c r="C14" t="inlineStr"><is><t>未核实</t></is></c></row>
<row r="20"><c r="B20" t="inlineStr"><is><t>阅读数据趋势明细</t></is></c></row>
<row r="21"><c r="B21" t="inlineStr"><is><t>阅读次数</t></is></c><c r="C21" t="inlineStr"><is><t>传播渠道</t></is></c><c r="D21" t="inlineStr"><is><t>日期</t></is></c></row>
<row r="22"><c r="B22"><v>48</v></c><c r="C22" t="inlineStr"><is><t>全部</t></is></c><c r="D22" s="2"><v>46355</v></c></row>
<row r="25"><c r="B25" t="inlineStr"><is><t>性别分布</t></is></c></row>
<row r="26"><c r="B26" t="inlineStr"><is><t>性别</t></is></c><c r="C26" t="inlineStr"><is><t>占比</t></is></c></row>
<row r="27"><c r="B27" t="inlineStr"><is><t>未知</t></is></c><c r="C27" t="inlineStr"><is><t>89.94%</t></is></c></row>
<row r="28"><c r="B28" t="inlineStr"><is><t>其他</t></is></c><c r="C28" t="inlineStr"><is><t>89.94</t></is></c></row>
"#;
    let entries = [
        (
            "_rels/.rels",
            format!(
                r#"<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="{document_rels}/officeDocument" Target="xl/workbook.xml"/></Relationships>"#
            ),
        ),
        (
            "xl/workbook.xml",
            format!(
                r#"<workbook xmlns="{main}" xmlns:r="{document_rels}"><sheets><sheet name="明细" sheetId="1" r:id="rId1"/></sheets></workbook>"#
            ),
        ),
        (
            "xl/_rels/workbook.xml.rels",
            format!(
                r#"<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="{document_rels}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>"#
            ),
        ),
        (
            "xl/styles.xml",
            format!(
                r#"<styleSheet xmlns="{main}"><cellXfs count="3"><xf numFmtId="0"/><xf numFmtId="9"/><xf numFmtId="14"/></cellXfs></styleSheet>"#
            ),
        ),
        (
            "xl/worksheets/sheet1.xml",
            format!(
                r#"<worksheet xmlns="{main}"><sheetData><row r="4"><c r="B4" t="inlineStr"><is><t>{title}</t></is></c></row>{sheets}</sheetData><mergeCells count="3"><mergeCell ref="B4:D4"/><mergeCell ref="B8:C8"/><mergeCell ref="B20:D20"/></mergeCells></worksheet>"#
            ),
        ),
    ];
    for (path, value) in entries {
        zip.start_file(path, options).unwrap();
        zip.write_all(value.as_bytes()).unwrap();
    }
    zip.finish().unwrap().into_inner()
}

#[test]
fn xlsx_strict_and_transitional_keep_types_and_unknown_windows() {
    for strict in [false, true] {
        let report = importer::parse(&xlsx("已发布文章", strict)).unwrap().report;
        assert_eq!(report.title, "已发布文章");
        assert_eq!(
            report.summary.data["completion_rate"],
            Some(Value::Decimal(0.5))
        );
        assert_eq!(
            report.summary.data["favorite_users"],
            Some(Value::Integer(0))
        );
        assert_eq!(report.summary.data["share_users"], None);
        assert!(!report.summary.data.contains_key("follow_users"));
        assert_eq!(report.summary.period, None);
        assert_eq!(report.daily.data.len(), 1);
        assert_eq!(report.daily.data[0].date, day("2026-11-29"));
        assert_eq!(
            report.daily.data[0].metrics["read_count"],
            Some(Value::Integer(48))
        );
        assert_eq!(
            report.audiences[&Section::Gender].data["未知"]["ratio"],
            Some(Value::Decimal(0.8994))
        );
        assert_eq!(
            report.audiences[&Section::Gender].data["其他"]["ratio"],
            Some(Value::Text("89.94".into()))
        );
    }
}

#[test]
fn supplied_followers_report_uses_html_and_keeps_account_provenance() {
    let Some(fixtures) = std::env::var_os("WCB_ANALYTICS_SAMPLE_DIR") else {
        return;
    };
    let path = PathBuf::from(fixtures).join("user_analysis.xls");
    let Ok(bytes) = fs::read(path) else { return };
    assert!(importer::is_html(&bytes));
    let report = followers::parse(&bytes).unwrap();
    assert_eq!(
        report.daily.period,
        Period {
            start: day("2026-11-03"),
            end: day("2026-12-03")
        }
    );
    assert_eq!(report.daily.data.len(), 31);
    assert_eq!(
        report
            .daily
            .data
            .iter()
            .filter_map(|row| row.new_followers)
            .sum::<i64>(),
        2476
    );
    assert_eq!(
        report
            .daily
            .data
            .iter()
            .filter_map(|row| row.unfollows)
            .sum::<i64>(),
        41
    );
    assert_eq!(
        report
            .daily
            .data
            .iter()
            .filter_map(|row| row.net_followers)
            .sum::<i64>(),
        2435
    );
    assert_eq!(
        report.daily.data.last().unwrap().followers_total,
        Some(2591)
    );

    let temp = tempfile::tempdir().unwrap();
    let db = workspace(&temp.path().join("workspace.sqlite"));
    let account = db
        .write_analytics(|tx| repository::create_account(tx, "公众号甲"))
        .unwrap();
    let hash = importer::digest(&bytes);
    let file = PreparedImport::parse(&bytes, hash).unwrap();
    let pending = db
        .write_analytics(|tx| {
            repository::stage_file(tx, Some(&account.id), "user_analysis.xls", &file)
        })
        .unwrap();
    let trends = || {
        db.read(|conn| {
            query::account_trends(conn, &account.id, day("2026-11-03"), day("2026-12-03"))
        })
        .unwrap()
    };
    assert!(trends().is_empty());
    db.write_analytics(|tx| {
        repository::confirm_fans(tx, &pending.id, &account.id, Some(&account.id))
    })
    .unwrap();
    let rows = serde_json::to_value(trends()).unwrap();
    assert_eq!(
        rows,
        serde_json::to_value(
            db.read(|conn| query::recent_account_trends(conn, &account.id))
                .unwrap()
        )
        .unwrap()
    );
    assert_eq!(rows[30]["followersTotal"], 2591);
    assert_eq!(rows[30]["netFollowers"], 184);
    assert_eq!(rows[30]["source"], "wechat_fans");
    db.write_analytics(|tx| {
        followers::record_total(tx, &account.id, day("2026-12-03"), 2590, None)
    })
    .unwrap();
    assert_eq!(
        db.read(|conn| facts::list(conn, &account.id, 0))
            .unwrap()
            .len(),
        1
    );
    db.write_analytics(|tx| repository::revoke(tx, &pending.id, None))
        .unwrap();
    let rows = serde_json::to_value(trends()).unwrap();
    assert_eq!(rows[0]["followersTotal"], 2590);
    assert!(rows[0]["netFollowers"].is_null());
    assert_eq!(rows[0]["source"], "manual");
    assert_eq!(rows.as_array().unwrap().len(), 1);
}

fn workbook(read_users: i64, read_count: i64, end: &str) -> importer::ImportFile {
    let report = serde_json::from_value(serde_json::json!({
        "title": "已发布文章", "template": "generated",
        "summary": {"period": null, "data": {"read_users": read_users, "favorite_users": 0, "follow_users": 1, "completion_rate": 0.2}},
        "conversion": null,
        "daily": {"period": {"start": "2026-10-01", "end": end}, "data": [
            {"date": "2026-10-01", "source": "全部", "metrics": {"read_users": read_users, "read_count": read_count, "share_users": null}},
            {"date": "2026-10-02", "source": "全部", "metrics": {"read_users": 2, "read_count": 4}},
            {"date": "2026-10-02", "source": "推荐", "metrics": {"read_users": 0}}
        ]}, "audiences": {}
    })).unwrap();
    importer::ImportFile {
        sha256: importer::digest(repository::encode(&report).unwrap().as_bytes()),
        report,
    }
}

fn workspace(path: &Path) -> Workspace {
    let db = Workspace::open(path).unwrap();
    db.write_analytics(|tx| {
        for id in ["entry1", "entry2"] {
            tx.execute("INSERT INTO entries(id,kind,title,content_md,status,created_at,updated_at,published_at,published_url)
              VALUES(?1,'article','已发布文章','','published',0,0,strftime('%s','2026-10-01')*1000,?2)",
                rusqlite::params![id, format!("https://mp.weixin.qq.com/s/{id}")])?;
        }
        Ok(())
    }).unwrap();
    db
}

#[test]
fn article_import_binds_current_entry_and_retries_without_reassignment() {
    let temp = tempfile::tempdir().unwrap();
    let db = workspace(&temp.path().join("direct-import.sqlite"));
    let file = PreparedImport::try_from(workbook(10, 20, "2026-10-02")).unwrap();
    db.write_analytics(|tx| {
        tx.execute("UPDATE entries SET author='公众号甲' WHERE id='entry1'", [])?;
        Ok(())
    })
    .unwrap();
    let first = db
        .write_analytics(|tx| {
            repository::import_for_entry(tx, "entry1", None, None, "报表.xls", &file)
        })
        .unwrap();
    assert_eq!(first.status, "matched");
    let account_id = first.account_id.as_deref().unwrap();
    let publication_id = first.publication_id.as_deref().unwrap();
    let repeat = db
        .write_analytics(|tx| {
            repository::import_for_entry(
                tx,
                "entry1",
                Some(account_id),
                None,
                "再次导入.xls",
                &file,
            )
        })
        .unwrap();
    assert_eq!(first.id, repeat.id);
    db.write_analytics(|tx| {
        tx.execute(
            "UPDATE entries SET title='工作台已改名' WHERE id='entry1'",
            [],
        )?;
        Ok(())
    })
    .unwrap();
    assert!(
        db.write_analytics(|tx| repository::import_for_entry(
            tx,
            "entry1",
            Some(account_id),
            None,
            "报表.xls",
            &file
        ))
        .is_ok()
    );
    assert!(
        db.write_analytics(|tx| repository::import_for_entry(
            tx,
            "entry2",
            Some(account_id),
            None,
            "报表.xls",
            &file
        ))
        .is_err()
    );
    let publication = db
        .read(|conn| repository::publication(conn, publication_id))
        .unwrap();
    assert_eq!(publication.entry_id.as_deref(), Some("entry1"));
    assert_eq!(db.read(repository::accounts).unwrap().len(), 1);
    assert_eq!(
        db.read(|conn| {
            Ok(
                conn.query_row("SELECT COUNT(*) FROM analytics_publications", [], |row| {
                    row.get::<_, i64>(0)
                })?,
            )
        })
        .unwrap(),
        1
    );

    let mut wrong = workbook(10, 20, "2026-10-02");
    wrong.report.title = "其他文章".into();
    let wrong = PreparedImport::try_from(wrong).unwrap();
    assert!(
        db.write_analytics(|tx| repository::import_for_entry(
            tx,
            "entry1",
            Some(account_id),
            None,
            "错误报表.xls",
            &wrong
        ))
        .is_err()
    );
    let remote_file = workbook(11, 22, "2026-10-02");
    db.write_analytics(|tx| {
        tx.execute("INSERT INTO analytics_sync_sources(account_id,file_sha256,publication_id,revision,active)
            VALUES(?1,?2,'remote-other-publication',2,1)", rusqlite::params![account_id, remote_file.sha256])?;
        Ok(())
    }).unwrap();
    let remote_file = PreparedImport::try_from(remote_file).unwrap();
    assert!(
        db.write_analytics(|tx| repository::import_for_entry(
            tx,
            "entry1",
            Some(account_id),
            None,
            "远端报表.xls",
            &remote_file
        ))
        .is_err()
    );
    assert_eq!(
        db.read(|conn| Ok(conn.query_row(
            "SELECT COUNT(*) FROM analytics_imports",
            [],
            |row| row.get::<_, i64>(0)
        )?))
        .unwrap(),
        1
    );

    db.write_analytics(|tx| {
        tx.execute("UPDATE entries SET published_url='https://mp.weixin.qq.com/s/republished' WHERE id='entry1'", [])?;
        repository::select_publication(tx, account_id, &Binding::Entry { id: "entry1".into(), version: 1, new_publication: true })?;
        Ok(())
    }).unwrap();
    let old_report = PreparedImport::try_from(workbook(12, 24, "2026-10-02")).unwrap();
    let old_import = db
        .write_analytics(|tx| {
            repository::import_for_entry(
                tx,
                "entry1",
                Some(account_id),
                Some((publication_id, publication.identity_revision)),
                "早期发表报表.xls",
                &old_report,
            )
        })
        .unwrap();
    assert_eq!(old_import.publication_id.as_deref(), Some(publication_id));
}

#[test]
fn published_article_list_uses_the_current_account_author_and_includes_articles_without_reports() {
    let temp = tempfile::tempdir().unwrap();
    let db = workspace(&temp.path().join("account-articles.sqlite"));
    let account = db.write_analytics(|tx| {
        let account = repository::create_account(tx, "公众号甲")?;
        let another = repository::create_account(tx, "公众号乙")?;
        tx.execute("UPDATE entries SET author=' 公众号甲 ' WHERE id='entry1'", [])?;
        tx.execute("UPDATE entries SET author='公众号乙' WHERE id='entry2'", [])?;
        tx.execute("UPDATE entries SET summary='  手工简介  ',content_md='![封面](https://example.com/cover.jpg)' WHERE id='entry1'", [])?;
        tx.execute_batch("INSERT INTO entries(id,kind,title,content_md,status,author,created_at,updated_at,deleted_at)
            VALUES('draft','article','草稿','','draft','公众号甲',0,0,NULL),
                  ('trashed','article','已删除','','published','公众号甲',0,0,1),
                  ('older','article','无报表文章','','published','公众号甲',0,0,NULL);")?;
        tx.execute("UPDATE entries SET author=NULL,source_details=json_object('author','公众号甲') WHERE id='older'", [])?;
        tx.execute("UPDATE entries SET content_md='正文简介' WHERE id='older'", [])?;
        repository::select_publication(tx, &another.id, &Binding::Entry { id: "entry1".into(), version: 1, new_publication: false })?;
        Ok(account)
    }).unwrap();

    let list = || {
        let rows = db
            .read(|conn| query::published_articles(conn, &account.id, 0, None))
            .unwrap();
        let rows: Vec<_> = rows
            .into_iter()
            .map(query::PublishedArticleRow::into_article)
            .collect();
        serde_json::to_value(rows).unwrap()
    };
    let rows = list();
    assert_eq!(rows.as_array().unwrap().len(), 2);
    assert_eq!(rows[0]["entryId"], "entry1");
    assert_eq!(rows[0]["preview"]["summary"], "手工简介");
    assert_eq!(rows[0]["preview"]["image"], "https://example.com/cover.jpg");
    assert_eq!(rows[1]["preview"]["summary"], "正文简介");
    assert!(rows[0]["publicationId"].is_null());
    assert_eq!(rows[1]["entryId"], "older");
    assert_eq!(rows[1]["hasReport"], false);
    assert_eq!(rows[0]["importedWindows"], serde_json::json!([]));
    assert_eq!(rows[1]["importedWindows"], serde_json::json!([]));
    let publication = db
        .write_analytics(|tx| {
            let file = PreparedImport::try_from(workbook(10, 20, "2026-10-02"))?;
            let record = repository::stage_file(tx, Some(&account.id), "报表.xls", &file)?;
            repository::bind(
                tx,
                &record.id,
                &account.id,
                None,
                &Binding::Entry {
                    id: "entry1".into(),
                    version: 1,
                    new_publication: false,
                },
            )
        })
        .unwrap();
    assert_eq!(
        list()[0]["publicationId"],
        publication.publication_id.unwrap()
    );
    assert_eq!(list()[0]["hasReport"], true);
    assert_eq!(list()[0]["importedWindows"], serde_json::json!([1]));
    assert!(
        db.write_analytics(|tx| repository::create_account(tx, " 公众号甲 "))
            .is_err()
    );
    db.write_analytics(|tx| {
        tx.execute("INSERT INTO analytics_accounts(id,name,created_at) VALUES('synced-namesake','公众号甲',0)", [])?;
        Ok(())
    }).unwrap();
    assert_eq!(list().as_array().unwrap().len(), 1);
    assert!(
        db.read(|conn| query::published_articles(conn, "synced-namesake", 0, None))
            .unwrap()
            .is_empty()
    );
}

#[test]
fn published_article_markers_use_exact_snapshots_or_complete_daily_coverage_for_current_publication() {
    let temp = tempfile::tempdir().unwrap();
    let db = workspace(&temp.path().join("article-markers.sqlite"));
    let account = db.write_analytics(|tx| {
        tx.execute("UPDATE entries SET author='标记测试' WHERE id='entry1'", [])?;
        repository::create_account(tx, "标记测试")
    }).unwrap();
    let import = |file: importer::ImportFile| db.write_analytics(|tx| {
        repository::import_for_entry(tx, "entry1", Some(&account.id), None, "报表.xls", &PreparedImport::try_from(file)?)
    }).unwrap();
    let windows = || db.read(|conn| {
        let row = query::published_articles(conn, &account.id, 0, None)?.remove(0).into_article();
        Ok(serde_json::to_value(row).unwrap()["importedWindows"].clone())
    }).unwrap();
    for (end, expected) in [("2026-10-09", serde_json::json!([])), ("2026-10-08", serde_json::json!([7]))] {
        let mut snapshot = workbook(0, 0, end);
        snapshot.report.daily.data.clear();
        snapshot.report.daily.period = None;
        snapshot.report.summary.period = Some(Period { start: day("2026-10-01"), end: day(end) });
        snapshot.sha256 = format!("snapshot-{end}");
        import(snapshot);
        assert_eq!(windows(), expected, "exact windows retain real zero counts");
    }
    let mut daily = workbook(0, 0, "2026-10-30");
    daily.report.daily.period = Some(Period { start: day("2026-10-01"), end: day("2026-10-30") });
    daily.report.daily.data = serde_json::from_value(serde_json::json!((1..=30).map(|date| serde_json::json!({
        "date": format!("2026-10-{date:02}"), "source": "全部", "metrics": {"read_users": 0}
    })).collect::<Vec<_>>())).unwrap();
    daily.sha256 = "daily-thirty-days".into();
    let record = import(daily);
    assert_eq!(windows(), serde_json::json!([1, 7, 29]));
    db.write_analytics(|tx| {
        tx.execute("UPDATE analytics_article_facts SET pending_metrics='[\"read_users\"]'
            WHERE publication_id=?1 AND kind='daily' AND period_end='2026-10-05' AND dimension=''", [&record.publication_id])?;
        Ok(())
    }).unwrap();
    assert_eq!(windows(), serde_json::json!([1, 7, 29]), "a pending conflict does not undo an import");
    db.write_analytics(|tx| {
        repository::revoke(tx, &record.id, record.publication_id.as_deref())?;
        Ok(())
    }).unwrap();
    assert_eq!(windows(), serde_json::json!([7]), "revoked data no longer marks a window imported");
    db.write_analytics(|tx| {
        tx.execute("UPDATE entries SET published_at=strftime('%s','2026-11-01')*1000 WHERE id='entry1'", [])?;
        Ok(())
    }).unwrap();
    assert_eq!(windows(), serde_json::json!([]), "an older publication does not cover the current one");
    db.read(|conn| {
        let plan = conn.prepare(&format!("EXPLAIN QUERY PLAN {}", query::published_articles_sql()))?
            .query_map(rusqlite::params![account.id, 0, None::<u32>, None::<bool>], |row| row.get::<_, String>(3))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        assert!(plan.iter().any(|line| line.contains("SEARCH d USING PRIMARY KEY")), "{plan:?}");
        assert!(plan.iter().any(|line| line.contains("SEARCH f USING PRIMARY KEY")), "{plan:?}");
        assert!(plan.iter().any(|line| line.contains("MATERIALIZE page")), "{plan:?}");
        println!("marker query indexed plan: {plan:?}");
        Ok(())
    }).unwrap();
}

#[test]
fn published_article_import_filters_apply_before_pagination_and_match_marker_windows() {
    let temp = tempfile::tempdir().unwrap();
    let db = workspace(&temp.path().join("article-import-filter.sqlite"));
    db.write_analytics(|tx| {
        tx.execute_batch("INSERT INTO analytics_accounts(id,name,created_at) VALUES('filter','筛选测试',0);
          WITH RECURSIVE nums(i) AS (VALUES(0) UNION ALL SELECT i+1 FROM nums WHERE i<124)
          INSERT INTO entries(id,kind,title,content_md,status,author,published_at,created_at,updated_at)
            SELECT printf('filter-%03d',i),'article',printf('文章 %03d',i),'','published','筛选测试',strftime('%s','2026-10-01')*1000,0,0 FROM nums;
          INSERT INTO analytics_publications(id,account_id,entry_id,published_title,published_url,url_key,published_on)
            SELECT id,'filter',id,title,'https://mp.weixin.qq.com/s/'||id,'https://mp.weixin.qq.com/s/'||id,'2026-10-01'
            FROM entries WHERE author='筛选测试';
          WITH windows(days) AS (VALUES(1),(7),(29))
          INSERT INTO analytics_article_facts(publication_id,kind,period_end,period_start,dimension,bucket,metrics,provenance,pending_metrics)
            SELECT p.id,'summary',date(p.published_on,'+'||days||' days'),p.published_on,'','','{\"read_users\":0}','{}','[]'
            FROM analytics_publications p CROSS JOIN windows WHERE p.account_id='filter' AND
              ((days=1 AND CAST(substr(p.id,8) AS INTEGER)>=60) OR (days=7 AND CAST(substr(p.id,8) AS INTEGER)%2=0)
                OR (days=29 AND CAST(substr(p.id,8) AS INTEGER)%3=0));
          INSERT INTO entries(id,kind,title,content_md,status,author,published_at,created_at,updated_at)
            VALUES('unbound','article','未登记的文章','','published','筛选测试',strftime('%s','2026-10-01')*1000,0,0),
                  ('undated','article','发布日期未确认','','published','筛选测试',NULL,0,0);")?;
        Ok(())
    }).unwrap();
    let list = |window, imported, offset| db.read(|conn| {
        let rows = query::published_articles(conn, "filter", offset, Some(query::ImportFilter { window, imported }))?;
        Ok(serde_json::to_value(rows.into_iter().map(query::PublishedArticleRow::into_article).collect::<Vec<_>>()).unwrap())
    }).unwrap();
    let first = list(1, true, 0);
    assert_eq!(first.as_array().unwrap().len(), 50);
    assert_eq!(first[0]["entryId"], "filter-060", "a match beyond the unfiltered first page must be found");
    let next = list(1, true, 50);
    assert_eq!(next.as_array().unwrap().len(), 15);
    assert_eq!(next[0]["entryId"], "filter-110");
    assert_eq!(list(1, false, 50).as_array().unwrap().len(), 11, "unbound articles are not imported");
    assert_eq!(db.read(|conn| query::published_articles(conn, "filter", 100, None)).unwrap().len(), 27,
        "undated articles remain in the unfiltered list");
    for window in [1, 7, 29] {
        for imported in [true, false] {
            for row in list(window, imported, 0).as_array().unwrap() {
                assert!(!row["publishedOn"].is_null(), "a window filter excludes undated articles");
                assert_eq!(row["importedWindows"].as_array().unwrap().contains(&serde_json::json!(window)), imported);
            }
            assert!(!list(window, imported, 50).as_array().unwrap().iter().any(|row| row["entryId"] == "undated"));
        }
    }
    assert!(db.read(|conn| query::published_articles(conn, "filter", 0, Some(query::ImportFilter { window: 8, imported: true }))).is_err());
}

#[test]
fn collection_preview_requires_confirmation_and_never_rebinds_existing_reports() {
    let temp = tempfile::tempdir().unwrap();
    let db = workspace(&temp.path().join("collection.sqlite"));
    let (first, second) = db
        .write_analytics(|tx| {
            let account = repository::create_account(tx, "采集测试")?;
            let register = |entry: &str| {
                repository::select_publication(
                    tx,
                    &account.id,
                    &Binding::Entry {
                        id: entry.into(),
                        version: 1,
                        new_publication: false,
                    },
                )
            };
            Ok((register("entry1")?, register("entry2")?))
        })
        .unwrap();
    let file = || workbook(10, 20, "2026-10-02");
    let mut mismatched = file();
    mismatched.report.title = "其他文章".into();
    assert!(
        db.read(|conn| collection::preview(conn, &first, &mismatched))
            .is_err()
    );
    let current = db
        .read(|conn| collection::preview(conn, &first, &file()))
        .unwrap()
        .confirmation;
    assert!(
        db.write_analytics(|tx| collection::confirm(
            tx,
            &first,
            &current,
            "明细.xls",
            workbook(11, 20, "2026-10-02"),
        ))
        .is_err()
    );
    let list = || {
        db.read(|conn| repository::publication_imports(conn, &first))
            .unwrap()
    };
    assert!(list().is_empty());
    let confirm = |publication: &str| {
        db.write_analytics(|tx| collection::confirm(tx, publication, &current, "明细.xls", file()))
    };
    let record = confirm(&first).unwrap();
    assert_eq!(confirm(&first).unwrap().id, record.id);
    assert!(confirm(&second).is_err());
    assert_eq!(list().len(), 1);
    let tasks = db
        .read(|conn| query::collection_tasks(conn, &first, "standard"))
        .unwrap();
    let tasks = serde_json::to_value(tasks).unwrap();
    assert_eq!(tasks[0]["trendCovered"], true);
    assert_eq!(tasks[0]["snapshotCovered"], false);
    let before_revoke = db
        .read(|conn| collection::preview(conn, &first, &file()))
        .unwrap()
        .confirmation;
    db.write_analytics(|tx| repository::revoke(tx, &record.id, Some(&first)))
        .unwrap();
    let stale = db
        .write_analytics(|tx| collection::confirm(tx, &first, &before_revoke, "明细.xls", file()))
        .unwrap_err();
    assert_eq!(stale.code(), "ANALYTICS_BINDING_CHANGED");
    assert!(list().is_empty());

    let other = || workbook(15, 30, "2026-10-02");
    let other_hash = other().sha256;
    let before_sync = db
        .read(|conn| collection::preview(conn, &first, &other()))
        .unwrap()
        .confirmation;
    db.write_analytics(|tx| {
        tx.execute("INSERT INTO analytics_sync_sources(account_id,file_sha256,publication_id,revision,active)
            SELECT account_id,?2,id,3,1 FROM analytics_publications WHERE id=?1", rusqlite::params![second,other_hash])?;
        Ok(())
    }).unwrap();
    assert!(
        db.read(|conn| collection::preview(conn, &first, &other()))
            .is_err()
    );
    assert!(
        db.write_analytics(|tx| collection::confirm(tx, &first, &before_sync, "明细.xls", other()))
            .is_err()
    );
    assert!(list().is_empty());
    let active = db
        .read(|conn| collection::preview(conn, &second, &other()))
        .unwrap()
        .confirmation;
    db.write_analytics(|tx| {
        tx.execute(
            "UPDATE analytics_sync_sources SET active=0 WHERE publication_id=?1 AND file_sha256=?2",
            rusqlite::params![second, other_hash],
        )?;
        Ok(())
    })
    .unwrap();
    let stale = db
        .write_analytics(|tx| collection::confirm(tx, &second, &active, "明细.xls", other()))
        .unwrap_err();
    assert_eq!(stale.code(), "ANALYTICS_BINDING_CHANGED");
    assert!(
        db.read(|conn| repository::publication_imports(conn, &second))
            .unwrap()
            .is_empty()
    );
}

#[test]
fn supplied_collection_export_reaches_d29_trend_without_inventing_snapshot_dates() {
    let Some(path) = std::env::var_os("WCB_ANALYTICS_COLLECTION_SAMPLE") else {
        return;
    };
    let path = PathBuf::from(path);
    let file = importer::read(&path).unwrap();
    let coverage = file.report.daily.period.unwrap();
    assert_eq!(
        (coverage.start, coverage.end),
        (day("2026-11-02"), day("2026-12-01"))
    );
    assert_eq!(file.report.daily.data.len(), 196);
    for (field, count) in [
        ("read_users", 6828),
        ("favorite_users", 734),
        ("follow_users", 249),
        ("share_users", 2150),
    ] {
        assert_eq!(file.report.summary.data[field], Some(Value::Integer(count)));
    }
    assert_eq!(
        file.report.summary.data["completion_rate"],
        Some(Value::Decimal(0.303896))
    );
    assert!(file.report.summary.period.is_none());

    let temp = tempfile::tempdir().unwrap();
    let db = workspace(&temp.path().join("fresh-export.sqlite"));
    let publication = db.write_analytics(|tx| {
        let account = repository::create_account(tx, "采集测试")?;
        tx.execute("UPDATE entries SET title=?1,published_at=strftime('%s','2026-11-02')*1000 WHERE id='entry1'",
            [&file.report.title])?;
        repository::select_publication(tx, &account.id, &Binding::Entry { id: "entry1".into(), version: 1, new_publication: false })
    }).unwrap();
    let preview = db
        .read(|conn| collection::preview(conn, &publication, &file))
        .unwrap();
    db.write_analytics(|tx| {
        collection::confirm(
            tx,
            &publication,
            &preview.confirmation,
            &super::jobs::file_name(&path),
            file,
        )
    })
    .unwrap();
    let tasks = db
        .read(|conn| query::collection_tasks(conn, &publication, "standard"))
        .unwrap();
    for (task, expected) in serde_json::to_value(tasks)
        .unwrap()
        .as_array()
        .unwrap()
        .iter()
        .zip([1, 7, 29])
    {
        assert_eq!(task["window"], expected);
        assert_eq!(task["trendCovered"], true);
        assert_eq!(task["snapshotCovered"], false);
    }
}

#[test]
fn import_scope_overlap_confirmation_and_rebinding_are_atomic() {
    let temp = tempfile::tempdir().unwrap();
    let db = workspace(&temp.path().join("workspace.sqlite"));
    let account = db
        .write_analytics(|tx| repository::create_account(tx, "公众号甲"))
        .unwrap();
    let second_account = db
        .write_analytics(|tx| repository::create_account(tx, "公众号乙"))
        .unwrap();
    let binding = |id: &str| Binding::Entry {
        id: id.into(),
        version: 1,
        new_publication: false,
    };
    let stage = |account_id: Option<&str>, report| {
        let file = PreparedImport::try_from(report).unwrap();
        db.write_analytics(|tx| repository::stage_file(tx, account_id, "报表.xls", &file))
            .unwrap()
    };
    let bind = |id, account_id: &str, expected, binding| {
        db.write_analytics(|tx| repository::bind(tx, id, account_id, expected, &binding))
            .unwrap()
    };
    let first = stage(Some(&account.id), workbook(10, 20, "2026-10-02"));
    assert_eq!(
        first.id,
        stage(Some(&account.id), workbook(10, 20, "2026-10-02")).id
    );
    assert_ne!(
        first.id,
        stage(Some(&second_account.id), workbook(10, 20, "2026-10-02")).id
    );
    let pending = stage(None, workbook(10, 20, "2026-10-02"));
    assert_eq!(pending.id, stage(None, workbook(10, 20, "2026-10-02")).id);
    let linked = bind(&pending.id, &account.id, None, binding("entry1"));
    assert_eq!(linked.id, first.id);
    let publication_id = linked.publication_id.unwrap();
    let filter = Filters {
        account_id: account.id.clone(),
        published_from: None,
        published_to: None,
        category_id: None,
        tag_id: None,
        window: 1,
    };
    let rows = || {
        db.read(|conn| query::articles(conn, &filter, Sort::ReadCount, 0))
            .unwrap()
    };
    assert_eq!(rows()[0].read_users, None);
    assert_eq!(rows()[0].read_count, Some(24));
    let period = Period {
        start: day("2026-10-01"),
        end: day("2026-10-02"),
    };
    db.write_analytics(|tx| {
        repository::confirm_period(tx, &first.id, Section::Summary, Some(period), None)
    })
    .unwrap();
    assert_eq!(rows()[0].read_users, Some(10));
    assert_eq!(rows()[0].favorite_users, Some(0));
    let later = stage(Some(&account.id), workbook(12, 30, "2026-10-03"));
    bind(&later.id, &account.id, None, binding("entry1"));
    assert_eq!(rows()[0].read_count, Some(34));
    let disputed = stage(Some(&account.id), workbook(14, 40, "2026-10-03"));
    bind(&disputed.id, &account.id, None, binding("entry1"));
    assert_eq!(rows()[0].read_count, None);
    let conflicts = db.read(|conn| facts::list(conn, &account.id, 0)).unwrap();
    assert_eq!(conflicts.len(), 2);
    let mut resolved = serde_json::to_value(&conflicts[0]).unwrap();
    let sources = resolved["sources"].as_object().unwrap();
    assert!(!sources.is_empty());
    assert!(sources.values().all(|source| source["name"] == "报表.xls" && source["importedAt"].is_i64()));
    resolved["expectedCandidate"] = resolved["selectedCandidate"].clone();
    resolved["expectedStatus"] = resolved["status"].clone();
    let selected = resolved["candidates"]
        .as_array()
        .unwrap()
        .iter()
        .find(|candidate| candidate["value"] == 40)
        .unwrap()["source"]["fileSha256"]
        .clone();
    resolved["selectedCandidate"] = selected;
    let resolution = serde_json::from_value(resolved).unwrap();
    db.write_analytics(|tx| facts::resolve(tx, &resolution))
        .unwrap();
    assert_eq!(rows()[0].read_count, Some(44));
    bind(
        &disputed.id,
        &account.id,
        Some(&publication_id),
        binding("entry2"),
    );
    assert!(
        rows()
            .iter()
            .any(|row| row.id == publication_id && row.read_count == Some(34))
    );
    assert!(
        db.write_analytics(|tx| facts::resolve(tx, &resolution))
            .is_err()
    );
    let overview = db
        .read(|conn| query::overview(conn, &filter, day("2026-10-01"), day("2026-10-02"), ""))
        .unwrap();
    let result = serde_json::to_value(overview).unwrap();
    assert_eq!(result["coverage"]["readUsersMedian"], 10.0);
    assert_eq!(result["coverage"]["imported"], 2);
    assert_eq!(result["trends"][0]["readCountSum"], 70);
    db.write_analytics(|tx| {
        tx.execute("DELETE FROM entries WHERE id='entry1'", [])?;
        Ok(())
    })
    .unwrap();
    let detail = db
        .read(|conn| query::article_detail(conn, &publication_id, None, true))
        .unwrap();
    assert!(detail.publication.entry_id.is_none());
    assert_eq!(detail.daily.len(), 3);
}

#[test]
#[ignore = "representative local performance acceptance"]
fn analytics_query_budget() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("benchmark.sqlite");
    let db = Workspace::open(&path).unwrap();
    let started = Instant::now();
    db.write_analytics(|tx| {
        tx.execute_batch(r#"
          INSERT INTO analytics_accounts(id,name,created_at) VALUES('bench','测试公众号',0);
          WITH RECURSIVE nums(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM nums WHERE i<1000)
          INSERT INTO entries(id,kind,title,content_md,status,created_at,updated_at,published_url)
            SELECT 'e'||i,'article','测试文章 '||i,'# 正文','published',0,0,'https://mp.weixin.qq.com/s/bench'||i FROM nums;
          INSERT INTO analytics_publications(id,account_id,entry_id,published_title,published_url,url_key,published_on)
            SELECT 'p'||id,'bench',id,title,published_url,published_url,date('2026-10-01',printf('+%d days',CAST(substr(id,2) AS INTEGER)%20))
            FROM entries;
          WITH RECURSIVE days(d) AS (VALUES(0) UNION ALL SELECT d+1 FROM days WHERE d<29),
                         channels(c) AS (VALUES(0) UNION ALL SELECT c+1 FROM channels WHERE c<9)
          INSERT INTO analytics_article_facts(publication_id,kind,period_end,period_start,dimension,bucket,metrics,provenance,pending_metrics)
            SELECT p.id,'daily',date(p.published_on,printf('+%d days',d)),date(p.published_on,printf('+%d days',d)),
              CASE c WHEN 0 THEN '' ELSE '渠道'||c END,'',
              json_object('read_users',100-d+c,'read_count',130-d+c,'share_users',3+c,'share_count',4+c),
              json_object('read_users',json_object('fileSha256',printf('%064x',CAST(substr(p.id,3) AS INTEGER)),'parserVersion',1,'coverageEnd',date(p.published_on,'+29 days'))),
              CASE WHEN d=5 AND c=0 AND p.id LIKE '%2' THEN '["read_users"]' ELSE '[]' END
            FROM analytics_publications p CROSS JOIN days CROSS JOIN channels;
          WITH windows(d) AS (VALUES(1),(7),(29))
          INSERT INTO analytics_article_facts(publication_id,kind,period_end,period_start,dimension,bucket,metrics,provenance,pending_metrics)
            SELECT p.id,'summary',date(p.published_on,printf('+%d days',d)),p.published_on,'','',
              json_object('read_users',100+d,'share_users',3,'favorite_users',d,'follow_users',2,'completion_rate',0.24),'{}','[]'
            FROM analytics_publications p CROSS JOIN windows;
          INSERT INTO analytics_imports(id,account_id,publication_id,report_type,file_sha256,source_name,parser_version,imported_at,status,normalized_payload)
            SELECT 'i'||p.id,p.account_id,p.id,'wechat_article',printf('%064x',CAST(substr(p.id,3) AS INTEGER)),'压测.xls',1,0,'matched',
              json_object('title',p.published_title,'template','benchmark','summary',json_object('period',NULL,'data',json_object('read_users',400)),
                'conversion',NULL,'daily',json_object('period',json_object('start',p.published_on,'end',date(p.published_on,'+29 days')),'data',json_array()),'audiences',json_object())
            FROM analytics_publications p;
        "#)?;
        Ok(())
    }).unwrap();
    println!(
        "seed elapsed_ms={} db_bytes={} wal_bytes={}",
        started.elapsed().as_millis(),
        fs::metadata(&path).unwrap().len(),
        fs::metadata(path.with_extension("sqlite-wal"))
            .unwrap()
            .len()
    );
    let filter = Filters {
        account_id: "bench".into(),
        window: 7,
        published_from: None,
        published_to: None,
        category_id: None,
        tag_id: None,
    };
    let mut sidebar = Vec::new();
    let mut dashboard = Vec::new();
    let mut ranking = Vec::new();
    let mut published_markers = Vec::new();
    let mut import_filtered = Vec::new();
    db.read(|conn| {
        let plan = conn.prepare("EXPLAIN QUERY PLAN SELECT metrics FROM analytics_article_facts WHERE publication_id='pe1'
            AND kind='daily' AND period_end BETWEEN '2026-10-01' AND '2026-10-31'")?
            .query_map([], |row| row.get::<_, String>(3))?.collect::<rusqlite::Result<Vec<_>>>()?;
        assert!(plan.iter().any(|line| line.contains("SEARCH") && line.contains("publication_id=?")), "{plan:?}");
        println!("side query plan: {plan:?}");
        for run in 0..25 {
            let start = Instant::now();
            let detail = query::article_detail(conn, &format!("pe{}", run * 33 + 1), None, false)?;
            assert_eq!(detail.daily.len(), 300);
            repository::encode(&detail)?;
            sidebar.push(start.elapsed().as_secs_f64() * 1000.0);
            let start = Instant::now();
            let overview = query::overview(conn, &filter, day("2026-10-08"), day("2026-11-06"),"")?;
            repository::encode(&overview)?;
            dashboard.push(start.elapsed().as_secs_f64() * 1000.0);
            let start = Instant::now();
            let page = query::articles(conn, &filter, Sort::ReadCount, run * 20)?;
            assert_eq!(page.len(), 50);
            repository::encode(&page)?;
            ranking.push(start.elapsed().as_secs_f64() * 1000.0);
        }
        Ok(())
    }).unwrap();
    db.write_analytics(|tx| {
        tx.execute_batch("UPDATE entries SET author='测试公众号',published_at=(SELECT strftime('%s',published_on)*1000
            FROM analytics_publications WHERE entry_id=entries.id);
            DELETE FROM analytics_article_facts WHERE kind='summary' AND publication_id LIKE '%1';")?;
        Ok(())
    }).unwrap();
    db.read(|conn| {
        for run in 0..25 {
            let start = Instant::now();
            let page: Vec<_> = query::published_articles(conn, "bench", run * 20, None)?.into_iter()
                .map(query::PublishedArticleRow::into_article).collect();
            assert_eq!(page.len(), 50);
            repository::encode(&page)?;
            published_markers.push(start.elapsed().as_secs_f64() * 1000.0);
            for window in [1, 7, 29] {
                for imported in [true, false] {
                    let start = Instant::now();
                    let page: Vec<_> = query::published_articles(conn, "bench", run * 20,
                        Some(query::ImportFilter { window, imported }))?.into_iter()
                        .map(query::PublishedArticleRow::into_article).collect();
                    assert_eq!(page.len(), if imported { 50 } else { 0 });
                    repository::encode(&page)?;
                    import_filtered.push(start.elapsed().as_secs_f64() * 1000.0);
                }
            }
        }
        Ok(())
    }).unwrap();
    for (name, samples, budget) in [
        ("sidebar", &mut sidebar, 100.0),
        ("overview", &mut dashboard, 500.0),
        ("ranking", &mut ranking, 500.0),
        ("published_markers_50", &mut published_markers, 100.0),
        ("import_filtered_50", &mut import_filtered, 100.0),
    ] {
        let cold = samples.remove(0);
        samples.sort_by(f64::total_cmp);
        let p95 = samples[(samples.len() * 95).div_ceil(100) - 1];
        println!(
            "{name}: cold={cold:.2}ms warm_p95={p95:.2}ms max={:.2}ms",
            samples[samples.len() - 1]
        );
        assert!(p95 <= budget, "{name} p95 {p95:.2}ms exceeds {budget}ms");
    }
}

#[test]
#[ignore = "representative synchronized audience query acceptance"]
fn synchronized_audience_query_budget() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("audiences.sqlite");
    let db = Workspace::open(&path).unwrap();
    db.write_analytics(|tx| {
        tx.execute_batch(r#"
            INSERT INTO analytics_accounts(id,name,created_at) VALUES('bench','测试公众号',0);
            WITH RECURSIVE nums(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM nums WHERE i<1000)
            INSERT INTO analytics_publications(id,account_id,published_title,published_url,url_key,published_on)
                SELECT 'p'||i,'bench','文章 '||i,'https://mp.weixin.qq.com/s/p'||i,'https://mp.weixin.qq.com/s/p'||i,'2026-10-01' FROM nums;
            INSERT INTO analytics_article_facts
                SELECT id,'summary','2026-10-02','2026-10-01','','','{"read_users":10}','{}','[]' FROM analytics_publications;
            WITH RECURSIVE snapshots(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM snapshots WHERE n<6)
            INSERT INTO analytics_article_facts
                SELECT p.id,'conversion',date('2026-10-01',printf('+%d days',n)),'2026-10-01','','',
                    '{"delivered_users":20,"message_read_users":2}','{}','[]' FROM analytics_publications p CROSS JOIN snapshots;
            WITH RECURSIVE snapshots(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM snapshots WHERE n<6),
                buckets(n) AS (VALUES(0) UNION ALL SELECT n+1 FROM buckets WHERE n<33),
                dimensions(name,size) AS (VALUES('gender',2),('age',9),('region',34))
            INSERT INTO analytics_article_facts
                SELECT p.id,'audience',date('2026-10-01',printf('+%d days',s.n)),'2026-10-01',d.name,'bucket'||b.n,
                    '{"ratio":0.3}','{}','[]' FROM analytics_publications p CROSS JOIN snapshots s CROSS JOIN dimensions d
                    JOIN buckets b ON b.n<d.size;
            WITH RECURSIVE days(n) AS (VALUES(0) UNION ALL SELECT n+1 FROM days WHERE n<29)
            INSERT INTO analytics_article_facts
                SELECT p.id,'daily',date('2026-10-01',printf('+%d days',n)),date('2026-10-01',printf('+%d days',n)),
                    '','','{"read_users":2}','{}','[]' FROM analytics_publications p CROSS JOIN days;
        "#)?;
        Ok(())
    }).unwrap();
    let mut samples = Vec::new();
    let mut response_bytes = 0;
    db.read(|conn| {
        let plan = conn.prepare("EXPLAIN QUERY PLAN SELECT period_start,period_end FROM analytics_article_facts
            WHERE publication_id=?1 AND kind='audience' AND dimension=?2 ORDER BY period_end DESC,period_start LIMIT 1")?
            .query_map(rusqlite::params!["p1","region"], |row| row.get::<_,String>(3))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        assert!(plan.iter().any(|line| line.contains("SEARCH") && line.contains("publication_id=?")), "{plan:?}");
        println!("audience period plan: {plan:?}");
        let conversion_plan = conn.prepare("EXPLAIN QUERY PLAN SELECT period_start,period_end,metrics FROM analytics_article_facts
            WHERE publication_id=?1 AND kind='conversion' ORDER BY period_end DESC,period_start LIMIT 1")?
            .query_map(["p1"], |row| row.get::<_,String>(3))?.collect::<rusqlite::Result<Vec<_>>>()?;
        assert!(conversion_plan.iter().any(|line| line.contains("SEARCH") && line.contains("publication_id=?")), "{conversion_plan:?}");
        println!("conversion period plan: {conversion_plan:?}");
        let before: i64 = conn.query_row("SELECT total_changes()", [], |row| row.get(0))?;
        for run in 0..30 {
            let started = Instant::now();
            let detail = query::article_detail(conn, &format!("p{}", run * 33 + 1), None, true)?;
            assert!(detail.imports.is_empty());
            assert_eq!(detail.daily.len(), 30);
            let report = detail.report.as_ref().unwrap();
            assert_eq!(report.conversion.as_ref().unwrap().period.unwrap().end, day("2026-10-07"));
            assert_eq!(report.audiences.len(), 3);
            assert_eq!(report.audiences[&Section::Region].data.len(), 34);
            assert_eq!(report.audiences[&Section::Region].period.unwrap().end, day("2026-10-07"));
            response_bytes = response_bytes.max(repository::encode(&detail)?.len());
            samples.push(started.elapsed().as_secs_f64() * 1000.0);
        }
        let after: i64 = conn.query_row("SELECT total_changes()", [], |row| row.get(0))?;
        assert_eq!(before, after, "viewing synchronized reports must not write");
        Ok(())
    }).unwrap();
    let cold = samples.remove(0);
    samples.sort_by(f64::total_cmp);
    let p95 = samples[(samples.len() * 95).div_ceil(100) - 1];
    println!("synced audience: publications=1000 facts=307000 history_windows=6 cold={cold:.2}ms p95={p95:.2}ms response_bytes={response_bytes} db_bytes={}", fs::metadata(&path).unwrap().len());
    assert!(p95 <= 100.0, "synchronized audience p95 {p95:.2}ms exceeds 100ms");
}

#[test]
#[ignore = "representative local import throughput and resource acceptance"]
fn analytics_import_budget() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("imports.sqlite");
    let db = Workspace::open(&path).unwrap();
    let account = db
        .write_analytics(|tx| repository::create_account(tx, "压测公众号"))
        .unwrap();
    let started = Instant::now();
    let mut raw_bytes = 0;
    for number in 0..100 {
        let title = format!("2026 年运营分析压测文章 {number}");
        let raw = xlsx(&title, number % 2 == 0);
        let mut file = importer::parse(&raw).unwrap();
        raw_bytes += raw.len();
        let start = day("2026-10-01");
        let end = day("2026-10-30");
        file.report.daily.period = Some(Period { start, end });
        file.report.daily.data = (0..300)
            .map(|row| importer::Daily {
                date: start + chrono::Days::new(row / 10),
                source: if row % 10 == 0 {
                    "全部".into()
                } else {
                    format!("渠道{}", row % 10)
                },
                metrics: std::collections::BTreeMap::from([
                    ("read_users".into(), Some(Value::Integer(97 + row as i64))),
                    ("read_count".into(), Some(Value::Integer(100 + row as i64))),
                    ("share_users".into(), Some(Value::Integer(row as i64 % 13))),
                ]),
            })
            .collect();
        let file = PreparedImport::try_from(file).unwrap();
        let entry_id = format!("article-{number}");
        db.write_analytics(|tx| {
            tx.execute("INSERT INTO entries(id,kind,title,content_md,status,created_at,updated_at,published_at,published_url)
                VALUES(?1,'article',?2,'','published',0,0,strftime('%s','2026-10-01')*1000,?3)",
                rusqlite::params![entry_id,title,format!("https://mp.weixin.qq.com/s/{entry_id}")])?;
            let import=repository::stage_file(tx,Some(&account.id),"bench.xlsx",&file)?;
            repository::bind(tx,&import.id,&account.id,None,&Binding::Entry{id:entry_id,version:1,new_publication:false})?;
            Ok(())
        }).unwrap();
    }
    let (imports, facts) = db
        .read(|conn| {
            Ok((
                conn.query_row("SELECT COUNT(*) FROM analytics_imports", [], |row| {
                    row.get::<_, i64>(0)
                })?,
                conn.query_row("SELECT COUNT(*) FROM analytics_article_facts", [], |row| {
                    row.get::<_, i64>(0)
                })?,
            ))
        })
        .unwrap();
    assert_eq!((imports, facts), (100, 30_000));
    println!(
        "100 imports: elapsed_ms={} input_bytes={} facts={} db_bytes={} wal_bytes={}",
        started.elapsed().as_millis(),
        raw_bytes,
        facts,
        fs::metadata(&path).unwrap().len(),
        fs::metadata(path.with_extension("sqlite-wal"))
            .unwrap()
            .len()
    );
}
