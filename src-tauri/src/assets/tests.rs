use super::*;
use crate::content::collections::{NodeContent, Position};
use std::io::Cursor;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
};

#[test]
fn external_image_github_blob_urls_use_raw_files() {
    for (page, raw) in [
        (
            "https://github.com/iagoesteevezz/toysRust/blob/main/docs/readme/compare-memory.webp",
            "https://raw.githubusercontent.com/iagoesteevezz/toysRust/main/docs/readme/compare-memory.webp",
        ),
        (
            "https://github.com/Owner/Repo/blob/feature/ui/a%20b%23c.svg?raw=true#preview",
            "https://raw.githubusercontent.com/Owner/Repo/feature/ui/a%20b%23c.svg",
        ),
        (
            "https://github.com/owner/blob/blob/a1b2c3/image.png",
            "https://raw.githubusercontent.com/owner/blob/a1b2c3/image.png",
        ),
    ] {
        assert_eq!(remote_image_url(page).unwrap().as_str(), raw);
        assert_eq!(remote_image_url(raw).unwrap().as_str(), raw);
    }
    for url in [
        "https://github.com/owner/repo/tree/main/image.png",
        "https://github.com/owner/repo/blob/main",
        "https://github.com/owner/repo/blob/main/",
        "https://github.com.example.org/owner/repo/blob/main/image.png?x=1",
        "https://github.com:8443/owner/repo/blob/main/image.png",
        "https://cdn.example.org/owner/repo/blob/main/image.png?token=123",
    ] {
        assert_eq!(remote_image_url(url).unwrap().as_str(), url);
    }
    assert!(remote_image_url("https://user@github.com/a/b/blob/main/x.png").is_err());
}

#[tokio::test]
async fn external_image_github_publication_and_export_only_rewrite_images() {
    let (folder, db, assets) = setup();
    let page = "https://github.com/owner/repo/blob/main/docs/image.webp";
    let raw = "https://raw.githubusercontent.com/owner/repo/main/docs/image.webp";
    assert_eq!(assets.public_image(&db, page).await.unwrap(), raw);
    let path = folder.path().join("article.md");
    let markdown = format!("[查看原文件]({page})\n\n![图片]({page} \"标题\")\n\n<img src=\"{page}\">");
    assets
        .export_markdown_file(&db, &markdown, &path)
        .await
        .unwrap();
    assert_eq!(
        std::fs::read_to_string(path).unwrap(),
        format!("[查看原文件]({page})\n\n![图片]({raw} \"标题\")\n\n<img src=\"{raw}\">")
    );
}

#[tokio::test]
async fn external_image_webpages_report_a_direct_link_error() {
    for (mime, body) in [
        ("Text/HTML; charset=utf-8", "<p>网页</p>"),
        ("application/xhtml+xml", "<?xml version=\"1.0\"?><html/>"),
        ("application/octet-stream", "\u{feff}\n <!DOCTYPE  HTML>\n<html>"),
        ("image/webp", "  <HTML lang=\"zh\">"),
    ] {
        let response = http::Response::builder()
            .header(http::header::CONTENT_TYPE, mime)
            .body(body)
            .unwrap();
        let error =
            Assets::read_image_body(response.into(), "外链图片", "IMAGE_NETWORK", "IMAGE_TIMEOUT")
                .await
                .unwrap_err();
        assert_eq!(
            error.to_string(),
            "IMAGE_FORMAT: 该链接指向网页，请使用图片直链"
        );
    }
}

#[tokio::test]
async fn external_image_html_is_not_cached_and_retry_preserves_http_and_svg_errors() {
    let (folder, db, assets) = setup();
    let mut assets = assets.with_image_cache(&folder.path().join("image-cache"));
    let (listener, url) = image_origin(&mut assets).await;
    for (status, body, message) in [
        ("200 OK", "<html>login</html>", "该链接指向网页，请使用图片直链"),
        ("404 Not Found", "<html>missing</html>", "HTTP 404"),
        ("200 OK", "<svg>", "SVG 文件格式无效"),
    ] {
        let (result, _) = tokio::join!(
            assets.read(&db, &url),
            serve_image_response(
                &listener,
                status,
                "Cache-Control: max-age=3600\r\n",
                body.as_bytes()
            )
        );
        assert!(result.unwrap_err().to_string().contains(message));
    }
    let bytes = png();
    let (result, _) = tokio::join!(
        assets.read_image(&db, &url, true),
        serve_image_response(&listener, "200 OK", "", &bytes)
    );
    assert_eq!(result.unwrap(), bytes);
}

#[tokio::test]
async fn external_resources_reject_loopback_dns() {
    let (_folder, db, assets) = setup();
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let url = format!(
        "http://localhost:{}/image.png",
        listener.local_addr().unwrap().port()
    );
    assert_eq!(
        assets.read(&db, &url).await.unwrap_err().code(),
        "IMAGE_NETWORK"
    );
    assert_eq!(
        assets.localize(&db, &url).await.unwrap_err().code(),
        "IMAGE_NETWORK"
    );
    assert_eq!(
        assets
            .fetch_external_page(&url::Url::parse(&url).unwrap())
            .await
            .unwrap_err()
            .code(),
        "LINK_NETWORK"
    );
    assert!(
        tokio::time::timeout(Duration::from_millis(50), listener.accept())
            .await
            .is_err()
    );
}

#[test]
fn external_dns_accepts_proxy_fake_ips_without_allowing_literal_fake_ip_urls() {
    for address in [
        "198.18.0.0",
        "198.18.0.20",
        "198.19.255.255",
        "::ffff:198.18.0.20",
    ] {
        let ip: IpAddr = address.parse().unwrap();
        assert!(external_dns_ip(ip), "DNS answer {address}");
        assert!(!public_ip(ip), "literal address {address}");
    }
    for address in [
        "127.0.0.1",
        "10.0.0.1",
        "172.16.0.1",
        "192.168.1.1",
        "169.254.169.254",
        "100.64.0.1",
        "198.51.100.1",
        "0.0.0.0",
        "224.0.0.1",
        "::1",
        "fd00::1",
        "fe80::1",
        "::ffff:127.0.0.1",
        "::ffff:192.168.1.1",
    ] {
        assert!(
            !external_dns_ip(address.parse().unwrap()),
            "DNS answer {address}"
        );
    }
    for address in ["8.8.8.8", "1.1.1.1", "2606:4700:4700::1111"] {
        assert!(
            external_dns_ip(address.parse().unwrap()),
            "public DNS answer {address}"
        );
    }
    for address in [
        "http://198.18.0.20/image.png",
        "http://[::ffff:198.18.0.20]/image.png",
    ] {
        assert!(!has_public_image_host(&remote_image_url(address).unwrap()));
    }
}

#[tokio::test]
async fn external_dns_filters_redirect_destinations() {
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let address = listener.local_addr().unwrap();
    let client = reqwest::Client::builder()
        .no_proxy()
        .dns_resolver(Arc::new(ExternalResourceDns))
        .resolve("images.example.test", address)
        .timeout(Duration::from_secs(5))
        .build()
        .unwrap();
    let server = tokio::spawn(async move {
        serve_image_response(
            &listener,
            "302 Found",
            &format!("Location: http://localhost:{}/private\r\n", address.port()),
            &[],
        )
        .await;
        assert!(
            tokio::time::timeout(Duration::from_millis(100), listener.accept())
                .await
                .is_err()
        );
    });
    let failure = client
        .get(format!(
            "http://images.example.test:{}/image.png",
            address.port()
        ))
        .send()
        .await
        .unwrap_err();
    assert!(format!("{failure:?}").contains("外部资源不能访问本机或内网地址"));
    server.await.unwrap();
}

#[tokio::test]
async fn reimporting_the_verified_original_repairs_a_corrupt_shared_file() {
    let (_root, db, assets) = setup();
    let bytes = png();
    let id = assets.import(&db, "original.png", &bytes).unwrap();
    let file = db.read(|conn| by_id(conn, &id)).unwrap();
    let path = assets.root.join(file.path.unwrap());
    std::fs::write(&path, b"corrupt original").unwrap();
    assert_eq!(assets.import_to_library(&db, "recovered.png", &bytes).unwrap(), id);
    assert_eq!(std::fs::read(&path).unwrap(), bytes);
    assert_eq!(assets.read_image(&db, &format!("asset://{id}"), false).await.unwrap(), bytes);
}

#[tokio::test]
async fn topic_screenshots_are_hidden_and_retained_until_the_last_reference_is_removed() {
    let (folder, db, assets) = setup();
    let collection =
        serde_json::to_value(db.save_collection(None, "研究图片", "").unwrap()).unwrap();
    let collection_id = collection["id"].as_str().unwrap();
    let bytes = png();
    let asset = assets.import(&db, "screenshot.png", &bytes).unwrap();
    db.create_collection_node(
        collection_id,
        NodeContent::Image {
            asset_id: asset.clone(),
        },
        serde_json::from_value::<Position>(serde_json::json!({ "x": 0, "y": 0 })).unwrap(),
    )
    .unwrap();
    assert!(assets.library(&db, 50).unwrap().items.is_empty());
    assets.cleanup(&db).await.unwrap();
    let url = format!("asset://{asset}");
    assert_eq!(assets.read(&db, &url).await.unwrap(), bytes);

    let assets = Assets::new(folder.path().join("assets"), &db).unwrap();
    let entry = db
        .create_external(
            crate::content::Kind::Article,
            crate::content::EntryPatch {
                content_md: Some(format!("![图]({url})")),
                ..Default::default()
            },
        )
        .unwrap();
    let library = assets.library(&db, 50).unwrap();
    assert_eq!(library.page, 0);
    assert_eq!(library.items[0].id, asset);
    db.delete_collection(collection_id).unwrap();
    assets.cleanup(&db).await.unwrap();
    assert_eq!(assets.read(&db, &url).await.unwrap(), bytes);

    let assets = Assets::new(folder.path().join("assets"), &db).unwrap();
    let entry_id = serde_json::to_value(entry).unwrap()["id"]
        .as_str()
        .unwrap()
        .to_owned();
    db.update_external(
        &entry_id,
        1,
        crate::content::EntryPatch {
            content_md: Some(String::new()),
            ..Default::default()
        },
    )
    .unwrap();
    assets.cleanup(&db).await.unwrap();
    assert_eq!(assets.read(&db,&url).await.unwrap(),bytes);
    db.write(|tx| {tx.execute("UPDATE asset_cleanup_candidates SET first_unreferenced_at=?1",[crate::db::now()-7*24*60*60*1000-1])?;Ok(())}).unwrap();
    db.begin_exit();db.start_cleaning();
    assets.cleanup_for_update(&db).await.unwrap();
    assert_eq!(
        assets.read(&db, &url).await.unwrap_err().code(),
        "ASSET_MISSING"
    );
}

