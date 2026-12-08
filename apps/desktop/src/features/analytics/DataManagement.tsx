import { useState, type DragEvent } from "react";
import { Button } from "@radix-ui/themes";
import { FileUp } from "lucide-react";
import type {
  AnalyticsBinding, AnalyticsConflict, AnalyticsImport, AnalyticsImportJob, AnalyticsImportPreview, AnalyticsPeriod,
  AnalyticsReport, AnalyticsSection,
} from "../../../../../packages/shared-types";
import { ActionError, useButtonFeedback } from "../../button-feedback";
import { errorMessage } from "../../desktop";
import { analytics, importPaths } from "./api";
import { AnalyticsDate } from "./AnalyticsDate";
import { displayMetric, metricNames, MutationButton, Pager, periodText, QueryStatus, useAnalyticsQuery, useAnalyticsRevision } from "./shared";

export interface ImportRequest {
  paths: string[];
  entryId: string;
  accountId?: string;
}

function ImportBar({ accountId, request, onConsume }: {
  accountId: string; request?: ImportRequest; onConsume(): void;
}) {
  const feedback = useButtonFeedback();
  const [job, setJob] = useState<AnalyticsImportJob>();
  const [dragging, setDragging] = useState(false);
  const [failedPaths, setFailedPaths] = useState<string[]>([]);
  const action = "import";
  const progress = job && !job.finished ? `${job.files.length} / ${job.total}` : null;
  async function run(paths: string[]) {
    setJob(undefined);
    setFailedPaths([]);
    const result = await importPaths(paths, accountId, setJob);
    const failed = result.files.flatMap((file, index) => file.error ? [paths[index]] : []);
    setFailedPaths(failed);
    if (failed.length) throw new Error(`${failed.length} 份报表导入失败`);
    if (result.files.length < result.total) throw new Error("导入已停止");
    return true;
  }
  function drop(event: DragEvent<HTMLDivElement>) {
    if (!event.dataTransfer.types.includes("Files")) return;
    event.preventDefault();
    setDragging(false);
    const files = [...event.dataTransfer.files];
    if (!files.length) return;
    void feedback.run(action, async () => {
      if (files.length > 256) throw new Error("请一次拖入最多 256 份报表");
      setFailedPaths([]);
      setJob({ id: "", total: files.length, files: [], finished: false });
      const results = [];
      for (const file of files) {
        try {
          const result = await analytics.importDrop(file, accountId);
          results.push({ name: file.name, importId: result.id, error: null });
        } catch (error) { results.push({ name: file.name, importId: null, error: errorMessage(error) }); }
        setJob({ id: "", total: files.length, files: [...results], finished: results.length === files.length });
      }
      const count = results.filter(result => result.error).length;
      if (count) throw new Error(`${count} 份报表导入失败`);
      return true;
    });
  }
  const visibleRequest = request && (!request.accountId || request.accountId === accountId) ? request : undefined;
  return <section className="analytics-section" aria-label="导入报表">
    <div className="analytics-upload" data-dragging={dragging || undefined}
      onDragOver={event => { if (event.dataTransfer.types.includes("Files")) { event.preventDefault(); setDragging(true); } }}
      onDragLeave={event => { if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setDragging(false); }}
      onDrop={drop}>
      <div className="analytics-row">
        <Button size="1" variant="soft" {...feedback.props(action)} onClick={() => void feedback.run(action, async () => {
          const paths = visibleRequest?.paths ?? await analytics.pickFiles(true);
          if (!paths.length) return false;
          if (visibleRequest) onConsume();
          return run(paths);
        })}>{feedback.icon(action, <FileUp size={14} />, 14)}
          {feedback.label(action, visibleRequest ? `导入已选 ${visibleRequest.paths.length} 份` : "导入报表", "已导入")}
        </Button>
        <span className="analytics-muted">也可拖入 XLS 或 XLSX</span>
        {progress && <span role="status">{progress}</span>}
        {failedPaths.length > 0 && <Button size="1" variant="surface" {...feedback.props(action)}
          onClick={() => void feedback.run(action, () => run(failedPaths))}>重试失败文件</Button>}
      </div>
      <ActionError error={feedback.error(action)} />
    </div>
    {job?.files.some(file => file.error) && <ul className="analytics-import-errors">
      {job.files.map((file, index) => file.error && <li key={index}>{file.name}：{file.error}</li>)}
    </ul>}
  </section>;
}

