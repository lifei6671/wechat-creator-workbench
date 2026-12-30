use super::{
    CustomProperty, Entry, Fields, Kind, PropertyValue, get_entry, insert_entry_with_source_policy,
};
use crate::db::{AppError, Result, Workspace};
use serde_json::{Map, Value, json};

pub(crate) struct Document {
    kind: Kind,
    fields: Fields,
}

impl Document {
    pub(crate) fn body(&self) -> &str {
        &self.fields.content_md
    }

    pub(crate) fn set_body(&mut self, body: String) {
        self.fields.content_md = body;
    }

    pub(crate) fn plain(title: String, body: String) -> Self {
        let mut fields = Fields::empty(Kind::Article);
        fields.title = title;
        fields.content_md = body;
        Self {
            kind: Kind::Article,
            fields,
        }
    }

    pub(crate) fn create(mut self, db: &Workspace, category: Option<String>) -> Result<Entry> {
        self.fields.category_id = category;
        db.write(|tx| insert_entry_with_source_policy(tx, self.kind, self.fields, None, true))
    }
}

pub(crate) fn split_frontmatter(markdown: &str) -> Option<(&str, &str)> {
    let mut lines = markdown.split_inclusive('\n');
    let first = lines.next().unwrap_or("");
    if first.trim_end_matches(['\r', '\n']) == "---" {
        let mut end = first.len();
        let mut closed = None;
        for line in lines {
            let marker = line.trim_end_matches(['\r', '\n']);
            if marker == "---" || marker == "..." {
                closed = Some((end, end + line.len()));
                break;
            }
            end += line.len();
        }
        let (end, body_start) = closed?;
        Some((&markdown[first.len()..end], &markdown[body_start..]))
    } else {
        None
    }
}

fn document_heading(title: &str) -> Option<String> {
    let title = title.trim();
    if title.is_empty() {
        return None;
    }
    let mut heading = String::from("# ");
    for ch in title.replace("\r\n", "\n").chars() {
        match ch {
            '\r' | '\n' => heading.push(' '),
            '\\' | '`' | '*' | '_' | '[' | '<' | '~' | '&' => {
                heading.push('\\');
                heading.push(ch);
            }
            _ => heading.push(ch),
        }
    }
    if heading.ends_with('#') && heading.trim_end_matches('#').ends_with([' ', '\t']) {
        heading.insert(heading.len() - 1, '\\');
    }
    Some(heading)
}