async fn serve_image(listener: TcpListener, bytes: Vec<u8>) {
    serve_image_response(&listener, "200 OK", "", &bytes).await;
}

async fn serve_image_response(
    listener: &TcpListener,
    status: &str,
    extra_headers: &str,
    bytes: &[u8],
) -> String {
    let (mut stream, _) = tokio::time::timeout(Duration::from_secs(5), listener.accept())
        .await
        .unwrap()
        .unwrap();
    let mut request = Vec::new();
    while !request.ends_with(b"\r\n\r\n") {
        request.push(stream.read_u8().await.unwrap());
    }
    let headers = format!(
        "HTTP/1.1 {status}\r\nContent-Type: image/png\r\nContent-Length: {}\r\n{extra_headers}Connection: close\r\n\r\n",
        bytes.len()
    );
    stream.write_all(headers.as_bytes()).await.unwrap();
    stream.write_all(bytes).await.unwrap();
    stream.shutdown().await.unwrap();
    String::from_utf8(request).unwrap()
}

async fn image_origin(assets: &mut Assets) -> (TcpListener, String) {
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let address = listener.local_addr().unwrap();
    assets.external_http = reqwest::Client::builder()
        .no_proxy()
        .resolve("images.example.test", address)
        .timeout(Duration::from_secs(5))
        .build()
        .unwrap();
    let url = format!("http://images.example.test:{}/sample.png", address.port());
    (listener, url)
}

#[tokio::test]
async fn public_image_previews_cache_on_disk_without_creating_assets() {
    let (folder, db, mut assets) = setup();
    let cache = folder.path().join("image-cache");
    assets = assets.with_image_cache(&cache);
    let (listener, url) = image_origin(&mut assets).await;
    let bytes = png();
    let request = serve_image_response(
        &listener,
        "200 OK",
        "Cache-Control: max-age=3600\r\n",
        &bytes,
    );
    let (loaded, repeated, _) =
        tokio::join!(assets.read(&db, &url), assets.read(&db, &url), request);
    assert_eq!(loaded.unwrap(), bytes);
    assert_eq!(repeated.unwrap(), bytes);
    drop(listener);
    drop(assets);
    let assets = Assets::new(folder.path().join("assets"), &db)
        .unwrap()
        .with_image_cache(&cache);
    assert_eq!(assets.read(&db, &url).await.unwrap(), bytes);
    assert!(assets.library(&db, 0).unwrap().items.is_empty());
    assert!(!folder.path().join("assets").exists());

    let missing = assets.read(&db, "asset://missing").await.unwrap_err();
    assert_eq!(missing.code(), "ASSET_MISSING");

    let id = assets.import(&db, "sample.png", &bytes).unwrap();
    assert_eq!(
        assets.read(&db, &format!("asset://{id}")).await.unwrap(),
        bytes
    );
}

#[tokio::test]
async fn external_svg_with_scripts_and_embedded_resources_is_isolated_as_png() {
    let (folder, db, assets) = setup();
    let mut assets = assets.with_image_cache(&folder.path().join("image-cache"));
    let (listener, url) = image_origin(&mut assets).await;
    let url = url.strip_suffix(".png").unwrap();
    let local_image = folder.path().join("never-read.png");
    std::fs::write(&local_image, png()).unwrap();
    let data_image = base64::Engine::encode(&base64::engine::general_purpose::STANDARD, png());
    let badge = format!(
        r##"<svg xmlns="http://www.w3.org/2000/svg" width="10" height="4" onload="alert(1)">
            <rect width="2" height="4" fill="#0f0"/>
            <script>alert(1)</script>
            <image href="{}" x="3" width="2" height="4"/>
            <image href="data:image/png;base64,{data_image}" x="6" width="2" height="4"/>
        </svg>"##,
        url::Url::from_file_path(&local_image).unwrap(),
    );
    let (preview, _) = tokio::join!(
        assets.read(&db, url),
        serve_image_response(
            &listener,
            "200 OK",
            "Cache-Control: max-age=3600\r\n",
            badge.as_bytes()
        )
    );
    let preview = preview.unwrap();
    assert_eq!(image_header(&preview).unwrap(), (ImageFormat::Png, 10, 4));
    let image = image::load_from_memory(&preview).unwrap().to_rgba8();
    assert_eq!(image.get_pixel(0, 0).0, [0, 255, 0, 255]);
    assert_eq!(image.get_pixel(3, 2).0[3], 0);
    assert_eq!(image.get_pixel(6, 2).0[3], 0);

    drop(listener);
    let markdown =
        format!("[![徽标]({url})](https://github.com/example/repo)\n\n<img src=\"{url}\">");
    let (imported, unavailable) = assets
        .import_link_images(&db, markdown, true)
        .await
        .unwrap();
    assert_eq!(unavailable, 0);
    assert!(!imported.contains(url));
    let references = references::urls(&imported).unwrap();
    assert_eq!(references.len(), 1);
    let image = references.first().unwrap();
    assert!(image.starts_with("asset://"));
    assert_eq!(assets.read(&db, image).await.unwrap(), preview);
}

#[tokio::test]
async fn animated_svg_survives_cache_import_export_and_all_upload_qualities() {
    let (folder, db, assets) = setup();
    let mut assets = assets.with_image_cache(&folder.path().join("image-cache"));
    let (listener, url) = image_origin(&mut assets).await;
    let url = url.replace(".png", ".svg");
    let svg = br##"<svg xmlns="http://www.w3.org/2000/svg" width="900" height="228">
        <style>.flow { animation: slide 1.4s linear infinite } @keyframes slide { from {stroke-dashoffset:24} to {stroke-dashoffset:0} }</style>
        <path id="line" class="flow" d="M0 0L100 0" stroke="red" stroke-dasharray="6 6"/>
        <use href="#line" y="20"><animate attributeName="opacity" values="0;1" dur="1s" repeatCount="indefinite"/></use>
    </svg>"##;
    let (preview, _) = tokio::join!(
        assets.read(&db, &url),
        serve_image_response(&listener, "200 OK", "Cache-Control: max-age=3600\r\n", svg),
    );
    assert_eq!(preview.unwrap(), svg);
    drop(listener);
    let local = assets.localize(&db, &url).await.unwrap();
    let id = local.strip_prefix("asset://").unwrap();
    assert_eq!(assets.read(&db, &local).await.unwrap(), svg);
    let file = db.read(|conn| by_id(conn, id)).unwrap();
    let name = db.read(|conn| assets.export_name(conn, &file)).unwrap();
    assert!(name.ends_with(".svg"));
    let snapshot = db.read(|conn| sync::snapshot(conn, id)).unwrap().unwrap();
    assert_eq!(snapshot.relative().unwrap(), file.path);
    assert_eq!(assets.read_export_file(&db, &file, &name).await.unwrap(), svg);
    let thumbnail = assets.thumbnail(&db, id).await.unwrap();
    assert_eq!(image_header(&thumbnail).unwrap().0, ImageFormat::Png);
    assert_eq!(assets.read_canvas_original(&db, &local).await.unwrap(), svg);
    assert_eq!(image_header(&assets.read_canvas(&db, &local).await.unwrap()).unwrap().0, ImageFormat::Png);
    use upload_format::{Quality, UploadOptions};
    for quality in [Quality::Original, Quality::High, Quality::Standard, Quality::Economy] {
        let options = UploadOptions { quality, ..Default::default() };
        let (format, bytes) = options.encode(svg.to_vec()).unwrap();
        assert_eq!(format.to_mime_type(), "image/svg+xml");
        assert_eq!(name_for_format(&name, format), name);
        assert_eq!(bytes, svg);
    }
}

