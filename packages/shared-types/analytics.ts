import type { EntryRow } from "./index";

export interface AnalyticsAccount { id: string; name: string }
export interface AnalyticsPeriod { start: string; end: string }
export type AnalyticsSection = "summary" | "conversion" | "daily" | "gender" | "age" | "region";
export type AnalyticsReportType = "wechat_article" | "wechat_fans";
export type AnalyticsMetric = number | string | null;
export type AnalyticsMetrics = Record<string, AnalyticsMetric>;
export interface AnalyticsBlock<T> { period: AnalyticsPeriod | null; data: T }
export interface AnalyticsDaily { date: string; source: string; metrics: AnalyticsMetrics }
export interface AnalyticsReport {
  title: string;
  template: string;
  summary: AnalyticsBlock<AnalyticsMetrics>;
  conversion: AnalyticsBlock<AnalyticsMetrics> | null;
  daily: AnalyticsBlock<AnalyticsDaily[]>;
  audiences: Partial<Record<"gender" | "age" | "region", AnalyticsBlock<Record<string, AnalyticsMetrics>>>>;
}
export type AnalyticsImportPreview =
  | { reportType: "wechat_article"; report: AnalyticsReport }
  | { reportType: "wechat_fans"; report: { title: string; daily: AnalyticsBlock<AnalyticsFollowerCounts[]> } };

export interface AnalyticsPublication {
  id: string;
  accountId: string;
  entryId: string | null;
  publishedTitle: string;
  publishedUrl: string;
  publishedOn: string | null;
  identityRevision: number;
}

export interface AnalyticsImport {
  id: string;
  accountId: string | null;
  publicationId: string | null;
  sourceName: string;
  title: string;
  importedAt: number;
  status: "pending" | "matched" | "revoked";
  dailyStart: string | null;
  dailyEnd: string | null;
  reportType: AnalyticsReportType;
}

export interface AnalyticsEntryCandidate {
  id: string;
  version: number;
  title: string;
  url: string;
  publishedOn: string | null;
}

export type AnalyticsBinding =
  | { kind: "publication"; id: string; identityRevision: number }
  | { kind: "entry"; id: string; version: number; newPublication?: boolean }
  | { kind: "correct_date"; id: string; identityRevision: number; entryVersion: number }
  | { kind: "reattach_entry"; id: string; identityRevision: number; entryId: string; entryVersion: number };

export interface AnalyticsArticleDetail {
  publication: AnalyticsPublication;
  imports: AnalyticsImport[];
  report: AnalyticsReport | null;
  daily: (AnalyticsDaily & { pending: string[] })[];
  benchmark: { samples: number; current: number | null; median: number | null } | null;
  pendingMetrics: string[];
}

export interface AnalyticsFilters {
  accountId: string;
  window: number;
  publishedFrom?: string;
  publishedTo?: string;
  categoryId?: string;
  tagId?: string;
}

export type AnalyticsSort = "published" | "readUsers" | "readCount" | "shareUsers" | "favoriteUsers" | "followUsers" | "messageReadRate";
export interface AnalyticsArticle {
  id: string;
  entryId: string | null;
  title: string;
  publishedOn: string | null;
  windowEnd: string | null;
  imported: boolean;
  readUsers: number | null;
  readCount: number | null;
  shareUsers: number | null;
  favoriteUsers: number | null;
  followUsers: number | null;
  messageReadRate: number | null;
}

export interface AnalyticsPublishedArticle {
  entryId: string;
  title: string;
  publishedOn: string | null;
  publicationId: string | null;
  hasReport: boolean;
  importedWindows: number[];
  preview: NonNullable<EntryRow["preview"]>;
}

export interface AnalyticsImportFilter { window: 1 | 7 | 29; imported: boolean }

export interface AnalyticsTrend {
  date: string;
  source: string;
  readUsersSum: number | null;
  readCountSum: number | null;
  publications: number;
  disputed: number;
}

export interface AnalyticsOverview {
  trends: AnalyticsTrend[];
  publishCounts: [string, number][];
  sources: string[];
  coverage: {
    publications: number;
    imported: number;
    mature: number;
    unknownDate: number;
    comparableReadUsers: number;
    comparableReadCount: number;
    readUsersMedian: number | null;
    messageReadRate: number | null;
    followsPerThousand: number | null;
  };
}

export interface AnalyticsTopic { categoryId: string | null; name: string; samples: number; medianReadUsers: number | null }
export interface AnalyticsFollowerCounts {
  date: string;
  followersTotal: number | null;
  newFollowers: number | null;
  unfollows: number | null;
  netFollowers: number | null;
}
export interface AnalyticsAccountDay extends AnalyticsFollowerCounts {
  source: string;
  manualTotal: number | null;
  pending: string[];
}
export interface AnalyticsCollectionTask {
  window: number;
  targetDay: string;
  status: "scheduled" | "due" | "overdue" | "pending_confirmation" | "complete";
  trendCovered: boolean;
  snapshotCovered: boolean;
}

export interface AnalyticsCollectionReportPreview {
  title: string;
  period: AnalyticsPeriod | null;
  confirmation: {
    fileSha256: string;
    identityRevision: number;
    bindingRevision: number;
    bindingActive: boolean;
  };
}

export interface AnalyticsFileResult { name: string; importId: string | null; error: string | null }
export interface AnalyticsImportJob { id: string; total: number; files: AnalyticsFileResult[]; finished: boolean }

export interface AnalyticsFactKey { kind: string; end: string; start: string; dimension: string; bucket: string }
export interface AnalyticsConflict {
  publicationId: string;
  key: AnalyticsFactKey;
  metric: string;
  revision: string;
  candidates: { source: { fileSha256: string; parserVersion: number; coverageEnd: string | null }; value: AnalyticsMetric }[];
  sources?: Record<string, { name: string; importedAt: number }>;
  selectedCandidate: string;
  status: "pending" | "resolved_manual" | "resolved_policy";
}
