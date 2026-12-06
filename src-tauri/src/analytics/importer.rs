use crate::db::{AppError, Result};
use calamine::{Data, DataType, Reader, Xls, Xlsx, open_workbook_from_rs};
use chrono::NaiveDate;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs::File,
    io::{Cursor, Read},
    path::Path,
};

pub(super) const PARSER_VERSION: i64 = 1;
const MAX_FILE_BYTES: u64 = 8 * 1024 * 1024;
const MAX_EXPANDED_BYTES: u64 = 32 * 1024 * 1024;
const MAX_SHEETS: usize = 8;
const MAX_ROWS: usize = 12_000;
const MAX_COLUMNS: usize = 64;
const MAX_CELLS: usize = 120_000;
const OLE_SIGNATURE: &[u8] = b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1";
const ZIP_SIGNATURE: &[u8] = b"PK\x03\x04";

#[derive(Clone, Copy, Debug, Eq, Ord, PartialEq, PartialOrd, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Section {
    Summary,
    Conversion,
    Daily,
    Gender,
    Age,
    Region,
}

impl Section {
    fn from_label(label: &str) -> Option<Self> {
        Some(match label {
            "数据概况" => Self::Summary,
            "阅读转化" => Self::Conversion,
            "阅读数据趋势明细" => Self::Daily,
            "性别分布" => Self::Gender,
            "年龄分布" => Self::Age,
            "地域分布" => Self::Region,
            _ => return None,
        })
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub(crate) enum Value {
    Integer(i64),
    Decimal(f64),
    Text(String),
}

pub(crate) type Metrics = BTreeMap<String, Option<Value>>;

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Period {
    pub start: NaiveDate,
    pub end: NaiveDate,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Daily {
    pub date: NaiveDate,
    pub source: String,
    pub metrics: Metrics,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Block<T> {
    pub period: Option<Period>,
    pub data: T,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Report {
    pub title: String,
    pub template: String,
    pub summary: Block<Metrics>,
    pub conversion: Option<Block<Metrics>>,
    pub daily: Block<Vec<Daily>>,
    pub audiences: BTreeMap<Section, Block<BTreeMap<String, Metrics>>>,
}

#[derive(Debug)]
pub(super) struct ImportFile {
    pub sha256: String,
    pub report: Report,
}

#[cfg(test)]
pub(super) fn read(path: &Path) -> Result<ImportFile> {
    parse(&read_bytes(path)?)
}

pub(super) fn read_bytes(path: &Path) -> Result<Vec<u8>> {
    let mut bytes = Vec::new();
    File::open(path)
        .and_then(|file| file.take(MAX_FILE_BYTES + 1).read_to_end(&mut bytes))
        .map_err(|error| AppError::new("ANALYTICS_FILE", format!("无法读取报表：{error}")))?;
    Ok(bytes)
}

pub(super) fn digest(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

pub(super) fn is_html(bytes: &[u8]) -> bool {
    let bytes = bytes
        .strip_prefix(b"\xef\xbb\xbf")
        .unwrap_or(bytes)
        .trim_ascii_start();
    bytes
        .get(..5)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case(b"<html"))
        || bytes
            .get(..14)
            .is_some_and(|prefix| prefix.eq_ignore_ascii_case(b"<!doctype html"))
}

pub(super) fn check_size(bytes: &[u8]) -> Result<()> {
    if bytes.len() as u64 > MAX_FILE_BYTES {
        return Err(invalid("报表超过 8 MiB"));
    }
    Ok(())
}

pub(super) fn parse(bytes: &[u8]) -> Result<ImportFile> {
    check_size(bytes)?;
    let rows = if bytes.starts_with(OLE_SIGNATURE) {
        read_xls(bytes)?
    } else if bytes.starts_with(ZIP_SIGNATURE) {
        read_xlsx(bytes)?
    } else {
        return Err(invalid("请选择微信公众号后台导出的 XLS 或 XLSX 报表"));
    };
    Ok(ImportFile {
        sha256: digest(bytes),
        report: parse_rows(&rows)?,
    })
}

fn workbook_error(error: impl std::fmt::Display) -> AppError {
    invalid(format!("无法读取工作簿：{error}"))
}

fn read_xls(bytes: &[u8]) -> Result<Vec<Vec<Data>>> {
    let mut workbook: Xls<_> = open_workbook_from_rs(Cursor::new(bytes)).map_err(workbook_error)?;
    let names = workbook.sheet_names();
    check_sheets(&names)?;
    let mut report = None;
    for name in names {
        let range = workbook.worksheet_range(&name).map_err(workbook_error)?;
        let (rows, columns) = range.get_size();
        if rows > MAX_ROWS || columns > MAX_COLUMNS || rows * columns > MAX_CELLS {
            return Err(invalid("报表单元格过多"));
        }
        if range.rows().any(is_summary_title) {
            set_report_sheet(&mut report, range.rows().map(<[Data]>::to_vec).collect())?;
        }
    }
    report.ok_or_else(|| invalid("找不到数据概况"))
}

fn read_xlsx(bytes: &[u8]) -> Result<Vec<Vec<Data>>> {
    let mut zip = zip::ZipArchive::new(Cursor::new(bytes)).map_err(workbook_error)?;
    let mut expanded = 0_u64;
    for index in 0..zip.len() {
        let member = zip.by_index_raw(index).map_err(workbook_error)?;
        expanded = expanded.saturating_add(member.size());
        if expanded > MAX_EXPANDED_BYTES {
            return Err(invalid("解压后的报表超过 32 MiB"));
        }
    }
    let mut workbook: Xlsx<_> =
        open_workbook_from_rs(Cursor::new(bytes)).map_err(workbook_error)?;
    let names = workbook.sheet_names();
    check_sheets(&names)?;
    let mut report = None;
    for name in names {
        let mut reader = workbook
            .worksheet_cells_reader(&name)
            .map_err(workbook_error)?;
        let mut rows: Vec<Vec<Data>> = Vec::new();
        let mut cells = 0;
        while let Some(cell) = reader.next_cell().map_err(workbook_error)? {
            let (row, column) = cell.get_position();
            let (row, column) = (row as usize, column as usize);
            cells += 1;
            if row >= MAX_ROWS || column >= MAX_COLUMNS || cells > MAX_CELLS {
                return Err(invalid("报表单元格过多"));
            }
            if rows.len() <= row {
                rows.resize_with(row + 1, Vec::new);
            }
            let row = &mut rows[row];
            if row.len() <= column {
                row.resize(column + 1, Data::Empty);
            }
            row[column] = cell.get_value().clone().into();
        }
        if rows.iter().any(|row| is_summary_title(row)) {
            set_report_sheet(&mut report, rows)?;
        }
    }
    report.ok_or_else(|| invalid("找不到数据概况"))
}

fn check_sheets(names: &[String]) -> Result<()> {
    if names.len() > MAX_SHEETS {
        return Err(invalid("报表工作表过多"));
    }
    Ok(())
}

fn set_report_sheet(report: &mut Option<Vec<Vec<Data>>>, rows: Vec<Vec<Data>>) -> Result<()> {
    if report.is_some() {
        return Err(invalid("一份报表只能包含一篇文章"));
    }
    *report = Some(rows);
    Ok(())
}

fn invalid(message: impl Into<String>) -> AppError {
    AppError::new("ANALYTICS_REPORT", message)
}

fn label(cell: &Data) -> Option<&str> {
    cell.get_string()
        .map(str::trim)
        .filter(|text| !text.is_empty())
}

fn single_label(row: &[Data]) -> Option<&str> {
    let mut cells = row.iter().filter(|cell| !cell.is_empty());
    let first = label(cells.next()?)?;
    cells.next().is_none().then_some(first)
}

fn is_summary_title(row: &[Data]) -> bool {
    single_label(row) == Some("数据概况")
}

fn parse_rows(rows: &[Vec<Data>]) -> Result<Report> {
    let (title_index, title) = rows
        .iter()
        .enumerate()
        .find_map(|(index, row)| single_label(row).map(|title| (index, title)))
        .ok_or_else(|| invalid("报表未提供文章标题"))?;
    let sections: Vec<_> = rows
        .iter()
        .enumerate()
        .skip(title_index + 1)
        .filter_map(|(index, row)| Some((index, Section::from_label(single_label(row)?)?)))
        .collect();
    let mut report = Report {
        title: title.into(),
        template: "wechat_article_detail_v1".into(),
        summary: Block {
            period: None,
            data: BTreeMap::new(),
        },
        conversion: None,
        daily: Block {
            period: None,
            data: Vec::new(),
        },
        audiences: BTreeMap::new(),
    };
    let mut seen = BTreeSet::new();
    for (index, &(start, section)) in sections.iter().enumerate() {
        if !seen.insert(section) {
            return Err(invalid("报表包含重复区块"));
        }
        let end = sections.get(index + 1).map_or(rows.len(), |next| next.0);
        let block = &rows[start + 1..end];
        match section {
            Section::Summary => report.summary = parse_metrics(block)?,
            Section::Conversion => report.conversion = Some(parse_metrics(block)?),
            Section::Daily => report.daily = parse_daily(block)?,
            Section::Gender | Section::Age | Section::Region => {
                report
                    .audiences
                    .insert(section, parse_audience(section, block)?);
            }
        }
    }
    if !report.summary.data.contains_key("read_users") || !seen.contains(&Section::Daily) {
        return Err(invalid("报表缺少阅读人数或阅读趋势区块"));
    }
    Ok(report)
}

fn header<'a>(rows: &'a [Vec<Data>], required: &[&str]) -> Result<(&'a [Data], &'a [Vec<Data>])> {
    for (index, row) in rows.iter().enumerate() {
        if required.iter().all(|name| column(row, name).is_some()) {
            return Ok((row, &rows[index + 1..]));
        }
        if row.iter().any(|cell| !cell.is_empty()) {
            break;
        }
    }
    Err(invalid(format!("找不到列头：{}", required.join("、"))))
}

fn column(header: &[Data], name: &str) -> Option<usize> {
    header.iter().position(|cell| label(cell) == Some(name))
}

fn cell(row: &[Data], index: usize) -> &Data {
    row.get(index).unwrap_or(&Data::Empty)
}

fn parse_metrics(rows: &[Vec<Data>]) -> Result<Block<Metrics>> {
    let (head, rows) = header(rows, &["数据指标", "数值"])?;
    let name = column(head, "数据指标").unwrap();
    let value = column(head, "数值").unwrap();
    let mut data = Metrics::new();
    for row in rows
        .iter()
        .filter(|row| row.iter().any(|cell| !cell.is_empty()))
    {
        let field = label(cell(row, name)).ok_or_else(|| invalid("报表存在没有名称的指标"))?;
        let (key, unit) = metric(field);
        let number = normalize(cell(row, value), field, unit)?;
        if data.insert(key, number).is_some() {
            return Err(invalid(format!("报表指标重复：{field}")));
        }
    }
    Ok(Block { period: None, data })
}

fn parse_daily(rows: &[Vec<Data>]) -> Result<Block<Vec<Daily>>> {
    let (head, rows) = header(rows, &["日期", "传播渠道"])?;
    let day_column = column(head, "日期").unwrap();
    let source_column = column(head, "传播渠道").unwrap();
    let cols: Vec<_> = head
        .iter()
        .enumerate()
        .filter(|(index, _)| *index != day_column && *index != source_column)
        .filter_map(|(index, cell)| label(cell).map(|name| (index, name, metric(name))))
        .collect();
    if !cols
        .iter()
        .any(|(_, _, (key, _))| key == "read_users" || key == "read_count")
    {
        return Err(invalid("阅读趋势缺少阅读人数或阅读次数"));
    }
    let mut keys = BTreeSet::new();
    if cols.iter().any(|(_, _, (key, _))| !keys.insert(key)) {
        return Err(invalid("阅读趋势存在重复指标列"));
    }
    let mut data = Vec::new();
    let mut dates_and_sources = BTreeSet::new();
    for row in rows
        .iter()
        .filter(|row| row.iter().any(|cell| !cell.is_empty()))
    {
        let date = date(cell(row, day_column)).ok_or_else(|| invalid("阅读趋势日期无效"))?;
        let source =
            label(cell(row, source_column)).ok_or_else(|| invalid("阅读趋势缺少传播渠道"))?;
        if !dates_and_sources.insert((date, source)) {
            return Err(invalid(format!("{date} 的 {source} 渠道重复")));
        }
        let metrics = cols
            .iter()
            .map(|(column, label, (key, unit))| {
                Ok((key.clone(), normalize(cell(row, *column), label, *unit)?))
            })
            .collect::<Result<_>>()?;
        data.push(Daily {
            date,
            source: source.into(),
            metrics,
        });
    }
    let dates = data
        .iter()
        .filter(|row| row.source == "全部")
        .map(|row| row.date);
    let start = dates.clone().min();
    let end = dates.max();
    let period = start.zip(end).map(|(start, end)| Period { start, end });
    Ok(Block { period, data })
}

fn parse_audience(
    section: Section,
    rows: &[Vec<Data>],
) -> Result<Block<BTreeMap<String, Metrics>>> {
    let name = match section {
        Section::Gender => "性别",
        Section::Age => "年龄",
        Section::Region => "省份/直辖市",
        _ => unreachable!(),
    };
    let (head, rows) = header(rows, &[name])?;
    let bucket = column(head, name).unwrap();
    let users = column(head, "人数");
    let ratio = column(head, "占比");
    if users.is_none() && ratio.is_none() {
        return Err(invalid(format!("{name}分布缺少人数或占比")));
    }
    let mut data = BTreeMap::new();
    for row in rows
        .iter()
        .filter(|row| row.iter().any(|cell| !cell.is_empty()))
    {
        let bucket =
            label(cell(row, bucket)).ok_or_else(|| invalid(format!("{name}分布缺少分组")))?;
        let mut metrics = Metrics::new();
        for (column, key, unit) in [(users, "users", Unit::Count), (ratio, "ratio", Unit::Ratio)] {
            if let Some(column) = column {
                metrics.insert(key.into(), normalize(cell(row, column), name, unit)?);
            }
        }
        if data.insert(bucket.into(), metrics).is_some() {
            return Err(invalid(format!("{name}分布包含重复分组：{bucket}")));
        }
    }
    Ok(Block { period: None, data })
}

fn date(cell: &Data) -> Option<NaiveDate> {
    if let Some(text) = label(cell) {
        return NaiveDate::parse_from_str(text, "%Y-%m-%d").ok();
    }
    match cell {
        Data::DateTime(_) | Data::DateTimeIso(_) => cell.as_date(),
        _ => None,
    }
}

#[derive(Clone, Copy)]
enum Unit {
    Count,
    Seconds,
    Ratio,
    Unknown,
}

fn metric(name: &str) -> (String, Unit) {
    let normalized = name.replace('（', "(").replace('）', ")");
    let (key, unit) = match normalized.as_str() {
        "阅读(人)" | "阅读人数" => ("read_users", Unit::Count),
        "阅读(次)" | "阅读次数" => ("read_count", Unit::Count),
        "分享(人)" | "分享人数" => ("share_users", Unit::Count),
        "分享(次)" | "分享次数" => ("share_count", Unit::Count),
        "平均停留时长(秒)" => ("average_read_seconds", Unit::Seconds),
        "完读率" => ("completion_rate", Unit::Ratio),
        "听全文(人)" => ("listen_users", Unit::Count),
        "新增关注(人)" => ("follow_users", Unit::Count),
        "在看(人)" => ("wow_users", Unit::Count),
        "点赞(人)" => ("like_users", Unit::Count),
        "收藏(人)" => ("favorite_users", Unit::Count),
        "赞赏(分)" => ("reward_cents", Unit::Count),
        "评论(条)" => ("comments", Unit::Count),
        "送达人数" => ("delivered_users", Unit::Count),
        "公众号消息阅读人数" => ("message_read_users", Unit::Count),
        "首次分享人数" => ("first_share_users", Unit::Count),
        "总分享人数" => ("total_share_users", Unit::Count),
        "分享产生的阅读人数" => ("share_read_users", Unit::Count),
        _ => return (name.into(), Unit::Unknown),
    };
    (key.into(), unit)
}

fn normalize(cell: &Data, name: &str, unit: Unit) -> Result<Option<Value>> {
    if cell.is_empty()
        || matches!(cell, Data::String(text) if matches!(text.trim(), "" | "-" | "—" | "--"))
    {
        return Ok(None);
    }
    let wrong = || invalid(format!("{name}的数值无效：{cell}"));
    if matches!(unit, Unit::Unknown) {
        return match cell {
            Data::Int(value) => Ok(Some(Value::Integer(*value))),
            Data::Float(value) if value.is_finite() => Ok(Some(Value::Decimal(*value))),
            Data::Error(_) => Err(wrong()),
            cell => Ok(Some(Value::Text(cell.to_string()))),
        };
    }
    if matches!(unit, Unit::Count) {
        let value = match cell {
            Data::Int(value) => *value,
            Data::Float(value) if value.fract() == 0.0 && *value < i64::MAX as f64 => *value as i64,
            Data::String(text) => text.trim().parse().map_err(|_| wrong())?,
            _ => return Err(wrong()),
        };
        return if value >= 0 {
            Ok(Some(Value::Integer(value)))
        } else {
            Err(wrong())
        };
    }
    let value = match cell {
        Data::Int(value) => *value as f64,
        Data::Float(value) => *value,
        Data::String(text) if matches!(unit, Unit::Ratio) => {
            let text = text.trim();
            if let Some(number) = text.strip_suffix('%') {
                number.trim().parse::<f64>().map_err(|_| wrong())? / 100.0
            } else {
                let value = text.parse::<f64>().map_err(|_| wrong())?;
                if value > 1.0 && value.is_finite() {
                    return Ok(Some(Value::Text(text.into())));
                }
                value
            }
        }
        Data::String(text) => text.trim().parse().map_err(|_| wrong())?,
        _ => return Err(wrong()),
    };
    if !value.is_finite() || value < 0.0 || matches!(unit, Unit::Ratio) && value > 1.0 {
        return Err(wrong());
    }
    Ok(Some(Value::Decimal(value)))
}