#[test]
fn active_or_external_svg_content_cannot_be_stored_or_uploaded_as_an_original() {
    let (_folder, db, assets) = setup();
    for element in [
        r#"<script>alert(1)</script>"#,
        r#"<rect onclick="alert(1)"/>"#,
        r#"<image href="https://example.test/file.png"/>"#,
        r#"<foreignObject><div xmlns="http://www.w3.org/1999/xhtml"/></foreignObject>"#,
        r#"<animate attributeName="href" to="https://example.test/"/>"#,
        r#"<style>@import "https://example.test/style.css";</style>"#,
        r#"<path style="fill:url(https://example.test/color.svg)"/>"#,
    ] {
        let svg = format!(r#"<svg xmlns="http://www.w3.org/2000/svg" width="10" height="4">{element}</svg>"#);
        assert_eq!(assets.import(&db, "image.svg", svg.as_bytes()).unwrap_err().code(), "IMAGE_FORMAT");
        assert!(upload_format::UploadOptions::default().encode(svg.into_bytes()).is_err());
    }
}

#[tokio::test]
async fn external_svg_limits_reject_dtd_and_oversized_images() {
    let dtd = br#"<!DOCTYPE svg [<!ENTITY external SYSTEM "file:///example.txt">]>
        <svg xmlns="http://www.w3.org/2000/svg" width="10" height="4"><text>&external;</text></svg>"#;
    let oversized = br#"<svg xmlns="http://www.w3.org/2000/svg" width="16001" height="1"/>"#;
    assert_eq!(
        remote_image::normalize(dtd.to_vec())
            .await
            .unwrap_err()
            .code(),
        "IMAGE_FORMAT"
    );
    assert_eq!(
        remote_image::normalize(oversized.to_vec())
            .await
            .unwrap_err()
            .code(),
        "IMAGE_SIZE"
    );
}

#[tokio::test]
async fn large_svg_keeps_original_dimensions_and_scales_the_whole_bitmap() {
    let svg = br##"<svg xmlns="http://www.w3.org/2000/svg" width="780" height="1660" viewBox="0 0 390 830">
        <rect x="370" y="810" width="20" height="20" fill="#f00"/>
    </svg>"##;
    let original = remote_image::normalize(svg.to_vec()).await.unwrap();
    assert_eq!(original, svg);
    assert_eq!(asset_header(&original).unwrap(), (AssetFormat::Svg, 780, 1660));
    let png = remote_image::bitmap(original).unwrap();
    let rendered = image::load_from_memory(&png).unwrap().to_rgba8();
    let (w, h) = rendered.dimensions();
    assert!(w * h <= 1024 * 1024);
    assert!((w as f64 - h as f64 * 780.0 / 1660.0).abs() < 1.0);
    assert_eq!(rendered.get_pixel(w - 5, h - 5).0, [255, 0, 0, 255]);
}

#[tokio::test]
async fn external_svg_is_rasterized_within_the_edge_limit() {
    for (height, expected) in [(1, 1), (3, 2)] {
        let svg = format!(
            r#"<svg xmlns="http://www.w3.org/2000/svg" width="4096" height="{height}" onload="alert(1)"/>"#
        );
        let png = remote_image::normalize(svg.into_bytes()).await.unwrap();
        assert_eq!(image_header(&png).unwrap(), (ImageFormat::Png, 2048, expected));
    }
}

#[tokio::test]
async fn public_image_cache_validates_stale_images_and_honors_no_store() {
    let (folder, db, assets) = setup();
    let mut assets = assets.with_image_cache(&folder.path().join("image-cache"));
    let (listener, url) = image_origin(&mut assets).await;
    let bytes = png();
    let (first, _) = tokio::join!(
        assets.read(&db, &url),
        serve_image_response(
            &listener,
            "200 OK",
            "Cache-Control: max-age=0\r\nETag: \"v1\"\r\n",
            &bytes
        ),
    );
    assert_eq!(first.unwrap(), bytes);
    let (revalidated, request) = tokio::join!(
        assets.read(&db, &url),
        serve_image_response(
            &listener,
            "304 Not Modified",
            "Cache-Control: max-age=3600\r\nETag: \"v1\"\r\n",
            &[]
        ),
    );
    assert!(
        request
            .to_ascii_lowercase()
            .contains("if-none-match: \"v1\"")
    );
    assert_eq!(revalidated.unwrap(), bytes);
    assert_eq!(assets.read(&db, &url).await.unwrap(), bytes);

    let (refreshed, request) = tokio::join!(
        assets.read_image(&db, &url, true),
        serve_image_response(&listener, "200 OK", "Cache-Control: no-store\r\n", &bytes),
    );
    assert!(
        request
            .to_ascii_lowercase()
            .contains("cache-control: no-cache")
    );
    assert!(!request.to_ascii_lowercase().contains("if-none-match:"));
    assert_eq!(refreshed.unwrap(), bytes);
    drop(listener);
    assert_eq!(
        assets.read(&db, &url).await.unwrap_err().code(),
        "IMAGE_NETWORK"
    );
}

#[tokio::test]
async fn public_image_cache_applies_new_directives_from_last_modified_validation() {
    let (folder, db, assets) = setup();
    let cache = folder.path().join("image-cache");
    let mut assets = assets.with_image_cache(&cache);
    let (listener, url) = image_origin(&mut assets).await;
    let bytes = png();
    let stamp = "Wed, 21 Oct 2015 07:28:00 GMT";
    let headers = format!("Date: {stamp}\r\nLast-Modified: {stamp}\r\n");
    let (loaded, _) = tokio::join!(
        assets.read(&db, &url),
        serve_image_response(&listener, "200 OK", &headers, &bytes),
    );
    assert_eq!(loaded.unwrap(), bytes);
    let (validated, request) = tokio::join!(
        assets.read(&db, &url),
        serve_image_response(
            &listener,
            "304 Not Modified",
            "Cache-Control: no-store\r\n",
            &[]
        ),
    );
    assert!(request.to_ascii_lowercase().contains(&format!(
        "if-modified-since: {}",
        stamp.to_ascii_lowercase()
    )));
    assert_eq!(validated.unwrap(), bytes);
    let count = || {
        Connection::open(cache.join("images.sqlite3"))
            .unwrap()
            .query_row("SELECT count(*) FROM images", [], |row| {
                row.get::<_, i64>(0)
            })
            .unwrap()
    };
    assert_eq!(count(), 0);

    let (loaded, _) = tokio::join!(
        assets.read(&db, &url),
        serve_image_response(
            &listener,
            "200 OK",
            "Cache-Control: max-age=3600\r\nAge: 18446744073709551615\r\n",
            &bytes
        ),
    );
    assert_eq!(loaded.unwrap(), bytes);
    assert_eq!(count(), 0);
}

#[tokio::test]
async fn public_image_cache_refetches_when_a_304_validator_does_not_match() {
    let (folder, db, assets) = setup();
    let mut assets = assets.with_image_cache(&folder.path().join("image-cache"));
    let (listener, url) = image_origin(&mut assets).await;
    let bytes = png();
    let (loaded, _) = tokio::join!(
        assets.read(&db, &url),
        serve_image_response(
            &listener,
            "200 OK",
            "Cache-Control: max-age=0\r\nETag: \"v1\"\r\n",
            &bytes
        ),
    );
    assert_eq!(loaded.unwrap(), bytes);
    let mut updated = Cursor::new(Vec::new());
    image::DynamicImage::new_rgb8(3, 2)
        .write_to(&mut updated, ImageFormat::Png)
        .unwrap();
    let updated = updated.into_inner();
    let origin = async {
        let request =
            serve_image_response(&listener, "304 Not Modified", "ETag: \"v2\"\r\n", &[]).await;
        assert!(
            request
                .to_ascii_lowercase()
                .contains("if-none-match: \"v1\"")
        );
        let request = serve_image_response(
            &listener,
            "200 OK",
            "Cache-Control: max-age=3600\r\nETag: \"v2\"\r\n",
            &updated,
        )
        .await;
        assert!(!request.to_ascii_lowercase().contains("if-none-match:"));
    };
    let (loaded, ()) = tokio::join!(assets.read(&db, &url), origin);
    assert_eq!(loaded.unwrap(), updated);
}

#[tokio::test]
async fn hosted_webp_fallback_uses_its_own_digest_and_extension() {
    let (folder, db, media) = setup();
    let cache = folder.path().join("asset-thumbnails");
    let media = media.with_thumbnail_cache(cache.clone());
    let original = png();
    let mut encoded = Cursor::new(Vec::new());
    image::DynamicImage::new_rgb8(3, 2)
        .write_to(&mut encoded, ImageFormat::WebP)
        .unwrap();
    let hosted = encoded.into_inner();
    let checksum = hex::encode(Sha256::digest(&hosted));
    let id = media.import(&db, "原图.png", &original).unwrap();
    let file = db.read(|conn| by_id(conn, &id)).unwrap();
    let original_name = db.read(|conn| media.export_name(conn, &file)).unwrap();
    assert!(original_name.ends_with(".png"));
    std::fs::remove_file(media.root.join(file.path.as_deref().unwrap())).unwrap();
    db.write(|tx| {
        tx.execute("INSERT INTO storage_profiles VALUES ('fallback','images','http://127.0.0.1','auto','images','','http://127.0.0.1',?1)", [crate::db::id()])?;
        Ok(())
    }).unwrap();
    for (bytes, export) in [
        (hosted.clone(), false),
        (original.clone(), false),
        (hosted.clone(), true),
    ] {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let url = format!("http://{}/image.webp", listener.local_addr().unwrap());
        db.write(|tx| {
            tx.execute("INSERT OR REPLACE INTO asset_locations (sha256,storage_profile_id,object_key,public_url,uploaded_at,content_sha256) VALUES (?1,'fallback','image.webp',?2,1,?3)", params![file.hash,url,checksum])?;
            Ok(())
        }).unwrap();
        let matches = bytes == hosted;
        let server = tokio::spawn(serve_image(listener, bytes));
        if export {
            let path = folder.path().join("hosted.md");
            media
                .export_markdown_file(&db, &format!("![图片](asset://{id})"), &path)
                .await
                .unwrap();
            server.abort();
            assert_eq!(
                std::fs::read_to_string(path).unwrap(),
                format!("![图片]({url})")
            );
            assert!(!folder.path().join(format!("assets/{}.webp", file.hash.as_deref().unwrap())).exists());
            continue;
        }
        let downloaded = media.read_file(&db, &file).await;
        server.await.unwrap();
        if matches {
            assert_eq!(downloaded.unwrap(), hosted);
        } else {
            assert_eq!(downloaded.unwrap_err().code(), "ASSET_CHANGED");
        }
    }
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let url = format!("http://{}/image.webp", listener.local_addr().unwrap());
    db.write(|tx| {
        tx.execute(
            "UPDATE asset_locations SET public_url=?1 WHERE storage_profile_id='fallback'",
            [url],
        )?;
        Ok(())
    })
    .unwrap();
    let server = tokio::spawn(async move {
        for _ in 0..2 {
            serve_image_response(&listener, "200 OK", "", &hosted).await;
        }
    });
    let stale_name = media
        .read_export_file(&db, &file, &original_name)
        .await
        .unwrap_err();
    assert_eq!(stale_name.code(), "EXPORT_FAILED");
    let fallback = media.thumbnail(&db, &id).await.unwrap();
    assert_eq!(
        image_header(&fallback).unwrap(),
        (ImageFormat::Png, 160, 107)
    );
    server.await.unwrap();
    assert!(!cache.exists());

    std::fs::write(media.root.join(file.path.unwrap()), &original).unwrap();
    let preview = media.thumbnail(&db, &id).await.unwrap();
    assert_eq!(
        image_header(&preview).unwrap(),
        (ImageFormat::Png, 107, 160)
    );
    assert_eq!(std::fs::read_dir(cache).unwrap().count(), 1);
}

#[tokio::test]
async fn image_canvas_rejects_hosted_compression_in_place_of_the_original(){
    let (_root,db,media)=setup();let original=png();let id=media.import_canvas(&db,"原图.png",&original).unwrap();
    let file=db.read(|conn|by_id(conn,&id)).unwrap();std::fs::remove_file(media.root.join(file.path.as_deref().unwrap())).unwrap();
    let mut bytes=Cursor::new(Vec::new());image::DynamicImage::new_rgb8(3,2).write_to(&mut bytes,ImageFormat::WebP).unwrap();let hosted=bytes.into_inner();let checksum=hex::encode(Sha256::digest(&hosted));
    let listener=TcpListener::bind(("127.0.0.1",0)).await.unwrap();let url=format!("http://{}/image.webp",listener.local_addr().unwrap());
    db.write(|tx|{tx.execute("INSERT INTO storage_profiles VALUES ('fallback','images','http://127.0.0.1','auto','images','','http://127.0.0.1',?1)",[crate::db::id()])?;tx.execute("INSERT INTO asset_locations(sha256,storage_profile_id,object_key,public_url,uploaded_at,content_sha256) VALUES (?1,'fallback','image.webp',?2,1,?3)",params![file.hash,url,checksum])?;Ok(())}).unwrap();
    let server=tokio::spawn(serve_image(listener,hosted));let result=media.read_canvas(&db,&format!("asset://{id}")).await;server.await.unwrap();assert_eq!(result.unwrap_err().code(),"ASSET_ORIGINAL_MISSING");
}

#[tokio::test]
async fn publication_keeps_public_image_links_without_asset_records() {
    let (_folder, db, mut assets) = setup();
    image_profile(&db);
    let (listener, url) = image_origin(&mut assets).await;
    let bytes = png();
    let server = tokio::spawn(serve_image(listener, bytes.clone()));
    assert_eq!(assets.read(&db, &url).await.unwrap(), bytes);
    server.await.unwrap();

    assert_eq!(assets.public_image(&db, &url).await.unwrap(), url);
    assert!(assets.library(&db, 0).unwrap().items.is_empty());
    assert_eq!(
        assets
            .public_image(&db, "asset://missing")
            .await
            .unwrap_err()
            .code(),
        "ASSET_MISSING"
    );
    assert_eq!(
        assets
            .public_image(&db, "http://127.0.0.1/secret.png")
            .await
            .unwrap_err()
            .code(),
        "INVALID_INPUT"
    );
}

#[tokio::test]
async fn configured_public_images_keep_their_url_and_are_not_stored_locally() {
    let (folder, db, assets) = setup();
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let base = format!("http://{}/public", listener.local_addr().unwrap());
    db.write(|tx| {
        tx.execute("INSERT INTO storage_profiles VALUES ('image-test','images',?1,'auto','images','media',?1,'unused')", [&base])?;
        tx.execute("INSERT INTO app_settings VALUES ('image_storage_profile','image-test')", [])?;
        Ok(())
    }).unwrap();
    let url = format!("{base}/media/sample.png");
    let wrong_prefix = format!("{base}/media-other/sample.png");
    assert_eq!(assets.localize(&db, &url).await.unwrap(), url);
    assert_eq!(
        assets
            .localize(&db, &wrong_prefix)
            .await
            .unwrap_err()
            .code(),
        "INVALID_INPUT"
    );
    assert_eq!(
        assets.read(&db, &wrong_prefix).await.unwrap_err().code(),
        "INVALID_INPUT"
    );
    let bytes = png();
    let server = tokio::spawn(serve_image(listener, bytes.clone()));
    assert_eq!(assets.read(&db, &url).await.unwrap(), bytes);
    server.await.unwrap();
    assert_eq!(assets.public_image(&db, &url).await.unwrap(), url);
    let markdown = format!("![图]({url} \"图床说明\")");
    let output = folder.path().join("article.md");
    assets
        .export_markdown_file(&db, &markdown, &output)
        .await
        .unwrap();
    assert_eq!(std::fs::read_to_string(output).unwrap(), markdown);
    assert!(!folder.path().join("assets").exists());
    let pinned = db.read(s3::Profile::active).unwrap().unwrap().target;
    let changed = s3::Target {
        bucket: "different-bucket".into(),
        ..pinned.clone()
    };
    assert_eq!(
        assets
            .public_image_for(&db, &url, Some(&changed))
            .await
            .unwrap_err()
            .code(),
        "S3_CHANGED"
    );
    assert_eq!(
        assets
            .store_image(&db, "外链.png", &png(), ImageOrigin::Hosting(&changed))
            .unwrap_err()
            .code(),
        "S3_CHANGED"
    );
    assert!(!folder.path().join("assets").exists());
    assets.configure(&db, None, None, None).unwrap();
    assert_eq!(
        assets
            .public_image_for(&db, &url, Some(&pinned))
            .await
            .unwrap_err()
            .code(),
        "S3_CHANGED"
    );
    let (saved, enabled) = Assets::settings_profile(&db).unwrap();
    assert!(!enabled);
    assert_eq!(saved.unwrap().target.public_base, base);
    assert!(!public_ip("::ffff:127.0.0.1".parse().unwrap()));
    assert!(!public_ip("169.254.169.254".parse().unwrap()));
    assert!(!public_ip("198.18.0.1".parse().unwrap()));
    assert!(!public_ip("2001:2::1".parse().unwrap()));
    assert!(!public_ip("2001:db8::1".parse().unwrap()));
    assert!(!public_ip("3fff:abc::1".parse().unwrap()));
    assert!(public_ip("8.8.8.8".parse().unwrap()));
}

#[test]
fn derived_source_keys_keep_their_persisted_sha256_representation() {
    assert_eq!(
        references::source_key("math", " \r\nx^2 + 中文\r\n "),
        "c604f8cc3195006a5df4268c344a761ec21eb9230aafe2a791c3cee32788ede2"
    );
    assert_eq!(
        references::source_key("mermaid", "graph TD\r\nA-->B"),
        "04e891a800e9a098348bc43b4374600f3ed210dd619eee9dded8c13a39f30c37"
    );
}

#[test]
fn same_formula_and_diagram_fixtures_protect_their_source_keys() {
    #[derive(serde::Deserialize)]
    struct Fragment {
        kind: String,
        source: String,
        line: usize,
    }
    #[derive(serde::Deserialize)]
    struct Fixture {
        markdown: String,
        fragments: Vec<Fragment>,
    }
    let fixtures: Vec<Fixture> =
        serde_json::from_str(include_str!("../../../fixtures/wechat-format.json")).unwrap();
    for fixture in fixtures {
        let sources = references::derived_sources(&fixture.markdown);
        assert_eq!(
            sources.len(),
            fixture.fragments.len(),
            "{}",
            fixture.markdown
        );
        for (source, fragment) in sources.iter().zip(&fixture.fragments) {
            assert_eq!(source.kind, fragment.kind);
            assert_eq!(source.source, fragment.source);
            assert_eq!(source.line, fragment.line);
        }
        let expected = fixture
            .fragments
            .iter()
            .map(|f| references::source_key(&f.kind, &f.source))
            .collect();
        assert_eq!(references::derived_keys(&fixture.markdown), expected);
    }
}

#[tokio::test]
async fn filling_a_placeholder_checks_live_references_and_leaves_the_body_intact() {
    let (_folder, db, assets) = setup();
    db.write(|tx| {
        tx.execute("INSERT INTO assets(id,kind,created_at,name) VALUES ('placeholder','original',0,'图片')",[])?;
        Ok(())
    }).unwrap();
    assert_eq!(
        assets
            .fill(&db, "placeholder", png())
            .await
            .unwrap_err()
            .code(),
        "ASSET_UNUSED"
    );
    let edited = "后来补写的段落[^图]\n\n[^图]: ![图](asset://placeholder)";
    db.write(|tx| {
        tx.execute("INSERT INTO entries(id,kind,title,content_md,status,created_at,updated_at) VALUES ('other','article','',?1,'draft',0,0)",[edited])?;
        references::sync_entry(tx,"other",edited)
    }).unwrap();
    assert_eq!(
        assets.fill(&db, "placeholder", png()).await.unwrap(),
        "placeholder"
    );
    assert_eq!(db.export_text("other").unwrap().1, edited);
    assert!(
        db.read(|conn| by_id(conn, "placeholder"))
            .unwrap()
            .path
            .is_some()
    );
}

#[tokio::test]
async fn imported_svg_keeps_the_original_and_renders_a_bitmap_on_demand() {
    let (_folder, db, assets) = setup();
    let markdown = "![公众号图片](asset://svg-placeholder)";
    db.write(|tx| {
        tx.execute("INSERT INTO assets(id,kind,created_at,name) VALUES ('svg-placeholder','original',0,'公众号图片')", [])?;
        tx.execute("INSERT INTO entries(id,kind,title,content_md,status,created_at,updated_at) VALUES ('svg-entry','article','',?1,'draft',0,0)", [markdown])?;
        references::sync_entry(tx, "svg-entry", markdown)
    }).unwrap();
    let svg = br##"  <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 540" width="1200" height="540"><rect width="1200" height="540" fill="#f00"/></svg>"##;
    assert_eq!(
        assets
            .fill(&db, "svg-placeholder", svg.to_vec())
            .await
            .unwrap(),
        "svg-placeholder"
    );
    let bytes = assets.read(&db, "asset://svg-placeholder").await.unwrap();
    assert_eq!(bytes, svg);
    assert_eq!(asset_header(&bytes).unwrap(), (AssetFormat::Svg, 1200, 540));
    let bytes = remote_image::bitmap(bytes).unwrap();
    assert_eq!(image_header(&bytes).unwrap(), (ImageFormat::Png, 1200, 540));
    assert_eq!(
        image::load_from_memory(&bytes)
            .unwrap()
            .to_rgba8()
            .get_pixel(20, 20)
            .0,
        [255, 0, 0, 255]
    );
    assert_eq!(db.export_text("svg-entry").unwrap().1, markdown);
}

pub(super) fn setup() -> (tempfile::TempDir, Workspace, Assets) {
    let dir = tempfile::tempdir().unwrap();
    let db = Workspace::open(&dir.path().join("content.db")).unwrap();
    let assets = Assets::new(dir.path().join("assets"), &db).unwrap();
    (dir, db, assets)
}

pub(super) fn png() -> Vec<u8> {
    let mut bytes = Cursor::new(Vec::new());
    image::DynamicImage::new_rgba8(2, 3)
        .write_to(&mut bytes, ImageFormat::Png)
        .unwrap();
    bytes.into_inner()
}

fn image_profile(db: &Workspace) {
    db.write(|tx| {
        tx.execute("INSERT INTO storage_profiles VALUES ('test-images','images','https://s3.example.test','auto','images','','https://cdn.example.test','test-images')", [])?;
        tx.execute("INSERT INTO app_settings VALUES ('image_storage_profile','test-images')", [])?;
        Ok(())
    }).unwrap();
}

fn enable_auto_upload(db: &Workspace) {
    db.write(|tx| {
        tx.execute(
            "INSERT INTO app_settings VALUES ('image_upload:test-images', '{\"autoUpload\":true}')",
            [],
        )?;
        Ok(())
    })
    .unwrap();
}

#[test]
fn upload_progress_counts_only_distinct_tracked_images_in_the_document() {
    let (_folder, db, assets) = setup();
    image_profile(&db);
    let first = assets.import(&db, "一.png", &png()).unwrap();
    let mut bytes = Cursor::new(Vec::new());
    image::DynamicImage::new_rgb8(5, 2)
        .write_to(&mut bytes, ImageFormat::Png)
        .unwrap();
    let second = assets.import(&db, "二.png", bytes.get_ref()).unwrap();
    let markdown = format!(
        "![原图](asset://{first})\n![重复的公开链接](https://cdn.example.test/one.png)\n\n<img src=\"asset://{second}\">\n\n![外链](https://example.test/other.png)"
    );
    assets.upload(&db, &first).unwrap();
    assert_eq!(
        upload_progress(&db, &markdown).unwrap(),
        Some(UploadProgress {
            completed: 0,
            total: 1
        })
    );
    db.write(|tx| {
        tx.execute("UPDATE jobs SET status='completed' WHERE asset_id=?1", [&first])?;
        tx.execute(
            "INSERT INTO asset_locations (sha256,storage_profile_id,object_key,public_url,uploaded_at)
             SELECT sha256,'test-images','one.png','https://cdn.example.test/one.png',1 FROM assets WHERE id=?1",
            [&first],
        )?;
        tx.execute(
            "INSERT INTO asset_urls SELECT public_url,sha256,storage_profile_id FROM asset_locations",
            [],
        )?;
        Ok(())
    }).unwrap();
    assert_eq!(upload_progress(&db, &markdown).unwrap(), None);
    assets.upload(&db, &second).unwrap();
    assert_eq!(
        upload_progress(&db, &markdown).unwrap(),
        Some(UploadProgress {
            completed: 1,
            total: 2
        })
    );
    assert_eq!(
        upload_progress(&db, &format!("![其他](asset://{first})")).unwrap(),
        None
    );
}

#[test]
fn new_images_upload_only_automatically_when_the_active_profile_enables_it() {
    let (_folder, db, assets) = setup();
    image_profile(&db);
    let local = assets.import(&db, "本地.png", &png()).unwrap();
    assert_eq!(assets.library(&db, 0).unwrap().items[0].upload_status, None);
    assets.upload(&db, &local).unwrap();
    assert_eq!(
        assets.library(&db, 0).unwrap().items[0]
            .upload_status
            .as_deref(),
        Some("queued")
    );

    enable_auto_upload(&db);
    let mut image = Cursor::new(Vec::new());
    image::DynamicImage::new_rgb8(5, 2)
        .write_to(&mut image, ImageFormat::Png)
        .unwrap();
    let library_id = assets
        .import_to_library(&db, "素材.png", image.get_ref())
        .unwrap();
    let library = assets.library(&db, 0).unwrap();
    assert_eq!(
        library
            .items
            .iter()
            .find(|item| item.id == library_id)
            .unwrap()
            .upload_status
            .as_deref(),
        Some("queued")
    );
    let mut formula = Cursor::new(Vec::new());
    image::DynamicImage::new_rgb8(5, 4)
        .write_to(&mut formula, ImageFormat::Png)
        .unwrap();
    let derived = assets
        .derive(&db, "math-inline", "x", formula.get_ref())
        .unwrap();
    db.read(|conn| {
        let queued: bool = conn.query_row(
            "SELECT EXISTS (SELECT 1 FROM jobs WHERE asset_id=?1)",
            [&derived],
            |r| r.get(0),
        )?;
        assert!(!queued);
        Ok(())
    })
    .unwrap();
}

#[tokio::test]
async fn restart_resumes_interrupted_uploads_and_preserves_the_registered_object_key() {
    let (directory, db, assets) = setup();
    image_profile(&db);
    let bytes = png();
    let asset = assets.import(&db, "粘贴.png", &bytes).unwrap();
    db.create_external(
        crate::content::Kind::Article,
        crate::content::EntryPatch {
            content_md: Some(format!("![图片](asset://{asset})")),
            ..Default::default()
        },
    )
    .unwrap();
    assets.upload(&db, &asset).unwrap();
    let upload = claim(&db).unwrap().unwrap();
    register_target(
        &db,
        &upload,
        &upload.key,
        upload.file.hash.as_deref().unwrap(),
    )
    .unwrap();
    let protected_at = db
        .read(|conn| {
            Ok(conn.query_row(
                "SELECT created_at FROM asset_public_protection WHERE sha256=?1",
                [&upload.file.hash],
                |row| row.get::<_, i64>(0),
            )?)
        })
        .unwrap();
    complete_upload(
        &db,
        &upload,
        Err(AppError::new(
            "UPLOAD_UNCERTAIN",
            "退出前上传未结束，可手动重试",
        )),
    )
    .unwrap();
    assets.cleanup(&db).await.unwrap();
    drop(assets);
    drop(db);

    let db = Workspace::open(&directory.path().join("content.db")).unwrap();
    let resumed = Assets::new(directory.path().join("assets"), &db).unwrap();
    let detail = resumed.detail(&db, &asset).unwrap().unwrap();
    assert_eq!(detail.upload_status.as_deref(), Some("retrying"));
    assert_eq!(detail.upload_error, None);
    tokio::time::timeout(Duration::from_millis(50), resumed.ready.notified())
        .await
        .unwrap();
    let retry = claim(&db).unwrap().unwrap();
    assert_eq!(retry.job, upload.job);
    assert_eq!(retry.key, upload.key);
    assert!(retry.registered);
    assert_eq!(resumed.read_file(&db, &retry.file).await.unwrap(), bytes);
    register_target(&db, &retry, &retry.key, retry.file.hash.as_deref().unwrap()).unwrap();
    assert_eq!(
        db.read(|conn| Ok(conn.query_row(
            "SELECT count(*),min(created_at) FROM asset_public_protection WHERE sha256=?1",
            [&retry.file.hash],
            |row| Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(1)?)),
        )?))
        .unwrap(),
        (1, protected_at)
    );
    complete_upload(&db, &retry, Ok(())).unwrap();
    assert!(claim(&db).unwrap().is_none());
    let detail = resumed.detail(&db, &asset).unwrap().unwrap();
    assert_eq!(detail.upload_status, None);
    assert!(detail.public_url.is_some());
    assert_eq!(
        db.read(|conn| Ok(conn.query_row(
            "SELECT status FROM jobs WHERE id=?1",
            [&retry.job],
            |row| row.get::<_, String>(0)
        )?))
        .unwrap(),
        "completed"
    );
}