pub(crate) fn parse(markdown: &str, filename: &str) -> Result<Document> {
    let markdown = markdown.trim_start_matches('\u{feff}');
    let frontmatter = split_frontmatter(markdown);
    let (metadata, body) = if let Some((yaml, body)) = frontmatter {
        let metadata = yaml_serde::from_str::<Option<yaml_serde::Mapping>>(yaml)
            .map_err(|error| AppError::invalid(format!("Markdown 元数据无效：{error}")))?;
        let metadata = serde_json::to_value(metadata.unwrap_or_default())
            .map_err(|error| AppError::invalid(format!("Markdown 元数据无效：{error}")))?;
        (
            metadata
                .as_object()
                .expect("YAML mapping becomes an object")
                .clone(),
            body,
        )
    } else {
        (Map::new(), markdown)
    };
    let mut metadata = metadata;
    let property_types: std::collections::BTreeMap<String, String> = metadata
        .remove("customPropertyTypes")
        .map(serde_json::from_value)
        .transpose()
        .map_err(|error| AppError::invalid(format!("自定义属性类型无效：{error}")))?
        .unwrap_or_default();
    let kind = metadata
        .remove("kind")
        .map(serde_json::from_value::<Kind>)
        .transpose()
        .map_err(|error| AppError::invalid(format!("Markdown 内容类型无效：{error}")))?
        .unwrap_or(Kind::Article);
    let (title, body) = if let Some(value) = metadata.get("title") {
        // Remove only the exported heading and its separator, keeping body whitespace intact.
        let body = value
            .as_str()
            .and_then(document_heading)
            .and_then(|heading| body.strip_prefix(&heading))
            .and_then(|rest| {
                rest.strip_prefix("\n\n")
                    .or_else(|| rest.strip_prefix("\r\n\r\n"))
            })
            .unwrap_or(body);
        (filename.to_owned(), body)
    } else {
        let heading_body = if frontmatter.is_some() {
            body.trim_start_matches(['\r', '\n'])
        } else {
            body
        };
        crate::file_import::import_title(heading_body)
            .unwrap_or_else(|| (filename.to_owned(), body))
    };
    let mut fields = serde_json::to_value(Fields::empty(kind)).expect("fields serialize");
    let fields = fields.as_object_mut().expect("fields are an object");
    fields.insert("title".into(), json!(title));
    fields.insert("status".into(), json!(kind.statuses()[0]));
    fields.insert("categoryId".into(), Value::Null);
    fields.insert("contentMd".into(), json!(body));
    let mut custom = Vec::new();
    for (key, value) in metadata {
        match key.as_str() {
            "title"
            | "status"
            | "tags"
            | "summary"
            | "author"
            | "source"
            | "publishedAt"
            | "publishedUrl"
            | "publicationPlatforms"
            | "customProperties" => {
                fields.insert(key, value);
            }
            _ => {
                if let Some(kind) = property_types.get(&key) {
                    let property = serde_json::from_value(
                        json!({"key": key, "kind": kind, "value": value}),
                    )
                    .map_err(|error| AppError::invalid(format!("属性 {key} 无效：{error}")))?;
                    custom.push(property);
                    continue;
                }
                let value = match value {
                    Value::String(text) => {
                        if text.len() == 10
                            && chrono::NaiveDate::parse_from_str(&text, "%Y-%m-%d").is_ok()
                        {
                            PropertyValue::Date(text)
                        } else {
                            PropertyValue::Text(text)
                        }
                    }
                    Value::Array(items) => PropertyValue::Tags(
                        items
                            .into_iter()
                            .map(serde_json::from_value::<String>)
                            .collect::<std::result::Result<_, _>>()
                            .map_err(|error| {
                                AppError::invalid(format!("属性 {key} 必须是文本列表：{error}"))
                            })?,
                    ),
                    Value::Bool(value) => PropertyValue::Text(value.to_string()),
                    Value::Number(value) => PropertyValue::Text(value.to_string()),
                    Value::Null => PropertyValue::Text(String::new()),
                    Value::Object(_) => {
                        return Err(AppError::invalid(format!("属性 {key} 不支持嵌套对象")));
                    }
                };
                custom.push(CustomProperty { key, value });
            }
        }
    }
    let mut fields: Fields = serde_json::from_value(Value::Object(std::mem::take(fields)))
        .map_err(|error| AppError::invalid(format!("Markdown 属性无效：{error}")))?;
    fields
        .custom_properties
        .get_or_insert_default()
        .extend(custom);
    fields.encoded_properties()?;
    Ok(Document { kind, fields })
}

pub(crate) fn encode(entry: &Entry, body: &str) -> Result<String> {
    let mut metadata = json!({
        "tags": entry.fields.tags, "summary": entry.fields.summary,
        "author": entry.fields.author, "source": entry.fields.source,
        "publishedAt": entry.fields.published_at, "publishedUrl": entry.fields.published_url,
        "publicationPlatforms": entry.fields.publication_platforms,
    });
    let fields = metadata.as_object_mut().expect("fields are an object");
    fields.insert("title".into(), json!(entry.row.title));
    fields.insert("kind".into(), json!(entry.row.kind));
    fields.insert("status".into(), json!(entry.row.status));
    let mut types = Map::new();
    let mut reserved = Vec::new();
    for property in entry.fields.custom_properties.iter().flatten() {
        if fields.contains_key(&property.key)
            || matches!(
                property.key.as_str(),
                "customProperties"
                    | "customPropertyTypes"
                    | "contentMd"
                    | "coverAssetId"
                    | "themeId"
                    | "wechatPublication"
            )
        {
            reserved.push(property);
            continue;
        }
        let (kind, value) = match &property.value {
            PropertyValue::Text(value) => ("text", json!(value)),
            PropertyValue::Date(value) => ("date", json!(value)),
            PropertyValue::Tags(value) => ("tags", json!(value)),
        };
        fields.insert(property.key.clone(), value);
        types.insert(property.key.clone(), json!(kind));
    }
    if !types.is_empty() {
        fields.insert("customPropertyTypes".into(), Value::Object(types));
    }
    if !reserved.is_empty() {
        fields.insert("customProperties".into(), json!(reserved));
    }
    let yaml = yaml_serde::to_string(&metadata).map_err(|error| {
        AppError::new(
            "EXPORT_FAILED",
            format!("无法生成 Markdown 元数据：{error}"),
        )
    })?;
    let mut markdown = format!("---\n{yaml}---\n");
    let first_line = body
        .trim_start_matches(['\r', '\n'])
        .lines()
        .next()
        .unwrap_or("");
    if let Some(heading) = document_heading(&entry.row.title)
        && first_line != heading
        && first_line.strip_prefix("# ") != Some(entry.row.title.trim())
    {
        markdown.push_str(&heading);
        markdown.push_str("\n\n");
    }
    markdown.push_str(body);
    Ok(markdown)
}

