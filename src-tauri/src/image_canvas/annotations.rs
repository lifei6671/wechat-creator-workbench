use super::{asset_id, color, invalid, number, object};
use crate::db::Result;
use serde_json::Value;
use std::collections::BTreeSet;

pub(super) fn validate<'a>(value: &'a Value, used_ids: &mut BTreeSet<&'a str>) -> Result<()> {
    let items = value
        .as_array()
        .filter(|a| a.len() <= 200)
        .ok_or_else(invalid)?;
    for a in items {
        let kind = a["type"].as_str().ok_or_else(invalid)?;
        let specific: &[&str] = match kind {
            "mosaic" => &["points", "strokeWidth"],
            "step" => &["size", "value", "mode", "color", "background"],
            "highlight" => &["width", "height", "color"],
            "rectangle" => &["width", "height", "color", "strokeWidth"],
            "line" | "arrow" => &["toX", "toY", "color", "strokeWidth"],
            _ => return Err(invalid()),
        };
        let mut keys = vec!["id", "type", "x", "y", "opacity"];
        keys.extend(specific);
        object(a, &keys)?;
        if !used_ids.insert(asset_id(&a["id"])?) {
            return Err(invalid());
        }
        for key in ["x", "y"] {
            number(&a[key], -1_000_000., 1_000_000.)?;
        }
        number(&a["opacity"], 0., 1.)?;
        match kind {
            "mosaic" => {
                if a["opacity"].as_f64() != Some(1.) {
                    return Err(invalid());
                }
                number(&a["strokeWidth"], 8., 160.)?;
                let points = a["points"]
                    .as_array()
                    .filter(|p| p.len() >= 4 && p.len() <= 8192 && p.len() % 2 == 0)
                    .ok_or_else(invalid)?;
                for coordinate in points {
                    number(coordinate, -32000., 32000.)?;
                }
            }
            "step" => {
                number(&a["size"], 16., 160.)?;
                let text = a["value"]
                    .as_str()
                    .filter(|s| !s.is_empty() && s.len() <= 6)
                    .ok_or_else(invalid)?;
                let valid = match a["mode"].as_str() {
                    Some("number") => text.bytes().all(|c| c.is_ascii_digit()),
                    Some("letter") => text.bytes().all(|c| c.is_ascii_uppercase()),
                    _ => false,
                };
                if !valid {
                    return Err(invalid());
                }
                color(&a["color"])?;
                color(&a["background"])?;
            }
            "highlight" | "rectangle" => {
                for key in ["width", "height"] {
                    number(&a[key], 1., 16000.)?;
                }
                color(&a["color"])?;
                if kind == "rectangle" {
                    number(&a["strokeWidth"], 1., 64.)?;
                }
            }
            "line" | "arrow" => {
                for key in ["toX", "toY"] {
                    number(&a[key], -32000., 32000.)?;
                }
                color(&a["color"])?;
                number(&a["strokeWidth"], 1., 64.)?;
            }
            _ => unreachable!(),
        }
    }
    Ok(())
}