#[test]
fn restart_requeues_only_pending_or_exit_interrupted_uploads_for_the_active_profile() {
    for (status, error, retry) in [
        ("queued", None, true),
        ("running", None, true),
        ("retrying", None, true),
        (
            "failed",
            Some("UPLOAD_CANCELLED: 退出时取消上传，可手动重试"),
            true,
        ),
        (
            "failed",
            Some("UPLOAD_UNCERTAIN: 退出前上传未结束，可手动重试"),
            true,
        ),
        ("failed", Some("上传已中断，可手动重试"), true),
        ("failed", Some("退出时已取消，可手动重试"), true),
        ("failed", Some("S3_NETWORK: 连接失败"), false),
        ("failed", Some("此图床已停用，可在当前图床上传"), false),
        ("completed", None, false),
    ] {
        let (directory, db, assets) = setup();
        image_profile(&db);
        let asset = assets.import(&db, "粘贴.png", &png()).unwrap();
        assets.upload(&db, &asset).unwrap();
        db.write(|tx| {
            tx.execute(
                "UPDATE jobs SET status=?1,error=?2 WHERE kind='upload'",
                params![status, error],
            )?;
            Ok(())
        })
        .unwrap();
        let resumed = Assets::new(directory.path().join("assets"), &db).unwrap();
        let detail = resumed.detail(&db, &asset).unwrap().unwrap();
        let expected = if retry {
            Some("retrying")
        } else if status == "completed" {
            None
        } else {
            Some(status)
        };
        assert_eq!(detail.upload_status.as_deref(), expected);
        assert_eq!(
            detail.upload_error.as_deref(),
            if retry { None } else { error }
        );
        assert_eq!(claim(&db).unwrap().is_some(), retry);
    }
    let (directory, db, assets) = setup();
    image_profile(&db);
    let asset = assets.import(&db, "旧图床.png", &png()).unwrap();
    assets.upload(&db, &asset).unwrap();
    db.write(|tx| {
        tx.execute(
            "UPDATE jobs SET status='failed',error='UPLOAD_CANCELLED: 退出时取消上传，可手动重试'",
            [],
        )?;
        tx.execute(
            "DELETE FROM app_settings WHERE key='image_storage_profile'",
            [],
        )?;
        Ok(())
    })
    .unwrap();
    Assets::new(directory.path().join("assets"), &db).unwrap();
    assert!(claim(&db).unwrap().is_none());
}