function PublicationPicker({ defaultTitle, preferredEntryId, onSelect, accountId }: {
  defaultTitle: string; preferredEntryId?: string; accountId: string; onSelect(binding: AnalyticsBinding | null): void;
}) {
  const [search, setSearch] = useState(preferredEntryId ? "" : defaultTitle);
  const [offset, setOffset] = useState(0);
  const results = useAnalyticsQuery(JSON.stringify([search, offset]), () => analytics.entryCandidates(search, offset));
  const [selectedId, select] = useState<string>();
  const entryId = selectedId ?? (results.data?.some(entry => entry.id === preferredEntryId) ? preferredEntryId : undefined);
  const candidate = results.data?.find(row => row.id === entryId);
  const known = useAnalyticsQuery(entryId ? `${accountId}:${entryId}` : null, () => analytics.publicationsForEntry(entryId!, accountId));
  return <div className="analytics-picker">
    <label className="analytics-field">查找已发布文章
      <input type="search" value={search} placeholder="文章标题" onChange={event => {
        setSearch(event.target.value); setOffset(0); select(undefined); onSelect(null);
      }} />
    </label>
    {results.data ? <>
      <label className="analytics-field">工作台文章
        <select aria-label="工作台文章" value={entryId ?? ""} onChange={event => {
          const next = results.data?.find(entry => entry.id === event.target.value);
          select(next?.id ?? "");
          onSelect(null);
        }}>
          <option value="">{results.data.length ? "选择文章" : "没有匹配的已发布文章"}</option>
          {results.data.map(entry => <option value={entry.id} key={entry.id}>{entry.title}　{entry.publishedOn ?? ""}</option>)}
        </select>
      </label>
      {(offset > 0 || results.data.length === 50) && <Pager offset={offset} count={results.data.length} change={next => {
        select(undefined); onSelect(null); setOffset(next);
      }} />}
    </> : <QueryStatus {...results} />}
    {candidate && <label className="analytics-field">发布记录
      <select aria-label="发布记录" defaultValue="" key={candidate.id} onChange={event => {
        const choice = event.target.value;
        const publication = known.data?.find(item => item.id === choice.replace(/^correct:/u, ""));
        if (publication) {
          const id = publication.id, identityRevision = publication.identityRevision, entryVersion = candidate.version;
          if (choice.startsWith("correct:")) onSelect({ kind: "correct_date", id, identityRevision, entryVersion });
          else if (publication.entryId !== candidate.id) onSelect({ kind: "reattach_entry", id, identityRevision, entryVersion, entryId: candidate.id });
          else onSelect({ kind: "publication", id, identityRevision });
        } else onSelect(choice ? { kind: "entry", id: candidate.id, version: candidate.version, newPublication: choice === "new" } : null);
      }}>
        <option value="">选择发布记录</option>
        <option value="entry">使用当前发布信息</option>
        {known.data?.some(item => item.accountId === accountId) && <option value="new">登记为另一次发布</option>}
        {known.data?.filter(item => item.accountId === accountId).flatMap(item => [
          <option key={item.id} value={item.id}>{item.entryId !== candidate.id ? "将已有发布记录关联到此文章　" : ""}{item.publishedOn ?? "发布日期未确认"}　{item.publishedTitle}</option>,
          ...(candidate.id === item.entryId && candidate.publishedOn !== item.publishedOn ? [
            <option key={`correct:${item.id}`} value={`correct:${item.id}`}>修正发布日期：{item.publishedOn ?? "未确认"} → {candidate.publishedOn ?? "未确认"}</option>,
          ] : []),
        ])}
      </select>
    </label>}
  </div>;
}

