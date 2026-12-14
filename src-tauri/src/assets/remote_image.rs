use super::image_header;
use crate::db::{AppError, Result};
use resvg::{tiny_skia, usvg, usvg::roxmltree};
use std::sync::{Arc, OnceLock};

const MAX_SVG_BYTES: usize = 512 * 1024;
const MAX_SVG_EDGE: u32 = 2048;
const MAX_SVG_PIXELS: u32 = 1024 * 1024;
const SVG_NS: &str = "http://www.w3.org/2000/svg";

pub(super) fn is_xml(bytes: &[u8]) -> bool {
    bytes
        .strip_prefix(b"\xef\xbb\xbf")
        .unwrap_or(bytes)
        .iter()
        .find(|b| !b.is_ascii_whitespace())
        == Some(&b'<')
}

pub(super) async fn normalize(bytes: Vec<u8>) -> Result<Vec<u8>> {
    if !is_xml(&bytes) {
        image_header(&bytes)?;
        return Ok(bytes);
    }
    tokio::task::spawn_blocking(move || {
        let document = parse(&bytes)?;
        let preserve = standalone(&document);
        let tree = svg_tree(&document, !preserve)?;
        if preserve { Ok(bytes) } else { render(&tree) }
    })
    .await
    .map_err(|error| AppError::new("IMAGE_FORMAT", format!("无法读取 SVG：{error}")))?
}

pub(super) fn dimensions(bytes: &[u8]) -> Result<(u32, u32)> {
    let document = parse(bytes)?;
    if !standalone(&document) {
        return Err(AppError::new("IMAGE_FORMAT", "SVG 含有脚本或外部资源"));
    }
    let size = svg_tree(&document, false)?.size().to_int_size();
    Ok((size.width(), size.height()))
}

pub(super) fn bitmap(bytes: Vec<u8>) -> Result<Vec<u8>> {
    if !is_xml(&bytes) {
        return Ok(bytes);
    }
    render(&svg_tree(&parse(&bytes)?, true)?)
}

fn parse(bytes: &[u8]) -> Result<roxmltree::Document<'_>> {
    if bytes.len() > MAX_SVG_BYTES {
        return Err(AppError::new("IMAGE_SIZE", "SVG 不能超过 512 KiB"));
    }
    let invalid = || AppError::new("IMAGE_FORMAT", "SVG 文件格式无效");
    let text = std::str::from_utf8(bytes).map_err(|_| invalid())?;
    let document = roxmltree::Document::parse_with_options(
        text,
        roxmltree::ParsingOptions {
            nodes_limit: 4096,
            ..Default::default()
        },
    )
    .map_err(|_| invalid())?;
    if !document.root_element().has_tag_name((SVG_NS, "svg")) {
        return Err(invalid());
    }
    Ok(document)
}

// Originals can be opened directly from the image host. Keep only self-contained
// graphics, including CSS keyframes and SMIL animations of visual attributes.
fn standalone(document: &roxmltree::Document<'_>) -> bool {
    document.descendants().all(|node| {
        if !node.is_element() {
            return !node.is_pi();
        }
        let tag = node.tag_name();
        tag.namespace() == Some(SVG_NS)
            && !matches!(
                tag.name(),
                "script" | "foreignObject" | "handler" | "listener"
            )
            && (tag.name() != "style"
                || local_style(
                    &node
                        .children()
                        .filter(|n| n.is_text())
                        .filter_map(|n| n.text())
                        .collect::<String>(),
                ))
            && node.attributes().all(|attr| {
                let name = attr.name();
                let value = attr.value().trim();
                !name.starts_with("on")
                    && match name {
                        "base" | "src" => false,
                        "href" => value.starts_with('#'),
                        "attributeName" => ANIMATED_ATTRIBUTES.contains(&value),
                        _ => local_style(value),
                    }
            })
    })
}

const ANIMATED_ATTRIBUTES: &[&str] = &[
    "opacity",
    "fill",
    "stroke",
    "stroke-width",
    "stroke-dasharray",
    "stroke-dashoffset",
    "fill-opacity",
    "stroke-opacity",
    "transform",
    "x",
    "y",
    "cx",
    "cy",
    "r",
    "rx",
    "ry",
    "d",
    "width",
    "height",
    "points",
    "offset",
    "stop-color",
    "visibility",
];

fn local_style(value: &str) -> bool {
    if !value.contains(['@', '(', '\\']) {
        return true;
    }
    let css = value.to_ascii_lowercase();
    !css.contains("@import")
        && !css.contains('\\')
        && css.split("url(").skip(1).all(|url| {
            url.trim_start()
                .trim_start_matches(['\'', '"'])
                .starts_with('#')
        })
}

fn svg_tree(document: &roxmltree::Document<'_>, render_text: bool) -> Result<usvg::Tree> {
    static FONTS: OnceLock<Arc<usvg::fontdb::Database>> = OnceLock::new();
    let mut options = usvg::Options {
        max_depth: 32,
        // An SVG is a single image. Its content cannot read files or fetch another resource.
        image_href_resolver: usvg::ImageHrefResolver {
            resolve_data: Box::new(|_, _, _| None),
            resolve_string: Box::new(|_, _| None),
        },
        ..Default::default()
    };
    if render_text {
        options.fontdb = Arc::clone(FONTS.get_or_init(|| {
            let mut fonts = usvg::fontdb::Database::new();
            fonts.load_system_fonts();
            Arc::new(fonts)
        }));
    }
    let tree = usvg::Tree::from_xmltree(document, &options)
        .map_err(|error| AppError::new("IMAGE_FORMAT", format!("无法读取 SVG：{error}")))?;
    let size = tree.size().to_int_size();
    let (width, height) = (size.width(), size.height());
    if width > MAX_SVG_EDGE || height > MAX_SVG_EDGE || width * height > MAX_SVG_PIXELS {
        return Err(AppError::new("IMAGE_SIZE", "SVG 尺寸超出限制"));
    }
    Ok(tree)
}

fn render(tree: &usvg::Tree) -> Result<Vec<u8>> {
    let size = tree.size().to_int_size();
    let (width, height) = (size.width(), size.height());
    let mut pixels = tiny_skia::Pixmap::new(width, height)
        .ok_or_else(|| AppError::new("IMAGE_SIZE", "无法分配 SVG 渲染空间"))?;
    resvg::render(tree, tiny_skia::Transform::identity(), &mut pixels.as_mut());
    pixels.encode_png().map_err(|error| {
        AppError::new("IMAGE_FORMAT", format!("无法生成 SVG 的 PNG 图片：{error}"))
    })
}