#[tokio::test]
async fn known_image_from_previous_profile_joins_the_active_upload_queue() {
    let (_folder, db, assets) = setup();
    image_profile(&db);
    let asset = assets.import(&db, "图片.png", &png()).unwrap();
    let url = "https://old.example.test/sample.png";
    db.write(|tx| {
        tx.execute("INSERT INTO storage_profiles VALUES ('old','images','https://old-s3.example.test','auto','old','','https://old.example.test','old')", [])?;
        tx.execute("INSERT INTO asset_locations (sha256,storage_profile_id,object_key,public_url,uploaded_at) SELECT sha256,'old','key',?1,1 FROM assets WHERE id=?2", params![url,asset])?;
        tx.execute("INSERT INTO asset_urls SELECT ?1,sha256,'old' FROM assets WHERE id=?2", params![url,asset])?;
        Ok(())
    }).unwrap();
    assert_eq!(
        assets.localize(&db, url).await.unwrap(),
        format!("asset://{asset}")
    );
    assert_eq!(assets.library(&db, 0).unwrap().items[0].upload_status, None);
    enable_auto_upload(&db);
    assert_eq!(
        assets.localize(&db, url).await.unwrap(),
        format!("asset://{asset}")
    );
    assert_eq!(
        assets.library(&db, 0).unwrap().items[0]
            .upload_status
            .as_deref(),
        Some("queued")
    );
}

#[tokio::test]
async fn exiting_cancels_documents_with_inflight_image_downloads() {
    let (folder, db, mut assets) = setup();
    image_profile(&db);
    enable_auto_upload(&db);
    let (server, url) = image_origin(&mut assets).await;
    let markdown = format!("![外链]({url})");
    let mut import = std::pin::pin!(assets.import_markdown_images(&db, &markdown, folder.path()));
    let socket = tokio::select! {
        connection = server.accept() => connection.unwrap().0,
        result = &mut import => panic!("import completed before making the request: {result:?}"),
    };
    db.begin_exit();
    let error = tokio::time::timeout(Duration::from_secs(1), &mut import)
        .await
        .unwrap()
        .unwrap_err();
    assert_eq!(error.code(), "EXIT_PENDING");
    drop(socket);
    db.cancel_exit();
}