function PeriodForm({ record, report, refresh }: { record: AnalyticsImport; report: AnalyticsReport; refresh(): void }) {
  const [section, setSection] = useState<Exclude<AnalyticsSection, "daily">>("summary");
  const block = section === "summary" ? report.summary : section === "conversion" ? report.conversion : report.audiences[section];
  return <section className="analytics-section">
    <div className="analytics-row"><h3>确认统计区间</h3><select aria-label="报表区块" value={section}
      onChange={event => setSection(event.target.value as typeof section)}>
      <option value="summary">数据概况</option>
      {report.conversion && <option value="conversion">阅读转化</option>}
      {report.audiences.gender && <option value="gender">性别分布</option>}
      {report.audiences.age && <option value="age">年龄分布</option>}
      {report.audiences.region && <option value="region">地域分布</option>}
    </select></div>
    <PeriodFields key={`${section}:${block?.period?.start}:${block?.period?.end}`}
      period={block?.period ?? null} save={async (next) => {
        await analytics.confirmPeriod(record.id, section, next, block?.period ?? null);
        refresh();
      }} />
  </section>;
}

function PeriodFields({ period, save }: { period: AnalyticsPeriod | null; save(period: AnalyticsPeriod | null): Promise<void> }) {
  const [start, setStart] = useState(period?.start ?? "");
  const [end, setEnd] = useState(period?.end ?? "");
  return <div className="analytics-row analytics-actions">
    <AnalyticsDate label="开始日期" value={start} onChange={setStart} />
    <AnalyticsDate label="结束日期" value={end} min={start} onChange={setEnd} />
    <MutationButton disabled={!start || !end || start > end || start === period?.start && end === period.end}
      success="已确认" operation={() => save({ start, end })}>确认区间</MutationButton>
    {period && <MutationButton success="已清除" operation={() => save(null)}>清除区间</MutationButton>}
  </div>;
}

