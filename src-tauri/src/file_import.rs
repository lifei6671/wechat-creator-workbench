use crate::{
    assets::Assets,
    content::markdown::Document,
    db::{AppError, Result, Workspace},
};
use pulldown_cmark::{Event, HeadingLevel, Options, Parser, Tag, TagEnd};
use serde::Deserialize;
use tauri::{
    AppHandle, Emitter, State,
    ipc::{InvokeBody, Request},
};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Metadata {
    name: String,
    category_id: Option<String>,
}

#[tauri::command]
pub async fn import_document(
    app: AppHandle,
    state: State<'_, Workspace>,
    assets: State<'_, Assets>,
    request: Request<'_>,
) -> Result<crate::commands::ImportedMarkdown> {
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err(AppError::invalid("请发送文档文件字节"));
    };
    let header = request
        .headers()
        .get("x-document-metadata")
        .and_then(|value| value.to_str().ok())
        .ok_or_else(|| AppError::invalid("缺少文档文件信息"))?;
    let encoded = format!("metadata={header}");
    let (_, metadata) = url::form_urlencoded::parse(encoded.as_bytes())
        .next()
        .expect("metadata parameter is present");
    let metadata: Metadata =
        serde_json::from_str(&metadata).map_err(|_| AppError::invalid("文档文件信息无效"))?;
    let mut document = document_fields(&metadata.name, bytes)?;
    let (body, unavailable_images) = assets.import_dropped_markdown_images(&state, document.body()).await?;
    document.set_body(body);
    let entry = document.create(&state, metadata.category_id)?;
    let _ = app.emit("assets-changed", ());
    Ok(crate::commands::ImportedMarkdown {
        entry,
        unavailable_images,
    })
}

fn document_fields(name: &str, bytes: &[u8]) -> Result<Document> {
    let path = std::path::Path::new(name);
    let extension = path
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or("");
    let plain = extension.eq_ignore_ascii_case("txt");
    if !plain
        && !extension.eq_ignore_ascii_case("md")
        && !extension.eq_ignore_ascii_case("markdown")
    {
        return Err(AppError::invalid("仅支持 Markdown 和 TXT 文件"));
    }
    if bytes.len() > 8 * 1024 * 1024 {
        return Err(AppError::invalid("单个文档不能超过 8 MB"));
    }
    let text = std::str::from_utf8(bytes)
        .map_err(|_| AppError::invalid("文件须使用 UTF-8 编码，请转换编码后重新导入"))?
        .trim_start_matches('\u{feff}');
    let filename = path
        .file_stem()
        .expect("supported document has a filename")
        .to_string_lossy();
    if !plain {
        return crate::content::markdown::parse(text, &filename);
    }
    let normalized = text.replace("\r\n", "\n").replace('\r', "\n");
    let lines = normalized
        .split('\n')
        .enumerate()
        .flat_map(|(index, line)| {
            (index > 0)
                .then(|| Event::InlineHtml("<br>".into()))
                .into_iter()
                .chain(std::iter::once(Event::Text(line.into())))
        });
    let events = std::iter::once(Event::Start(Tag::Paragraph))
        .chain(lines)
        .chain(std::iter::once(Event::End(TagEnd::Paragraph)));
    let mut body = String::new();
    pulldown_cmark_to_cmark::cmark(events, &mut body, Options::empty())
        .map_err(|error| AppError::new("IMPORT_FAILED", error.to_string()))?;
    Ok(Document::plain(filename.into_owned(), body))
}

pub(crate) fn import_title(markdown: &str) -> Option<(String, &str)> {
    let line_end = markdown.find(['\r', '\n']).unwrap_or(markdown.len());
    let after_marker = markdown[..line_end]
        .trim_start_matches(' ')
        .strip_prefix('#')?;
    if !after_marker.starts_with([' ', '\t']) {
        return None;
    }
    let mut events = Parser::new(markdown);
    if !matches!(
        events.next(),
        Some(Event::Start(Tag::Heading {
            level: HeadingLevel::H1,
            ..
        }))
    ) {
        return None;
    }
    let mut title = String::new();
    for event in events.take_while(|event| !matches!(event, Event::End(TagEnd::Heading(_)))) {
        if let Event::Text(text) | Event::Code(text) = event {
            title.push_str(&text);
        }
    }
    let title = title.trim();
    (!title.is_empty()).then(|| {
        (
            title.to_owned(),
            markdown[line_end..].trim_start_matches(['\r', '\n']),
        )
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fields(name: &str, bytes: &[u8]) -> (String, String) {
        let db = Workspace::open(std::path::Path::new(":memory:")).unwrap();
        let entry = document_fields(name, bytes).unwrap().create(&db, None).unwrap();
        let value = serde_json::to_value(entry).unwrap();
        (value["title"].as_str().unwrap().into(), value["contentMd"].as_str().unwrap().into())
    }

    #[test]
    fn dropped_markdown_reuses_title_rules_and_keeps_body() {
        assert_eq!(
            fields(
                "素材.MARKDOWN",
                "\u{feff}# **标题**\r\n\r\n正文\n".as_bytes()
            ),
            ("标题".into(), "正文\n".into())
        );
        assert_eq!(
            fields("灵感.md", b"## body"),
            ("灵感".into(), "## body".into())
        );
        assert_eq!(
            fields("empty.md", b""),
            ("empty".into(), "".into())
        );
    }

    #[test]
    fn txt_keeps_literal_markdown_html_and_line_breaks() {
        let text = "# 原样标题\n**不是加粗**\n[不是链接](https://example.com)\n<img src=x>\n\n- 不是列表\n1. 不是列表\n";
        let (title, body) = fields("灵感.TXT", text.as_bytes());
        assert_eq!(title, "灵感");
        let mut actual = String::new();
        for event in Parser::new(&body) {
            match event {
                Event::Text(value) => actual.push_str(&value),
                Event::SoftBreak | Event::HardBreak => actual.push('\n'),
                Event::InlineHtml(value) if value.as_ref() == "<br>" => actual.push('\n'),
                Event::Start(Tag::Paragraph) | Event::End(TagEnd::Paragraph) => {}
                other => panic!("TXT was interpreted as markup: {other:?}"),
            }
        }
        assert_eq!(actual.trim_end_matches('\n'), text.trim_end_matches('\n'));
    }

    #[test]
    fn rejects_unsupported_oversized_and_invalid_utf8_documents() {
        assert!(document_fields("image.png", b"text").is_err());
        assert!(document_fields("test.txt", &[0xff, 0xfe]).is_err());
        assert!(document_fields("test.md", &vec![b'a'; 8 * 1024 * 1024 + 1]).is_err());
    }
}