#[tokio::test]
async fn imported_markdown_queues_remote_and_local_images_and_preserves_unavailable_links() {
    let (folder, db, mut assets) = setup();
    let source = folder.path().join("article");
    std::fs::create_dir(&source).unwrap();
    std::fs::write(source.join("照片 1.png"), png()).unwrap();
    std::fs::write(folder.path().join("outside.png"), png()).unwrap();
    let (server, url) = image_origin(&mut assets).await;
    let body = format!(
        "![文档内](<照片 1.png> \"图片标题\")\n\n![外链]({url})\n\n![外部](../outside.png)\n\n`![字面]({url})`"
    );
    let (local, unavailable) = assets
        .import_markdown_images(&db, &body, &source)
        .await
        .unwrap();
    assert_eq!(unavailable, 1);
    let library = assets.library(&db, 0).unwrap();
    assert_eq!(library.items.len(), 1);
    let id = &library.items[0].id;
    assert!(local.contains(&format!(r#"![文档内](asset://{id} "图片标题")"#)));
    assert!(local.contains(&format!("![外链]({url})")));
    assert!(local.contains("![外部](../outside.png)"));
    assert!(library.items[0].upload_status.is_none());

    image_profile(&db);
    enable_auto_upload(&db);
    let mut remote = Cursor::new(Vec::new());
    image::DynamicImage::new_rgb8(5, 4)
        .write_to(&mut remote, ImageFormat::Png)
        .unwrap();
    let (imported, _) = tokio::join!(
        assets.import_markdown_images(&db, &body, &source),
        serve_image_response(&server, "200 OK", "", remote.get_ref()),
    );
    let (imported, unavailable) = imported.unwrap();
    assert_eq!(unavailable, 1);
    assert!(imported.contains("![文档内](asset://"));
    assert!(imported.contains(" \"图片标题\")"));
    assert!(imported.contains("![外链](asset://"));
    assert!(imported.contains("![外部](../outside.png)"));
    assert!(imported.contains(&format!("`![字面]({url})`")));
    let library = assets.library(&db, 0).unwrap();
    assert_eq!(library.items.len(), 2);
    assert!(
        library
            .items
            .iter()
            .all(|row| row.upload_status.as_deref() == Some("queued"))
    );
}

#[tokio::test]
async fn dropped_markdown_keeps_unavailable_local_images_and_does_not_require_remote_services() {
    let (_folder, db, assets) = setup();
    let markdown = "![本地](images/a.png)\n![重复](images/a.png)\n![外链](https://example.com/a.png)\n![已有](asset://existing)";
    let (body, unavailable) = assets.import_dropped_markdown_images(&db, markdown).await.unwrap();
    assert_eq!(body, markdown);
    assert_eq!(unavailable, 1);
    assert!(assets.library(&db, 0).unwrap().items.is_empty());
}

#[tokio::test]
async fn automatic_link_import_returns_local_images_without_waiting_for_upload() {
    let (_folder, db, mut assets) = setup();
    image_profile(&db);
    enable_auto_upload(&db);
    let (origin, url) = image_origin(&mut assets).await;
    let body = format!("![图片]({url})\n\n<img src=\"{url}\">");
    let bytes = png();
    let (imported, _) = tokio::join!(
        tokio::time::timeout(
            Duration::from_secs(1),
            assets.import_link_images(&db, body, false)
        ),
        serve_image_response(&origin, "200 OK", "", &bytes),
    );
    let (markdown, unavailable) = imported.unwrap().unwrap();
    assert_eq!(unavailable, 0);
    let library = assets.library(&db, 0).unwrap();
    assert_eq!(library.items.len(), 1);
    assert_eq!(library.items[0].upload_status.as_deref(), Some("queued"));
    assert!(library.items[0].public_url.is_none());
    let local = format!("asset://{}", library.items[0].id);
    assert!(markdown.contains(&format!("![图片]({local})")));
    assert!(markdown.contains(&format!("<img src=\"{local}\">")));
    assert_eq!(assets.read(&db, &local).await.unwrap(), bytes);
}

#[tokio::test]
async fn link_import_downloads_images_only_when_enabled_and_preserves_unavailable_urls() {
    let (_folder, db, mut assets) = setup();
    image_profile(&db);
    let (server, url) = image_origin(&mut assets).await;
    let hosted = "https://cdn.example.test/hosted.png";
    let unavailable = "http://127.0.0.1/unavailable.png";
    let body = format!(
        "![原图]({url})\n\n<img src=\"{url}\">\n\n![图床]({hosted})\n\n![不可用]({unavailable})\n\n![相对路径](local.png)\n\n`![示例]({url})`"
    );
    let (untouched, failures) = assets
        .import_link_images(&db, body.clone(), false)
        .await
        .unwrap();
    assert_eq!(untouched, body);
    assert_eq!(failures, 0);
    assert!(assets.library(&db, 0).unwrap().items.is_empty());

    let bytes = png();
    let (rewritten, _) = tokio::join!(
        assets.import_link_images(&db, body, true),
        serve_image_response(&server, "200 OK", "", &bytes)
    );
    let (rewritten, failures) = rewritten.unwrap();
    assert_eq!(failures, 1);
    let library = assets.library(&db, 0).unwrap();
    assert_eq!(library.items.len(), 1);
    let local = format!("asset://{}", library.items[0].id);
    assert_eq!(assets.read(&db, &local).await.unwrap(), bytes);
    assert!(rewritten.contains(&format!("![原图]({local})")));
    assert!(rewritten.contains(&format!("<img src=\"{local}\">")));
    assert!(rewritten.contains(&format!("![图床]({hosted})")));
    assert!(rewritten.contains(&format!("![不可用]({unavailable})")));
    assert!(rewritten.contains("![相对路径](local.png)"));
    assert!(rewritten.contains(&format!("`![示例]({url})`")));
}

#[test]
fn asset_library_pages_are_disjoint_and_out_of_range_clamps_to_last_page() {
    let (_folder, db, assets) = setup();
    db.write(|tx| {
        let mut insert = tx
            .prepare("INSERT INTO assets (id,kind,created_at,name) VALUES (?1,'original',?2,?1)")?;
        for index in 0..51 {
            insert.execute(params![format!("asset-{index}"), index])?;
        }
        Ok(())
    })
    .unwrap();
    let first = assets.library(&db, 0).unwrap();
    let last = assets.library(&db, 99).unwrap();
    assert_eq!(first.page, 0);
    assert!(first.has_next);
    assert_eq!(first.items.len(), 48);
    assert_eq!(first.items[0].id, "asset-50");
    assert_eq!(last.page, 1);
    assert!(!last.has_next);
    assert_eq!(
        last.items
            .iter()
            .map(|item| item.id.as_str())
            .collect::<Vec<_>>(),
        ["asset-2", "asset-1", "asset-0"]
    );
}

#[test]
fn asset_library_search_finds_related_articles_and_keeps_queries_read_only_and_bounded() {
    use rusqlite::{StatementStatus, named_params};
    let (_folder, db, assets) = setup();
    db.write(|tx| {
        let mut insert = tx.prepare("INSERT INTO assets(id,kind,created_at,name) VALUES(?1,'original',?2,?3)")?;
        for index in 0..3_000 {
            insert.execute(params![format!("asset-{index}"), index, if index == 2_999 { "Cover.PNG" } else { "公众号图片" }])?;
        }
        for index in 0..300 {
            tx.execute("INSERT INTO entries(id,kind,title,content_md,status,created_at,updated_at)
                VALUES(?1,'article',?2,?3,'draft',0,0)", params![format!("article-{index}"),
                if index == 0 { "拍摄计划".to_owned() } else { format!("写作笔记 {index}") },
                format!("{}\n![素材](asset://asset-{index})", "真实正文段落。".repeat(150))])?;
            tx.execute("INSERT INTO entry_assets VALUES(?1,?2)", params![format!("article-{index}"),format!("asset-{index}")])?;
        }
        for index in 1..51 {
            tx.execute("INSERT INTO entry_assets VALUES('article-0',?1)", [format!("asset-{index}")])?;
        }
        tx.execute_batch("INSERT INTO collections(id,title,created_at,updated_at) VALUES('topic','图片专题',0,0);
            INSERT INTO collection_nodes(id,collection_id,kind,asset_id,created_at,updated_at)
            VALUES('screenshot','topic','image','asset-2998',0,0);")?;
        Ok(())
    }).unwrap();
    let before = db.read(|conn| Ok(conn.query_row("SELECT total_changes()", [], |row| row.get::<_, i64>(0))?)).unwrap();
    let first = assets.library_search(&db, 0, " 拍摄计划 ").unwrap();
    assert_eq!(first.items.len(), 48);
    assert!(first.has_next);
    let last = assets.library_search(&db, 99, "拍摄计划").unwrap();
    assert_eq!(last.page, 1);
    assert_eq!(last.items.len(), 3);
    assert!(assets.library_search(&db, 0, "不存在的名称").unwrap().items.is_empty());
    assert_eq!(assets.library_search(&db, 0, "cover.png").unwrap().items[0].id, "asset-2999");
    assert_eq!(assets.library_search(&db, 0, "公众号图片").unwrap().items[0].id, "asset-2997");
    let detail = assets.detail(&db, "asset-0").unwrap().unwrap();
    assert_eq!(detail.references, ["拍摄计划"]);
    let mut durations = Vec::new();
    for _ in 0..20 {
        let start = std::time::Instant::now();
        assets.library_search(&db, 0, "拍摄计划").unwrap();
        durations.push(start.elapsed().as_micros());
    }
    durations.sort_unstable();
    db.read(|conn| {
        let sql = format!("{ASSET_ROW_QUERY} {ASSET_LIBRARY_FILTER} AND {ASSET_LIBRARY_SEARCH} ORDER BY a.created_at DESC,a.id DESC LIMIT :limit OFFSET :offset");
        let parameters = named_params! { ":profile": Option::<String>::None, ":ids": "[]", ":hashes": "[]", ":search": "拍摄计划", ":limit": 48, ":offset": 0 };
        let plan = conn.prepare(&format!("EXPLAIN QUERY PLAN {sql}"))?
            .query_map(parameters, |row| row.get::<_, String>(3))?.collect::<rusqlite::Result<Vec<_>>>()?;
        let mut query = conn.prepare(&sql)?;
        let rows = query.query_map(parameters, AssetRow::from_row)?.collect::<rusqlite::Result<Vec<_>>>()?;
        assert_eq!(rows.len(), 48);
        let scans = query.get_status(StatementStatus::FullscanStep);
        let steps = query.get_status(StatementStatus::VmStep);
        assert!(scans < 15_000, "query scanned {scans} rows for 3,000 assets and 300 articles");
        assert!(steps < 200_000, "query used {steps} VM steps");
        let (body_chars, body_bytes) = conn.query_row("SELECT SUM(length(content_md)),SUM(length(CAST(content_md AS BLOB))) FROM entries", [], |row| {
            Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(1)?))
        })?;
        assert_eq!(conn.query_row("SELECT total_changes()", [], |row| row.get::<_, i64>(0))?, before);
        eprintln!("asset search: assets=3000 articles=300 body_chars={body_chars} body_bytes={body_bytes} runs=20 p50_us={} p95_us={} select_rows={} select_runs={} fullscan_steps={} vm_steps={} stmt_bytes={} writes=0 plan={plan:?}",
            durations[10],durations[18],rows.len(),query.get_status(StatementStatus::Run),scans,steps,query.get_status(StatementStatus::MemUsed));
        Ok(())
    }).unwrap();
}

#[test]
fn asset_detail_refreshes_off_page_uploads_for_the_active_profile() {
    let (_folder, db, assets) = setup();
    image_profile(&db);
    let asset = assets
        .import_to_library(&db, "上传图片.png", &png())
        .unwrap();
    assets.upload(&db, &asset).unwrap();
    db.write(|tx| {
        let mut insert = tx
            .prepare("INSERT INTO assets (id,kind,created_at,name) VALUES (?1,'original',?2,?1)")?;
        for index in 0..48 {
            insert.execute(params![format!("other-{index}"), index])?;
        }
        Ok(())
    })
    .unwrap();
    assert!(
        assets
            .library(&db, 1)
            .unwrap()
            .items
            .iter()
            .all(|row| row.id != asset)
    );
    for status in ["queued", "running", "failed", "retrying"] {
        let error = (status == "failed").then_some("上传连接失败");
        db.write(|tx| {
            tx.execute(
                "UPDATE jobs SET status=?1,error=?2 WHERE kind='upload' AND asset_id=?3",
                params![status, error, asset],
            )?;
            Ok(())
        })
        .unwrap();
        let detail = assets.detail(&db, &asset).unwrap().unwrap();
        assert_eq!(detail.id, asset);
        assert_eq!(detail.upload_status.as_deref(), Some(status));
        assert_eq!(detail.upload_error.as_deref(), error);
        assert!(detail.public_url.is_none());
        let listed = assets.library(&db, 0).unwrap();
        let listed = listed.items.iter().find(|row| row.id == asset).unwrap();
        assert_eq!(
            serde_json::to_value(&detail).unwrap(),
            serde_json::to_value(listed).unwrap()
        );
    }
    db.write(|tx| {
        tx.execute("UPDATE jobs SET status='completed',error=NULL WHERE asset_id=?1", [&asset])?;
        tx.execute(
            "INSERT INTO asset_locations (sha256,storage_profile_id,object_key,public_url,uploaded_at)
             SELECT sha256,'test-images','done.png','https://cdn.example.test/done.png',1 FROM assets WHERE id=?1",
            [&asset],
        )?;
        tx.execute(
            "INSERT INTO jobs (id,kind,status,sha256,error,created_at,updated_at)
             SELECT 'cleanup','cleanup','failed',sha256,'远程清理失败',1,1 FROM assets WHERE id=?1",
            [&asset],
        )?;
        Ok(())
    })
    .unwrap();
    let detail = assets.detail(&db, &asset).unwrap().unwrap();
    assert!(detail.upload_status.is_none());
    assert!(detail.upload_error.is_none());
    assert_eq!(
        detail.public_url.as_deref(),
        Some("https://cdn.example.test/done.png")
    );
    assert_eq!(detail.cleanup_error.as_deref(), Some("远程清理失败"));
    db.write(|tx| {
        tx.execute("INSERT INTO storage_profiles VALUES ('other-images','images','https://other-s3.example.test','auto','images','','https://other-cdn.example.test','other-images')", [])?;
        tx.execute("UPDATE app_settings SET value='other-images' WHERE key='image_storage_profile'", [])?;
        Ok(())
    })
    .unwrap();
    assets.upload(&db, &asset).unwrap();
    let other = assets.detail(&db, &asset).unwrap().unwrap();
    assert!(other.public_url.is_none());
    assert_eq!(other.upload_status.as_deref(), Some("queued"));
    db.write(|tx| {
        tx.execute(
            "DELETE FROM app_settings WHERE key='image_storage_profile'",
            [],
        )?;
        Ok(())
    })
    .unwrap();
    let local = assets.detail(&db, &asset).unwrap().unwrap();
    assert!(local.public_url.is_none());
    assert!(local.upload_status.is_none());
    assert_eq!(local.cleanup_error, detail.cleanup_error);
    assert!(assets.detail(&db, "missing").unwrap().is_none());
    db.write(|tx| {
        tx.execute("DELETE FROM assets WHERE id=?1", [&asset])?;
        Ok(())
    })
    .unwrap();
    assert!(assets.detail(&db, &asset).unwrap().is_none());
}

#[tokio::test]
async fn library_thumbnail_is_small_and_keeps_original_bytes() {
    let (directory, db, assets) = setup();
    let cache = directory.path().join("asset-thumbnails");
    let assets = assets.with_thumbnail_cache(cache.clone());
    let mut bytes = Cursor::new(Vec::new());
    image::DynamicImage::ImageRgba8(image::RgbaImage::from_pixel(
        400,
        200,
        image::Rgba([92, 18, 6, 128]),
    ))
    .write_to(&mut bytes, ImageFormat::Png)
    .unwrap();
    let original = bytes.into_inner();
    let id = assets
        .import_to_library(&db, "素材.png", &original)
        .unwrap();
    let (first, second) = tokio::join!(assets.thumbnail(&db, &id), assets.thumbnail(&db, &id));
    let preview = first.unwrap();
    assert_eq!(second.unwrap(), preview);
    assert_eq!(image_header(&preview).unwrap(), (ImageFormat::Png, 160, 80));
    let decoded = image::load_from_memory(&preview).unwrap().to_rgba8();
    assert_eq!(decoded.get_pixel(20, 20).0, [92, 18, 6, 128]);
    assert_eq!(
        assets.read(&db, &format!("asset://{id}")).await.unwrap(),
        original
    );
    let hash = hex::encode(Sha256::digest(&original));
    assert_eq!(
        std::fs::read(cache.join(format!("v1-160-{hash}.png"))).unwrap(),
        preview
    );
    assert_eq!(std::fs::read_dir(&cache).unwrap().count(), 1);
    assert_eq!(assets.library(&db, 0).unwrap().items.len(), 1);

    let file = db.read(|conn| by_id(conn, &id)).unwrap();
    std::fs::remove_file(assets.root.join(file.path.unwrap())).unwrap();
    let reopened = Assets::new(directory.path().join("assets"), &db)
        .unwrap()
        .with_thumbnail_cache(cache);
    assert_eq!(reopened.thumbnail(&db, &id).await.unwrap(), preview);
}

#[tokio::test]
async fn library_thumbnail_keeps_exif_display_orientation() {
    use image::{ImageEncoder, codecs::jpeg::JpegEncoder};

    let (_directory, db, assets) = setup();
    let mut original = Vec::new();
    let mut encoder = JpegEncoder::new(&mut original);
    // Little-endian TIFF header and an Orientation=6 entry (90° clockwise).
    encoder
        .set_exif_metadata(vec![
            b'I', b'I', 42, 0, 8, 0, 0, 0, 1, 0, 0x12, 1, 3, 0, 1, 0, 0, 0, 6, 0, 0, 0, 0, 0, 0, 0,
        ])
        .unwrap();
    encoder
        .write_image(
            &vec![100; 400 * 200 * 3],
            400,
            200,
            image::ExtendedColorType::Rgb8,
        )
        .unwrap();
    let id = assets
        .import_to_library(&db, "拍摄照片.jpg", &original)
        .unwrap();
    let preview = assets.thumbnail(&db, &id).await.unwrap();
    assert_eq!(image_header(&preview).unwrap(), (ImageFormat::Png, 80, 160));
}

#[tokio::test]
async fn exit_keeps_library_imports_and_cleans_unreferenced_attachments() {
    let (directory, db, assets) = setup();
    let bytes = png();
    let retained = assets.import(&db, "原附件.png", &bytes).unwrap();

    let mut other = Cursor::new(Vec::new());
    image::DynamicImage::new_rgba8(3, 3)
        .write_to(&mut other, ImageFormat::Png)
        .unwrap();
    let removable = assets
        .import(&db, "未引用的附件.png", &other.into_inner())
        .unwrap();
    let path = db
        .read(|conn| by_id(conn, &removable))
        .unwrap()
        .path
        .unwrap();
    assert!(directory.path().join("assets").join(&path).exists());
    let hash = db
        .read(|conn| by_id(conn, &retained))
        .unwrap()
        .hash
        .unwrap();
    db.write(|tx| {
        tx.execute("INSERT INTO storage_profiles VALUES ('s','images','https://s3.example.test','test','bucket','','https://images.example.test','s')", [])?;
        tx.execute("INSERT INTO asset_locations (sha256,storage_profile_id,object_key,public_url,uploaded_at,deleted_at) VALUES (?1,'s','key','https://images.example.test/key',1,NULL)", [&hash])?;
        tx.execute("INSERT INTO jobs(id,kind,status,sha256,error,created_at,updated_at) VALUES ('cleanup','cleanup','failed',?1,'远程删除失败',1,1)", [&hash])?;
        Ok(())
    }).unwrap();
    assert!(
        assets
            .library(&db, 0)
            .unwrap()
            .items
            .iter()
            .any(|item| item.cleanup_error.is_some())
    );
    assert_eq!(
        assets.import_to_library(&db, "素材.png", &bytes).unwrap(),
        retained
    );
    assert_eq!(
        assets.import(&db, "粘贴的复用.png", &bytes).unwrap(),
        retained
    );
    assert!(
        assets
            .library(&db, 0)
            .unwrap()
            .items
            .iter()
            .all(|item| item.cleanup_error.is_none())
    );

    assets.cleanup(&db).await.unwrap();
    assert_eq!(
        assets
            .read(&db, &format!("asset://{retained}"))
            .await
            .unwrap(),
        bytes
    );
    assert!(directory.path().join("assets").join(&path).exists());
    db.write(|tx| {tx.execute("UPDATE asset_cleanup_candidates SET first_unreferenced_at=?1",[crate::db::now()-7*24*60*60*1000-1])?;Ok(())}).unwrap();
    db.begin_exit();db.start_cleaning();
    assets.cleanup_for_update(&db).await.unwrap();
    assert!(!directory.path().join("assets").join(path).exists());
    let library = assets.library(&db, 0).unwrap();
    assert_eq!(library.items.len(), 1);
    assert_eq!(library.items[0].id, retained);
    db.read(|conn| {
        assert_eq!(
            conn.query_row(
                "SELECT COUNT(*) FROM asset_locations WHERE sha256=?1 AND deleted_at IS NULL",
                [&hash],
                |row| row.get::<_, i64>(0)
            )?,
            1
        );
        assert_eq!(
            conn.query_row("SELECT COUNT(*) FROM jobs WHERE id='cleanup'", [], |row| {
                row.get::<_, i64>(0)
            })?,
            0
        );
        Ok(())
    })
    .unwrap();
}

#[test]
fn shared_markdown_samples_count_only_actual_images() {
    #[derive(serde::Deserialize)]
    struct Fixture {
        markdown: String,
        images: std::collections::BTreeSet<String>,
    }
    let fixtures: Vec<Fixture> =
        serde_json::from_str(include_str!("../../../fixtures/asset-references.json")).unwrap();
    for sample in fixtures {
        assert_eq!(
            references::urls(&sample.markdown).unwrap(),
            sample.images,
            "{}",
            sample.markdown
        );
    }
}

#[tokio::test]
async fn markdown_export_preserves_remote_links_including_cached_images() {
    let (folder, db, assets) = setup();
    image_profile(&db);
    let cached = assets.import(&db, "缓存.png", &png()).unwrap();
    db.write(|tx| {
        tx.execute(
            "INSERT INTO asset_locations(sha256,storage_profile_id,object_key,public_url,uploaded_at) SELECT sha256,'test-images','cached.png',?1,1 FROM assets WHERE id=?2",
            params!["https://images.example.test/cached.png?size=large", cached],
        )?;
        tx.execute("INSERT INTO asset_urls SELECT public_url,sha256,storage_profile_id FROM asset_locations", [])?;
        Ok(())
    }).unwrap();
    let markdown = "![缓存](https://images.example.test/cached.png?size=large#detail \"说明\")\n\n![外链][remote]\n\n[remote]: https://other.example.test/image.png \"远程图片\"\n\n<img src=\"https://other.example.test/inline.png\">";
    let directory = folder.path().join("export");
    std::fs::create_dir(&directory).unwrap();
    let path = directory.join("article.md");
    assets.export_markdown_file(&db, markdown, &path).await.unwrap();
    assert_eq!(std::fs::read_to_string(path).unwrap(), markdown);
    assert_eq!(std::fs::read_dir(directory).unwrap().count(), 1);
}

#[tokio::test]
async fn markdown_export_uses_hosted_urls_and_copies_only_local_images() {
    let (folder, db, assets) = setup();
    image_profile(&db);
    let hosted = assets.import(&db, "图床.png", &png()).unwrap();
    let mut bytes = Cursor::new(Vec::new());
    image::DynamicImage::new_rgb8(3, 2).write_to(&mut bytes, ImageFormat::Png).unwrap();
    let local_bytes = bytes.into_inner();
    let local = assets.import(&db, "本地.png", &local_bytes).unwrap();
    let public = "https://cdn.example.test/hosted.png";
    let (hosted_file, local_name) = db.write(|conn| {
        let hosted_file = by_id(conn, &hosted)?;
        conn.execute(
            "INSERT INTO asset_locations(sha256,storage_profile_id,object_key,public_url,uploaded_at) VALUES (?1,'test-images','hosted.png',?2,1)",
            params![hosted_file.hash, public],
        )?;
        Ok((hosted_file, assets.export_name(conn, &by_id(conn, &local)?)?))
    }).unwrap();
    std::fs::remove_file(assets.root.join(hosted_file.path.unwrap())).unwrap();
    let markdown = format!("![图床][hosted]\n\n[hosted]: asset://{hosted} \"图床说明\"\n\n<img src='asset://{hosted}'>\n\n![本地](asset://{local})");
    let directory = folder.path().join("export");
    std::fs::create_dir(&directory).unwrap();
    let path = directory.join("article.md");
    assets.export_markdown_file(&db, &markdown, &path).await.unwrap();
    let exported = std::fs::read_to_string(path).unwrap();
    assert!(exported.contains(&format!("![图床]({public} \"图床说明\")")));
    assert!(exported.contains(&format!("[hosted]: {public} \"图床说明\"")));
    assert!(exported.contains(&format!("<img src='{public}'>")));
    assert!(exported.contains(&format!("![本地](assets/{local_name})")));
    assert_eq!(std::fs::read(directory.join("assets").join(local_name)).unwrap(), local_bytes);
    assert_eq!(std::fs::read_dir(directory.join("assets")).unwrap().count(), 1);
}

#[tokio::test]
async fn markdown_export_escapes_hosted_urls_for_markdown_and_html() {
    let (folder, db, assets) = setup();
    image_profile(&db);
    let hosted = assets.import(&db, "图床.png", &png()).unwrap();
    let public = db.read(|conn| {
        Ok(Profile::active(conn)?.unwrap().target.public_url("owner's)/image&copy;.png"))
    }).unwrap();
    db.write(|tx| {
        tx.execute(
            "INSERT INTO asset_locations(sha256,storage_profile_id,object_key,public_url,uploaded_at) SELECT sha256,'test-images',?1,?2,1 FROM assets WHERE id=?3",
            params!["owner's)/image&copy;.png", public, hosted],
        )?;
        Ok(())
    }).unwrap();
    let markdown = format!("![图床](asset://{hosted})\n\n![引用][hosted]\n\n[hosted]: asset://{hosted}\n\n<img src='asset://{hosted}'>\n\n<img src=\"asset://{hosted}\">");
    let path = folder.path().join("article.md");
    assets.export_markdown_file(&db, &markdown, &path).await.unwrap();
    let exported = std::fs::read_to_string(path).unwrap();
    let images = references::images(&exported);
    assert_eq!(images.len(), 4);
    assert!(images.iter().all(|image| match image {
        references::Image::Markdown { url, .. } => url == &public,
        references::Image::Html(parts) => {
            let images = references::html_images(&exported, parts).unwrap();
            images.len() == 1 && images[0].url == public
        }
    }));
    assert!(exported.contains("[hosted]: https://cdn.example.test/owner's\\)/image&amp;copy;.png"));
}

#[tokio::test]
async fn repeated_import_keeps_one_file_and_exports_one_copy() {
    let (dir, db, assets) = setup();
    let bytes = png();
    assert_eq!(
        assets
            .import(&db, "invalid.png", b"not PNG")
            .unwrap_err()
            .code(),
        "IMAGE_FORMAT"
    );
    let asset = assets.import(&db, "图片.png", &bytes).unwrap();
    assert_eq!(assets.import(&db, "同一张.png", &bytes).unwrap(), asset);
    assert_eq!(
        assets.read(&db, &format!("asset://{asset}")).await.unwrap(),
        bytes
    );
    let body = format!(
        "![一](asset://{asset})\n\n![二][image]\n\n[image]: asset://{asset}\n\n> <div>\n> <img\n> src=' asset://{asset} ' \n> srcset='ignored.png'>\n> </div>"
    );
    db.write(|tx| {
        tx.execute(
            "INSERT INTO entries (id,kind,title,content_md,status,created_at,updated_at)
             VALUES ('draft','article','测试',?1,'draft',0,0)",
            [&body],
        )?;
        references::sync_entry(tx, "draft", &body)?;
        assert_eq!(
            tx.query_row("SELECT COUNT(*) FROM entry_assets", [], |r| r
                .get::<_, u32>(0))?,
            1
        );
        Ok(())
    })
    .unwrap();
    let path = dir.path().join("导出.zip");
    assets.export(&db, "draft", &path).await.unwrap();
    let mut archive = zip::ZipArchive::new(std::fs::File::open(path).unwrap()).unwrap();
    assert_eq!(archive.len(), 3);
    use std::io::Read;
    let mut markdown = String::new();
    archive
        .by_name("article.md")
        .unwrap()
        .read_to_string(&mut markdown)
        .unwrap();
    assert!(markdown.contains("\n---\n# 测试\n\n![一](assets/"));
    assert_eq!(markdown.matches("assets/").count(), 5);
    assert!(!markdown.contains("asset://"));
    assert!(markdown.contains("![二](assets/"));
    assert!(markdown.contains("\n> <img\n> src='assets/"));
    assert!(!markdown.contains("src='asset://"));
    let imported = crate::content::markdown::parse(&markdown, "article").unwrap().create(&db, None).unwrap();
    assert_eq!(serde_json::to_value(imported).unwrap()["title"], "测试");
}

#[tokio::test]
async fn markdown_metadata_file_roundtrip_preserves_properties_and_local_images_offline() {
    let (folder, db, assets) = setup();
    let image = assets.import(&db, "图片.png", &png()).unwrap();
    let input = format!("---\ntitle: 元数据标题\nauthor: 作者\ntags: [甲, 乙]\nsummary: '![属性中的字面文本](asset://{image})'\n截止: 2026-12-07\n---\n# 正文标题\n\n![图](asset://{image})\n");
    let original = crate::content::markdown::parse(&input, "filename").unwrap().create(&db, None).unwrap();
    let id = serde_json::to_value(&original).unwrap()["id"].as_str().unwrap().to_owned();
    let (_, markdown) = db.export_markdown(&id).unwrap();
    let path = folder.path().join("article.md");
    assets.export_markdown_file(&db, &markdown, &path).await.unwrap();
    let output = std::fs::read_to_string(&path).unwrap();
    assert!(output.contains("\n---\n# 元数据标题\n\n# 正文标题\n\n![图](assets/"));
    let mut document = crate::content::markdown::parse(&output, "renamed").unwrap();
    assert!(document.body().contains("assets/"));
    let (body, unavailable) = assets.import_markdown_images(&db, document.body(), folder.path()).await.unwrap();
    assert_eq!(unavailable, 0);
    document.set_body(body);
    let imported = document.create(&db, None).unwrap();
    let before = serde_json::to_value(original).unwrap();
    let after = serde_json::to_value(imported).unwrap();
    for field in ["title", "author", "tags", "summary", "customProperties", "contentMd"] {
        assert_eq!(before[field], after[field], "{field}");
    }
}

#[test]
fn opening_a_v1_database_runs_the_assets_migration() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("content.db");
    {
        let conn = Connection::open(&path).unwrap();
        conn.execute_batch(include_str!("../../migrations/0001_initial.sql"))
            .unwrap();
        conn.execute(
            "INSERT INTO app_settings VALUES ('workspace_id','old-workspace')",
            [],
        )
        .unwrap();
        conn.pragma_update(None, "user_version", 1).unwrap();
    }
    let db = Workspace::open(&path).unwrap();
    assert_eq!(db.read(workspace_id).unwrap(), "old-workspace");
    let assets = Assets::new(dir.path().join("assets"), &db).unwrap();
    assert!(assets.import(&db, "新图片.png", &png()).is_ok());
}