function ImportPreview({ record, accountId, preferredEntryId, onClose, onOpen, queueBinding, onMatched }: {
  record: AnalyticsImport; accountId: string; preferredEntryId?: string; onClose(): void; onOpen(id: string): void;
  queueBinding(binding: AnalyticsBinding): void; onMatched(): void;
}) {
  const [revision, setRevision] = useState(0);
  const [binding, setBinding] = useState<AnalyticsBinding | null>(null);
  const [confirmingRevocation, setConfirmingRevocation] = useState(false);
  const result = useAnalyticsQuery(record.id, () => analytics.preview(record.id), revision);
  function refresh() { setRevision(value => value + 1); }
  if (result.data?.reportType === "wechat_fans") {
    return <FansImportPreview record={record} accountId={accountId} data={result.data.report} onClose={onClose} refresh={refresh} />;
  }
  const report = result.data?.reportType === "wechat_article" ? result.data.report : undefined;
  return <section className="analytics-section analytics-import-preview" aria-label="报表预览">
    <div className="analytics-row"><h3>{record.title}</h3><Button size="1" variant="soft" onClick={onClose}>关闭预览</Button></div>
    <p className="analytics-muted">{record.sourceName}　{periodText(record.dailyStart && record.dailyEnd
      ? { start: record.dailyStart, end: record.dailyEnd } : null)}</p>
    {report ? <>
      <dl className="analytics-metrics">{["read_users", "share_users", "follow_users"].map(key => <div key={key}>
        <dt>{metricNames[key]}</dt><dd>{displayMetric(report.summary.data[key], key)}</dd>
      </div>)}</dl>
      <PublicationPicker defaultTitle={record.title} preferredEntryId={preferredEntryId} accountId={accountId} onSelect={setBinding} />
      <div className="analytics-row analytics-actions">
        <MutationButton success="已关联" disabled={!binding} operation={async () => {
          if (!binding) return false;
          await analytics.matchPublication(record, accountId, binding);
          onMatched();
          onClose();
          return true;
        }}>{record.publicationId ? "更改关联" : "确认关联"}</MutationButton>
        {record.status === "pending" && <Button size="1" variant="soft" disabled={!binding}
          onClick={() => { if (binding) { queueBinding(binding); onClose(); } }}>加入批量确认</Button>}
        {record.publicationId && <Button size="1" variant="soft" onClick={() => onOpen(record.publicationId!)}>完整分析</Button>}
      </div>
      <details className="analytics-maintenance">
        <summary>报表维护</summary>
        <PeriodForm record={record} report={report} refresh={refresh} />
        <div className="analytics-row analytics-actions">
          <MutationButton success="已解析" operation={async () => {
            const [path] = await analytics.pickFiles(false);
            if (!path) return false;
            await analytics.reparse(record.id, path);
            refresh();
            return true;
          }}>重新解析原文件</MutationButton>
          {record.publicationId && <MutationButton success="已重新计算" operation={() => analytics.reaggregate(record.id)}>重新计算统计</MutationButton>}
          {record.publicationId && !confirmingRevocation && <Button size="1" color="red" variant="soft"
            onClick={() => setConfirmingRevocation(true)}>撤销导入</Button>}
          {record.publicationId && confirmingRevocation && <>
            <MutationButton success="已撤销" operation={async () => {
              await analytics.revoke(record.id, record.publicationId!);
              onClose();
            }}>确认撤销</MutationButton>
            <Button size="1" variant="soft" onClick={() => setConfirmingRevocation(false)}>取消</Button>
          </>}
        </div>
      </details>
    </> : <QueryStatus {...result} />}
  </section>;
}

function FansImportPreview({ record, accountId, data, onClose, refresh }: {
  record: AnalyticsImport; accountId: string; data: Extract<AnalyticsImportPreview, { reportType: "wechat_fans" }>["report"];
  onClose(): void; refresh(): void;
}) {
  const [revoking, setRevoking] = useState(false);
  return <section className="analytics-section analytics-import-preview" aria-label="粉丝日报预览">
    <div className="analytics-row"><h3>粉丝日报</h3><Button size="1" variant="soft" onClick={onClose}>关闭预览</Button></div>
    <p className="analytics-muted">{record.sourceName}　{periodText(data.daily.period)}　{data.daily.data.length} 天</p>
    <details className="analytics-maintenance"><summary>查看每日数值</summary>
      <table className="analytics-table"><thead><tr>
        <th>日期</th><th>新增关注</th><th>取消关注</th><th>净增关注</th><th>累计关注</th>
      </tr></thead><tbody>{data.daily.data.map(point => <tr key={point.date}>
        <td>{point.date}</td><td>{displayMetric(point.newFollowers)}</td><td>{displayMetric(point.unfollows)}</td>
        <td>{displayMetric(point.netFollowers)}</td><td>{displayMetric(point.followersTotal)}</td>
      </tr>)}</tbody></table>
    </details>
    <div className="analytics-row analytics-actions">
      {record.status !== "matched" && <MutationButton soft success="已确认" operation={async () => {
        await analytics.confirmAccountReport(record, accountId);
        onClose();
      }}>确认归属当前公众号</MutationButton>}
      {record.status === "matched" && !revoking && <Button size="1" color="red" variant="soft"
        onClick={() => setRevoking(true)}>撤销导入</Button>}
      {revoking && <>
        <MutationButton success="已撤销" operation={async () => { await analytics.revoke(record.id, null); onClose(); }}>确认撤销</MutationButton>
        <Button size="1" variant="soft" onClick={() => setRevoking(false)}>取消</Button>
      </>}
    </div>
    <details className="analytics-maintenance"><summary>报表维护</summary>
      <div className="analytics-row analytics-actions">
        <MutationButton success="已解析" operation={async () => {
          const [path] = await analytics.pickFiles(false);
          if (!path) return false;
          await analytics.reparse(record.id, path); refresh(); return true;
        }}>重新解析原文件</MutationButton>
        {record.status === "matched" && <MutationButton success="已重新计算" operation={() => analytics.reaggregate(record.id)}>重新计算统计</MutationButton>}
      </div>
    </details>
  </section>;
}