impl Workspace {
    pub(crate) fn export_markdown(&self, id: &str) -> Result<(String, String)> {
        self.read(|conn| {
            let entry = get_entry(conn, id)?;
            let markdown = encode(&entry, &entry.fields.content_md)?;
            Ok((entry.row.title, markdown))
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn memory() -> Workspace {
        Workspace::open(std::path::Path::new(":memory:")).unwrap()
    }

    #[test]
    fn markdown_metadata_roundtrip_restores_saved_properties_and_body() {
        let db = memory();
        let mut fields = Fields::empty(Kind::Article);
        fields.title = "标题: \"测试\" # YAML".into();
        fields.content_md = "\n# 正文标题\n\n![图](https://example.com/a.png)\n---\n".into();
        fields.status = "published".into();
        fields.tags = vec!["中文".into(), "nested/tag".into()];
        fields.author = Some("作者".into());
        fields.summary = "摘要\n第二行".into();
        fields.published_at = Some(1796608824000);
        fields.published_url = "https://example.com/article".into();
        fields.publication_platforms = Some(vec![super::super::PublicationPlatform {
            platform: "微信".into(),
            url: "https://mp.weixin.qq.com/s/test".into(),
        }]);
        fields.source = Some(super::super::Source {
            url: "https://example.com/source".into(),
            author: "原作者".into(),
            account_name: "来源".into(),
            original_published_at: Some(1700000000000),
            imported_at: Some(1700000000001),
        });
        fields.custom_properties = Some(vec![
            CustomProperty {
                key: "文本日期".into(),
                value: PropertyValue::Text("2026-12-07".into()),
            },
            CustomProperty {
                key: "空日期".into(),
                value: PropertyValue::Date(String::new()),
            },
            CustomProperty {
                key: "日期".into(),
                value: PropertyValue::Date("2026-12-07".into()),
            },
            CustomProperty {
                key: "自定义标签".into(),
                value: PropertyValue::Tags(vec!["a: b".into(), "#tag".into()]),
            },
            CustomProperty {
                key: "title".into(),
                value: PropertyValue::Text("同名自定义属性".into()),
            },
        ]);
        let original = db.create_entry(Kind::Article, Some(fields), None).unwrap();
        let (_, markdown) = db.export_markdown(&original.row.id).unwrap();
        assert!(markdown.starts_with("---\n"));
        assert!(markdown.contains("日期: 2026-12-07") || markdown.contains("日期: '2026-12-07'"));
        // Import back into the same workspace, including a source URL already present there.
        let imported = parse(&markdown, "renamed")
            .unwrap()
            .create(&db, None)
            .unwrap();
        let mut before = serde_json::to_value(&original.fields).unwrap();
        let mut after = serde_json::to_value(&imported.fields).unwrap();
        for value in [&mut before, &mut after] {
            value["customProperties"]
                .as_array_mut()
                .unwrap()
                .sort_by_key(|item| item["key"].as_str().unwrap().to_owned());
        }
        assert_eq!(before, after);
        assert_eq!(original.row.title, imported.row.title);
        assert_eq!(original.row.status, imported.row.status);
        // The same file also imports into an empty workspace.
        parse(&markdown, "renamed")
            .unwrap()
            .create(&memory(), None)
            .unwrap();
    }

    #[test]
    fn exported_heading_is_stable_and_never_replaces_a_section() {
        let db = memory();
        for (title, body, expected) in [
            ("标题", "正文", "# 标题\n\n正文"),
            ("标题", "# 标题\n\n正文", "# 标题\n\n正文"),
            ("标题", "## 标题\n正文", "# 标题\n\n## 标题\n正文"),
            ("标题", "", "# 标题\n\n"),
            ("", "正文", "正文"),
        ] {
            let entry = Document::plain(title.into(), body.into())
                .create(&db, None)
                .unwrap();
            let (_, output) = db.export_markdown(&entry.row.id).unwrap();
            assert_eq!(split_frontmatter(&output).unwrap().1, expected);
            let imported = parse(&output, "renamed")
                .unwrap()
                .create(&db, None)
                .unwrap();
            assert_eq!(db.export_markdown(&imported.row.id).unwrap().1, output);
        }
    }

    #[test]
    fn exported_title_is_literal_and_crlf_import_preserves_leading_body_lines() {
        let db = memory();
        let title = "示例 ![图](asset://missing) **文本** #";
        let entry = Document::plain(title.into(), "\n正文".into())
            .create(&db, None)
            .unwrap();
        let (_, output) = db.export_markdown(&entry.row.id).unwrap();
        let heading = split_frontmatter(&output).unwrap().1;
        assert_eq!(crate::file_import::import_title(heading).unwrap().0, title);
        let document = parse(&output.replace('\n', "\r\n"), "renamed").unwrap();
        assert_eq!(document.body(), "\r\n正文");
    }

    #[test]
    fn obsidian_metadata_supports_lists_dates_bom_and_crlf() {
        let input = "\u{feff}---\r\ntitle: 元数据标题\r\ntags: [one, 中文]\r\n项目: 示例\r\n截止: 2026-12-07\r\n相关: [甲, 乙]\r\n---\r\n# 正文标题\r\n正文";
        let entry = parse(input, "filename")
            .unwrap()
            .create(&memory(), None)
            .unwrap();
        assert_eq!(entry.row.title, "元数据标题");
        assert_eq!(entry.fields.content_md, "# 正文标题\r\n正文");
        assert_eq!(entry.fields.tags, ["one", "中文"]);
        let properties = serde_json::to_value(entry.fields.custom_properties).unwrap();
        assert!(
            properties
                .as_array()
                .unwrap()
                .iter()
                .any(|item| item["key"] == "截止" && item["kind"] == "date")
        );
    }

    #[test]
    fn metadata_without_title_uses_heading_then_filename_and_keeps_kind() {
        for (kind, status) in [
            ("idea", "inbox"),
            ("reference", "unread"),
            ("article", "draft"),
        ] {
            let input = format!("---\nkind: {kind}\n---\n\n# 标题\n\n正文");
            let entry = parse(&input, "filename")
                .unwrap()
                .create(&memory(), None)
                .unwrap();
            assert_eq!(entry.row.kind, kind);
            assert_eq!(entry.row.status, status);
            assert_eq!(entry.row.title, "标题");
            assert_eq!(entry.fields.content_md, "正文");
        }
        let entry = parse("---\ntags: []\n...\n正文", "filename")
            .unwrap()
            .create(&memory(), None)
            .unwrap();
        assert_eq!(entry.row.title, "filename");
        for input in ["---\n正文", "\n# 正文标题"] {
            let entry = parse(input, "filename")
                .unwrap()
                .create(&memory(), None)
                .unwrap();
            assert_eq!(entry.row.title, "filename");
            assert_eq!(entry.fields.content_md, input);
        }
        assert!(parse("---\n---\n正文", "filename").is_ok());
    }

    #[test]
    fn invalid_metadata_does_not_create_partial_entries() {
        let db = memory();
        for input in [
            "---\ntitle: [broken\n---\nbody",
            "---\ntags: wrong\n---\nbody",
            "---\nkind: bad\n---\nbody",
            "---\ncustomProperties: [{key: a, kind: date, value: bad}]\n---\nbody",
            "---\ntitle: one\ntitle: two\n---\nbody",
        ] {
            assert!(parse(input, "filename").is_err(), "{input}");
        }
        let document = parse("---\nstatus: invalid\n---\nbody", "filename").unwrap();
        assert!(document.create(&db, None).is_err());
        assert_eq!(
            db.read(
                |conn| Ok(conn.query_row("SELECT COUNT(*) FROM entries", [], |row| row
                    .get::<_, i64>(0))?)
            )
            .unwrap(),
            0
        );
    }

    #[test]
    #[ignore = "local Markdown import/export resource measurement"]
    fn large_markdown_metadata_roundtrip_measurement() {
        let db = memory();
        let body = "正文内容，无需网络。\n".repeat(160_000);
        let input =
            format!("---\ntitle: 长文测试\ntags: [写作, 长文]\n截止: 2026-12-07\n---\n{body}");
        let mut elapsed = Vec::new();
        for _ in 0..5 {
            let start = std::time::Instant::now();
            let entry = parse(&input, "filename")
                .unwrap()
                .create(&db, None)
                .unwrap();
            let (_, output) = db.export_markdown(&entry.row.id).unwrap();
            assert_eq!(parse(&output, "renamed").unwrap().body(), body);
            elapsed.push(start.elapsed().as_millis());
        }
        eprintln!(
            "Markdown roundtrip: {} bytes, 5 iterations, elapsed_ms={elapsed:?}; in-memory SQLite; no network",
            input.len()
        );
    }
}
