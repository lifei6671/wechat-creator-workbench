import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type {
  AnalyticsAccount, AnalyticsAccountDay, AnalyticsArticle, AnalyticsArticleDetail, AnalyticsBinding,
  AnalyticsCollectionReportPreview, AnalyticsCollectionTask,
  AnalyticsConflict, AnalyticsEntryCandidate, AnalyticsFilters, AnalyticsImport, AnalyticsImportFilter, AnalyticsImportJob, AnalyticsImportPreview,
  AnalyticsOverview, AnalyticsPeriod, AnalyticsPublication, AnalyticsPublishedArticle, AnalyticsSection,
  AnalyticsSort, AnalyticsTopic,
} from "../../../../../packages/shared-types";

export const analytics = {
  accounts: () => invoke<AnalyticsAccount[]>("analytics_accounts"),
  createAccount: (name: string) => invoke<AnalyticsAccount>("analytics_create_account", { name }),
  importArticle: (path: string, entryId: string, accountId?: string, publication?: AnalyticsPublication) =>
    invoke<AnalyticsImport>("analytics_import_article_report", { path, entryId, accountId,
      ...(publication ? { publicationId: publication.id, identityRevision: publication.identityRevision } : {}) }),
  pickFiles: (multiple: boolean) => invoke<string[]>("analytics_pick_files", { multiple }),
  preview: (importId: string) => invoke<AnalyticsImportPreview>("analytics_preview_import", { importId }),
  imports: (accountId: string, pending: boolean, offset: number) =>
    invoke<AnalyticsImport[]>("analytics_list_imports", { accountId, pending, offset }),
  entryCandidates: (search: string, offset: number) =>
    invoke<AnalyticsEntryCandidate[]>("analytics_entry_candidates", { search, offset }),
  publicationsForEntry: (entryId: string, accountId?: string) =>
    invoke<AnalyticsPublication[]>("analytics_publications_for_entry", { entryId, accountId }),
  registerPublication: (accountId: string, binding: AnalyticsBinding) =>
    invoke<string>("analytics_register_publication", { accountId, binding }),
  matchPublication: (record: AnalyticsImport, accountId: string, binding: AnalyticsBinding) =>
    invoke<AnalyticsImport>("analytics_match_publication", {
      importId: record.id, expectedPublicationId: record.publicationId, accountId, binding,
    }),
  confirmAccountReport: (record: AnalyticsImport, accountId: string) =>
    invoke<AnalyticsImport>("analytics_confirm_account_report", { importId: record.id, expectedAccount: record.accountId, accountId }),
  revoke: (importId: string, publicationId: string | null) =>
    invoke<void>("analytics_revoke_import", { importId, publicationId }),
  reparse: (importId: string, path: string) => invoke<AnalyticsImport>("analytics_reparse_import", { importId, path }),
  reaggregate: (importId: string) => invoke<AnalyticsImport>("analytics_reaggregate_import", { importId }),
  confirmPeriod: (importId: string, section: AnalyticsSection, period: AnalyticsPeriod | null, expected: AnalyticsPeriod | null) =>
    invoke<AnalyticsImport>("analytics_confirm_period", { importId, section, period, expected }),
  detail: (publicationId: string, importId?: string, full = false) =>
    invoke<AnalyticsArticleDetail>("analytics_article_detail", { publicationId, importId, full }),
  overview: (filter: AnalyticsFilters, from: string, to: string, source: string) =>
    invoke<AnalyticsOverview>("analytics_overview", { filter, from, to, source }),
  articles: (filter: AnalyticsFilters, sort: AnalyticsSort, offset: number) =>
    invoke<AnalyticsArticle[]>("analytics_list_articles", { filter, sort, offset }),
  publishedArticles: (accountId: string, offset: number, filter?: AnalyticsImportFilter) =>
    invoke<AnalyticsPublishedArticle[]>("analytics_published_articles", { accountId, offset, filter }),
  compare: (filter: AnalyticsFilters, ids: string[]) =>
    invoke<AnalyticsArticle[]>("analytics_compare_articles", { filter, ids }),
  topics: (filter: AnalyticsFilters) => invoke<AnalyticsTopic[]>("analytics_topic_performance", { filter }),
  accountTrends: (accountId: string, from?: string, to?: string) =>
    invoke<AnalyticsAccountDay[]>("analytics_account_trends", { accountId, from, to }),
  recordFollowers: (accountId: string, date: string, total: number, expected: number | null) =>
    invoke<void>("analytics_record_followers", { accountId, date, total, expected }),
  tasks: (publicationId: string, mode: string) =>
    invoke<AnalyticsCollectionTask[]>("analytics_collection_tasks", { publicationId, mode }),
  previewCollectionReport: (publicationId: string, path: string) =>
    invoke<AnalyticsCollectionReportPreview>("analytics_preview_collection_report", { publicationId, path }),
  confirmCollectionReport: (publicationId: string, path: string, preview: AnalyticsCollectionReportPreview) =>
    invoke<void>("analytics_confirm_collection_report", {
      publicationId, path, confirmation: preview.confirmation,
    }),
  conflicts: (accountId: string, offset: number) =>
    invoke<AnalyticsConflict[]>("analytics_list_conflicts", { accountId, offset }),
  resolve: (conflict: AnalyticsConflict, selectedCandidate: string) =>
    invoke<void>("analytics_resolve_conflict", { resolution: {
      publicationId: conflict.publicationId, key: conflict.key, metric: conflict.metric, revision: conflict.revision,
      selectedCandidate, expectedCandidate: conflict.selectedCandidate, expectedStatus: conflict.status,
    } }),
  async importDrop(file: File, accountId: string | null) {
    if (file.size > 8 * 1024 * 1024) throw new Error("报表超过 8 MiB");
    return invoke<AnalyticsImport>("analytics_import_drop", await file.arrayBuffer(), {
      headers: { "x-analytics-name": new URLSearchParams({ file: file.name }).toString(),
        ...(accountId ? { "x-analytics-account": accountId } : {}) },
    });
  },
};

export async function importPaths(paths: string[], accountId: string | null, progress: (job: AnalyticsImportJob) => void) {
  let jobId: string | undefined;
  let refresh: (() => void) | undefined;
  const unlisten = await listen<string>("analytics-import-progress", event => {
    if (event.payload === jobId) refresh?.();
  });
  try {
    jobId = await invoke("analytics_import_files", { paths, accountId });
    return await new Promise<AnalyticsImportJob>((resolve, reject) => {
      let reading = false;
      let dirty = true;
      refresh = () => {
        dirty = true;
        if (reading) return;
        reading = true;
        void (async () => {
          try {
            while (dirty) {
              dirty = false;
              const result = await invoke<AnalyticsImportJob>("analytics_import_status", { jobId });
              progress(result);
              if (result.finished) { resolve(result); return; }
            }
          } catch (error) { reject(error); }
          finally { reading = false; }
        })();
      };
      refresh();
    });
  } finally { unlisten(); }
}