function ConflictRow({ conflict, refresh }: { conflict: AnalyticsConflict; refresh(): void }) {
  const [candidate, select] = useState(conflict.selectedCandidate);
  const key = conflict.key;
  const binding = key.kind === "source_binding";
  const label = binding ? "报表归属" : `${key.kind === "account_daily" ? "公众号" : key.dimension || "全部"}　${metricNames[conflict.metric] ?? conflict.metric}`;
  return <tr>
    <td>{binding ? "—" : key.start === key.end ? key.end : `${key.start} 至 ${key.end}`}</td>
    <td>{label}</td>
    <td>{conflict.status === "pending" ? "待确认" : conflict.status === "resolved_policy" ? "按覆盖日期选用" : "已确认"}</td>
    <td><select aria-label={`${key.end} ${label}的候选值`} value={candidate} onChange={event => select(event.target.value)}>
      {conflict.candidates.map(item => <option key={item.source.fileSha256} value={item.source.fileSha256}>
        {binding ? item.value : [displayMetric(item.value, conflict.metric),
          conflict.sources?.[item.source.fileSha256]?.name ?? "来源报表未在本机导入",
          conflict.sources?.[item.source.fileSha256] && new Date(conflict.sources[item.source.fileSha256].importedAt).toLocaleString(),
          item.source.coverageEnd ? `覆盖至 ${item.source.coverageEnd}` : "无覆盖日期"].filter(Boolean).join("　")}
      </option>)}
    </select></td>
    <td><MutationButton success="已确认" operation={async () => {
      await analytics.resolve(conflict, candidate);
      refresh();
    }}>{binding ? "关联此文章" : "采用此值"}</MutationButton></td>
  </tr>;
}

export function DataManagement({ accountId, request, preferredEntryId, onConsume, onOpen }: {
  accountId: string; request?: ImportRequest; preferredEntryId?: string; onConsume(): void; onOpen(id: string): void;
}) {
  const revision = useAnalyticsRevision(accountId);
  const [localRevision, setLocalRevision] = useState(0);
  const [panel, setPanel] = useState<"pending" | "history" | "conflicts">("pending");
  const [offset, setOffset] = useState(0);
  const [previewId, setPreview] = useState<string>();
  const [queued, setQueued] = useState<Array<{ report: AnalyticsImport; binding: AnalyticsBinding }>>([]);
  const [confirming, setConfirming] = useState(false);
  const imports = useAnalyticsQuery(panel === "conflicts" ? null : `${accountId}:${panel}:${offset}`,
    () => analytics.imports(accountId, panel === "pending", offset), localRevision + revision);
  const conflicts = useAnalyticsQuery(panel === "conflicts" ? `${accountId}:${offset}` : null,
    () => analytics.conflicts(accountId, offset), localRevision + revision);
  const preview = imports.data?.find(item => item.id === previewId);
  function refresh() { setLocalRevision(value => value + 1); }
  function removeQueued(id: string) { setQueued(items => items.filter(item => item.report.id !== id)); }
  async function confirmQueued() {
    setPreview(undefined);
    setConfirming(true);
    try {
      for (const { report, binding } of queued) {
        try {
          await analytics.matchPublication(report, accountId, binding);
          removeQueued(report.id);
        } catch (error) {
          throw new Error(`${report.title}：${errorMessage(error)}`);
        }
      }
    } finally {
      setConfirming(false);
      refresh();
    }
  }
  return <div className="analytics-management">
    <ImportBar accountId={accountId} request={request} onConsume={onConsume} />
    <div className="analytics-row analytics-tabs" aria-label="导入管理">
      {(["pending", "history", "conflicts"] as const).map(mode => <Button key={mode} size="1"
        variant={mode === panel ? "soft" : "ghost"} aria-pressed={mode === panel} onClick={() => {
          setPanel(mode); setOffset(0); setPreview(undefined);
        }}>{{ pending: "待匹配", history: "导入记录", conflicts: "冲突确认" }[mode]}</Button>)}
    </div>
    {panel === "pending" && <div className="analytics-actions analytics-row">
      <MutationButton success="已确认" operation={confirmQueued} disabled={!queued.length}>
        {queued.length ? `确认 ${queued.length} 份关联` : "批量确认"}
      </MutationButton>
    </div>}
    {panel === "conflicts" ? conflicts.data ? <>
      {conflicts.data.length ? <table className="analytics-table"><thead><tr>
        <th>统计区间</th><th>指标</th><th>状态</th><th>候选值及来源</th><th>操作</th>
      </tr></thead><tbody>{conflicts.data.map(conflict => <ConflictRow
        key={JSON.stringify([conflict.publicationId, conflict.key, conflict.metric, conflict.revision])}
        conflict={conflict} refresh={refresh} />)}</tbody></table> : <p className="analytics-empty">暂无冲突</p>}
      <Pager offset={offset} count={conflicts.data.length} change={setOffset} />
    </> : <QueryStatus {...conflicts} /> : imports.data ? <>
      {preview && <ImportPreview key={preview.id} record={preview} accountId={accountId} preferredEntryId={preferredEntryId}
        onClose={() => { setPreview(undefined); refresh(); }} onOpen={onOpen} onMatched={() => removeQueued(preview.id)}
        queueBinding={binding => setQueued(items => [...items.filter(item => item.report.id !== preview.id), { report: preview, binding }])} />}
      {imports.data.length ? <table className="analytics-table analytics-import-table"><thead><tr>
        <th>报表</th><th>日明细截止</th><th>状态</th><th>操作</th>
      </tr></thead><tbody>{imports.data.map(item => <tr key={item.id}>
        <td><span className="analytics-title-cell" title={item.title}>{item.reportType === "wechat_fans" ? "粉丝日报" : item.title}</span></td>
        <td>{item.dailyEnd ?? "—"}</td>
        <td>{{ pending: "待匹配", matched: "已关联", revoked: "已撤销" }[item.status]}</td>
        <td><Button size="1" disabled={confirming} variant={previewId === item.id ? "solid" : "soft"} onClick={() => setPreview(item.id)}>
          {item.status === "pending" ? "预览与匹配" : "查看报表"}
        </Button>{queued.some(selection => selection.report.id === item.id) &&
          <Button size="1" disabled={confirming} variant="ghost" onClick={() => removeQueued(item.id)}>移出批量确认</Button>}</td>
      </tr>)}</tbody></table> : <p className="analytics-empty">{panel === "pending" ? "没有待匹配报表" : "没有导入记录"}</p>}
      <Pager offset={offset} count={imports.data.length} change={next => { setPreview(undefined); setOffset(next); }} />
    </> : <QueryStatus {...imports} />}
  </div>;
}

export function RegisterPublication({ accountId, onDone }: { accountId: string; onDone(): void }) {
  const [binding, setBinding] = useState<AnalyticsBinding | null>(null);
  return <details className="analytics-maintenance"><summary>登记已发布文章</summary>
    <PublicationPicker defaultTitle="" accountId={accountId} onSelect={setBinding} />
    <MutationButton disabled={!binding} success="已登记" operation={async () => {
      if (!binding) return false;
      await analytics.registerPublication(accountId, binding);
      onDone();
      return true;
    }}>登记发布记录</MutationButton>
  </details>;
}
