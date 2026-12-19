import { Channel, invoke } from "@tauri-apps/api/core";
import type { ThreadHistoryAdapter } from "@assistant-ui/react";
import type { AiContextScope } from "../../../packages/editor-react";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { openUrl, revealItemInDir } from "@tauri-apps/plugin-opener";
import type { SourceFragment } from "../../../packages/wechat-renderer";
import type { WebClipping } from "./editor/web-clipping";
import type {
  CanvasCardColor, CanvasEdge, CanvasGeometry, CanvasNode, CanvasNodeContent, CanvasPosition, CanvasViewport, Collection, CollectionCanvas,
  Category, CategoryIcon, CategoryPlacement, Entry, EntryFields, EntryFilter, EntryKind, EntryPage, Library, Revision, SaveMode, SaveResult, TimelineSelection, RecoveryCommit, RecoveryDraft, RecoverySummary,
  WechatPublicationDefaults, WechatRecommendationInput, WechatRecommendation, WechatCandidatePage, WechatRecommendationResult, WechatResolvedRecommendations,
  ImageProject, ImageScene, ImageCanvasAsset, PreparedImageRender, ImageRenderResult, ImageExportOptions,
} from "../../../packages/shared-types";

export interface ImageTarget { endpoint: string; region: string; bucket: string; prefix: string; publicBase: string }
export interface StorageStatus { directory: string; busy: boolean }
export type StorageStage = "wait" | "copy" | "verify" | "restart";
export interface AppInfo { name: string; version: string; platform: string; arch: string; updatesEnabled: boolean }
export interface AppUpdateStatus {
  phase: "idle" | "checking" | "current" | "available" | "downloading" | "ready" | "installing";
  version: string | null; downloaded: number; total: number | null; error: string | null;
}
export interface ImageSecret { accessKey: string; secretKey: string }
export interface ImageUploadOptions { filenameTemplate: string; quality: "original" | "high" | "standard" | "economy"; autoUpload: boolean }
export interface ActiveImageStorage extends ImageTarget { autoUpload: boolean }
export interface ExportImage { url: string; name: string }
export type BackupTarget = Omit<ImageTarget, "publicBase">;
export interface BackupSettings { target: BackupTarget | null; hasKey: boolean; currentWorkspace: string }
export interface BackupSnapshot { name: string; createdAt: number; bytes: number }
export type BackupStage = "snapshot" | "upload" | "download" | "validate";
export interface AssetRow {
  id: string; name: string; width: number | null; height: number | null; bytes: number | null;
  uploadStatus: "queued" | "running" | "retrying" | "completed" | "failed" | null;
  uploadError: string | null; cleanupError: string | null; publicUrl: string | null;
  preserveSource?: boolean;
  createdAt?: number;
  references?: string[];
}
export interface AssetIntegrityItem {
  id: string; name: string; state: "local" | "sync" | "hosted" | "missing" | "corrupt"; canRestore: boolean;
  references: { kind: "entry" | "collection"; id: string; title: string }[];
}
export interface AssetLibrary { items: AssetRow[]; target: ImageTarget | null; page: number; hasNext: boolean }
export interface ImageVersionFile {
  sha256: string; location?: "local" | "s3"; copyId?: string | null; assetId: string; renderId: string; projectId: string; name: string;
  createdAt: number; bytes: number; versions: number; reasons: string[];
  state: string | null; dueAt: number | null; expiresAt: number | null; error: string | null;
}
export interface ImageVersionStatus { revision: string; files: ImageVersionFile[]; reclaimableBytes: number }
export interface UploadProgress { completed: number; total: number }
export interface WechatImportJob {
  id: string; url: string; status: "queued" | "running" | "completed" | "partial" | "needs_attention" | "failed";
  entryId: string | null; error: string | null; pendingImages: number;
}
export type LinkImportResult = { kind: "wechat"; job: WechatImportJob } | {
  kind: "article"; article: { entryId: string; existing: boolean; deleted: boolean; unavailableImages: number };
};
export interface McpConfig { enabled: boolean; port: number; permission: "read" | "write" }
export type McpClient = "codex" | "claude" | "other";
export interface McpStatus { config: McpConfig; running: boolean; error: string | null; lastRead?: { client: string; at: number } | null }
export interface SyncBinding { url: string; instanceId: string; epoch: string; deviceId: string; paused: boolean; pauseReason?: string | null }
export interface SyncActivity {
  hasLocalContent: boolean;
  initialized: boolean;
  pending: boolean;
  incoming: boolean;
  issues: number;
  pendingCount?: number;
  rejectedCount?: number;
  blockingIssue?: { entityType: string; entityId: string; reason: string } | null;
  phase: "idle" | "connecting" | "downloading" | "merging" | "syncing" | "waiting_seed";
  error: { code: string; message: string } | null;
  lastExchangeAt: number | null;
}
export interface SyncDevice { deviceId: string; name: string; createdAt: number; revokedAt: number | null }
export interface SyncDevices { currentDeviceId: string; devices: SyncDevice[] }
export type SyncResolution = "cloud" | "local" | "copy";
export interface SyncApplied { changedEntries: string[]; changedCollections: string[]; changedImageProjects?: string[]; mergeArchive?: string; publicationDefaultsChanged?: boolean }
export interface SyncConflict {
  entityType: "entry" | "category" | "asset" | "collection" | "collection_node" | "collection_edge" | "wechat_publication_defaults" | "image_project" | "image_render";
  entityId: string;
  reason: string;
  local: { title?: string; name?: string; description?: string; contentMd?: string; label?: string;
    kind?: string; entryId?: string | null; assetId?: string | null; externalUrl?: string | null;
    collectionId?: string; sourceNodeId?: string; targetNodeId?: string;
    color?: string | null; customColor?: string | null; x?: number; y?: number; width?: number; height?: number; recommendationCount?: number; scene?: ImageScene } | null;
  remote: SyncConflict["local"];
  remoteDeleted: boolean;
  resolvable: boolean;
  canKeepLocal: boolean;
  remoteRevision: number | null;
  localGeneration: number | null;
  directoryDifference?: { localPath: string; remotePath: string; onlyDifference: boolean };
  contentNames?: Record<string, string>;
}
export type AiAgent = "codex" | "claude_code";
export type AiModelKind = "local" | "custom";
export type AiTarget = { kind: "agent"; id: AiAgent } | { kind: "model"; id: string };
export type AiSelection = { target: AiTarget; agentModel?: string };
export interface AiAgentModel { id: string; label: string }
export interface AiModelConfig { endpoint: string; model: string; timeoutSeconds: number }
export interface AiModel extends AiModelConfig { id: string; kind: AiModelKind; name: string }
export interface AiPreferences { enabled: boolean; defaultTarget: AiTarget | null; defaultAgentModel?: string }
export interface AiSettings {
  preferences: AiPreferences;
  models: AiModel[];
  agents: { id: AiAgent; installed: boolean }[];
}
export type AiOperation = "summary" | "titles" | "rewrite";
export type AiPropertyValues = Partial<Pick<EntryFields, "tags" | "summary" | "title">>;
export type AiPropertyField = keyof AiPropertyValues;
export interface AiTurn { user: string; assistant: string }
export type AiRequest = { id: string; title: string; text: string; prompt?: string } & Partial<AiSelection> & (
  { entryId: string; operation: AiOperation }
  | { entryId: string | null; operation: "chat"; prompt: string; history: AiTurn[];
    context?: { scope: AiContextScope; headingPath: string[] };
    properties?: { fields: AiPropertyField[]; tagSuggestions: string[] } }
);
export type AiResult = { candidates: string[]; description?: string } | { reply: string } | { properties: AiPropertyValues };
export type AiStreamEvent = { type: "started" } | { type: "delta"; text: string };
export type AiThread = { id: string; title: string; archived: boolean; updatedAt: number };
export type AiHistoryItem = Parameters<ThreadHistoryAdapter["append"]>[0];
export type AiProposalStatus = "pending" | "applied" | "rejected" | "conflicted";
type ClipboardContents = { kind: "text"; text: string }
  | { kind: "html"; html: string; text: string | null }
  | { kind: "images"; images: { id: string; name: string }[]; errors: string[] };

type WebPreviewBounds = CanvasGeometry & { clip: CanvasGeometry; layoutWidth: number };
export type CanvasPreviewKey = { collectionId: string; nodeId: string; url: string };
export type CanvasWebPage = { url: string; x: number; y: number };
type CanvasWebview = { action: "open"; url: string; session: number; bounds: WebPreviewBounds; zoom: number }
  | { action: "bounds"; bounds: WebPreviewBounds | null; zoom: number; resume: boolean; restoreScroll?: boolean }
  | { action: "cover"; rememberScroll?: boolean } | { action: "reveal" | "close" };

export const windowsTitleBar = /Win/.test(navigator.platform);
export const macTitleBar = /Mac/.test(navigator.platform);
export const nativeWindow = () => getCurrentWindow();

export const desktop = {
  appInfo: () => invoke<AppInfo>("app_info"),
  appUpdateStatus: () => invoke<AppUpdateStatus>("app_update_status"),
  appUpdateCheck: () => invoke<AppUpdateStatus>("app_update_check"),
  appUpdateDownload: () => invoke<AppUpdateStatus>("app_update_download"),
  appUpdateInstall: () => invoke<void>("app_update_install"),
  onAppUpdateChanged: (callback: (status: AppUpdateStatus) => void) =>
    listen<AppUpdateStatus>("app-update-changed", event => callback(event.payload)),
  setWindowBackground: (color: string) => getCurrentWebviewWindow().setBackgroundColor(color),
  openLink: (url: string) => openUrl(url),
  gpuAcceleration: (enabled?: boolean) => invoke<boolean>("gpu_acceleration", { enabled }),
  closeToTray: (enabled?: boolean) => invoke<boolean>("close_to_tray", { enabled }),
  library: (includeArticleCounts = false) => invoke<Library>("library", { includeArticleCounts }),
  entries: (filter: EntryFilter) => invoke<EntryPage>("entries", { filter }),
  entry: (id: string) => invoke<Entry>("get_entry", { id }),
  wechatPublicationDefaults: () => invoke<WechatPublicationDefaults>("wechat_publication_defaults"),
  wechatRecommendationAuthors: () => invoke<string[]>("wechat_recommendation_authors"),
  saveWechatPublicationDefaults: (expectedVersion: number, recommendationCount: number, recommendationAuthors: string[]) =>
    invoke<WechatPublicationDefaults>("save_wechat_publication_defaults", { expectedVersion, config: { schemaVersion: 1, recommendationCount, recommendationAuthors } }),
  wechatRecommendations: (input: WechatRecommendationInput) => invoke<WechatRecommendationResult>("wechat_recommendations", { input }),
  wechatCandidates: (input: WechatRecommendationInput, query: string, related: boolean, offset = 0) =>
    invoke<WechatCandidatePage>("wechat_recommendation_candidates", { input, query, related, offset }),
  resolveWechatRecommendations: (input: WechatRecommendationInput, items: WechatRecommendation[]) =>
    invoke<WechatResolvedRecommendations>("resolve_wechat_recommendations", { input, items }),
  collections: () => invoke<Collection[]>("list_collections"),
  saveCollection: (id: string | null, title: string, description: string) =>
    invoke<Collection>("save_collection", { id, title, description }),
  deleteCollection: (id: string) => invoke<void>("delete_collection", { id }),
  collectionCanvas: (collectionId: string) => invoke<CollectionCanvas>("get_collection_canvas", { collectionId }),
  canvasWebview: (preview: CanvasWebview) => invoke<boolean>("canvas_webview", { preview }),
  canvasWebviewPage: (session: number, restore?: CanvasWebPage) =>
    invoke<CanvasWebPage | null>("canvas_webview_page", { session, restore }),
  canvasWebviewSnapshot: (rememberScroll: boolean, cache?: CanvasPreviewKey) =>
    invoke<ArrayBuffer>("canvas_webview_snapshot", { rememberScroll, cache }),
  canvasPreviewCacheRead: (key: CanvasPreviewKey) => invoke<ArrayBuffer>("canvas_preview_cache_read", { key }),
  onCanvasWebState: (callback: (event: "loading" | "loaded" | "escape") => void, session: number) =>
    listen<{ session: number; event: "loading" | "loaded" | "escape" }>("canvas-web-state", ({ payload }) => {
      if (payload.session === session) callback(payload.event);
    }),
  onCanvasWebTitle: (callback: (session: number, title: string) => void) =>
    listen<{ session: number; title: string }>("canvas-web-title", ({ payload }) => callback(payload.session, payload.title)),
  createCollectionNode: (collectionId: string, content: CanvasNodeContent, position: CanvasPosition) =>
    invoke<CanvasNode>("create_collection_node", { collectionId, content, position }),
  updateCollectionNodeText: (nodeId: string, contentMd: string) =>
    invoke<void>("update_collection_node_text", { nodeId, contentMd }),
  updateCollectionNodeColor: (nodeId: string, color: CanvasCardColor | null) =>
    invoke<void>("update_collection_node_color", { nodeId, color }),
  updateCollectionNodeGeometry: (updates: (CanvasGeometry & { nodeId: string })[]) =>
    invoke<void>("update_collection_node_geometry", { updates }),
  deleteCollectionNode: (nodeId: string) => invoke<void>("delete_collection_node", { nodeId }),
  convertCollectionText: (nodeId: string) => invoke<CanvasNode>("convert_collection_text", { nodeId }),
  createCollectionEdge: (collectionId: string, sourceNodeId: string, targetNodeId: string, label: string) =>
    invoke<CanvasEdge>("create_collection_edge", { collectionId, sourceNodeId, targetNodeId, label }),
  updateCollectionEdge: (edgeId: string, label: string) => invoke<void>("update_collection_edge", { edgeId, label }),
  deleteCollectionEdge: (edgeId: string) => invoke<void>("delete_collection_edge", { edgeId }),
  saveCollectionViewport: (collectionId: string, viewport: CanvasViewport) =>
    invoke<void>("save_collection_viewport", { collectionId, viewport }),
  entryCollections: (entryId: string) => invoke<Collection[]>("list_entry_collections", { entryId }),
  create: (kind: EntryKind, fields?: EntryFields, sourceEntryId?: string) => invoke<Entry>("create_entry", { kind, fields, sourceEntryId }),
  save: (id: string, expectedVersion: number, fields: EntryFields, mode: SaveMode, recovery?: RecoveryCommit) =>
    invoke<SaveResult>("save_entry", { id, expectedVersion, fields, mode, recovery }),
  assetIntegrity: () => invoke<AssetIntegrityItem[]>("asset_integrity"),
  imageVersionStatus: () => invoke<ImageVersionStatus>("image_version_status"),
  imageVersionKeep: (assetId: string) => invoke<void>("image_version_keep", { assetId }),
  imageVersionRestore: (assetId: string) => invoke<void>("image_version_restore", { assetId }),
  assetRecoverOriginal: (id: string) => invoke<void>("asset_recover_original", { id }),
  recoveryPut: (draft: RecoveryDraft) => invoke<void>("editor_recovery_put", { draft }),
  recoveryList: () => invoke<RecoverySummary[]>("editor_recovery_list"),
  recoveryGet: (entryId: string, sessionId: string) => invoke<EntryFields>("editor_recovery_get", { entryId, sessionId }),
  recoveryDiscard: (entryId: string, sessionId: string, localRevision: number) => invoke<void>("editor_recovery_discard", { entryId, sessionId, localRevision }),
  recoveryRestore: (entryId: string, sessionId: string, localRevision: number, copy: boolean) => invoke<Entry>("editor_recovery_restore", { entryId, sessionId, localRevision, copy }),
  setDeleted: (id: string, expectedVersion: number, deleted: boolean) => invoke<Entry>("set_deleted", { id, expectedVersion, deleted }),
  emptyTrash: () => invoke<string[]>("empty_trash"),
  trashRetention: (days?: number) => invoke<number>("trash_retention", { days }),
  onTrashEmptied: (callback: (ids: string[]) => void) => listen<string[]>("trash-emptied", event => callback(event.payload)),
  saveCategory: (id: string | null, parentId: string | null, name: string, icon: CategoryIcon, iconColor: CanvasCardColor | null) =>
    invoke<Category>("save_category", { id, parentId, name, icon, appearance: { iconColor } }),
  deleteCategory: (id: string, mode: "promote" | "trash") => invoke<{ id: string; categoryId: string | null; version: number }[]>("delete_category", { id, mode }),
  moveCategory: (id: string, up: boolean) => invoke<void>("move_category", { id, up }),
  reorderCategory: (id: string, anchor: string, placement: CategoryPlacement) =>
    invoke<void>("reorder_category", { id, anchor, placement }),
  reorderEntry: (id: string, anchor: string, placement: CategoryPlacement) =>
    invoke<void>("reorder_entry", { id, anchor, placement }),
  setEntryPinned: (id: string, pinned: boolean, timelineScope?: TimelineSelection) =>
    invoke<void>("set_entry_pinned", { id, pinned, timelineScope }),
  revisions: (id: string) => invoke<Revision[]>("revisions", { id }),
  exportMarkdown: (id: string) => invoke<string | null>("export_markdown", { id }),
  revealFile: (path: string) => revealItemInDir(path),
  copyText: (text: string) => invoke<void>("clipboard_write", { text }),
  readClipboard: (acceptImages: boolean, acceptHtml = false) =>
    invoke<ClipboardContents | null>("clipboard_read", { acceptImages, acceptHtml }),
  copyHtml: (html: string, text: string) => invoke<void>("clipboard_write_html", { html, text }),
  importLink: (url: string, categoryId: string | null, downloadImages: boolean) =>
    invoke<LinkImportResult>("import_link", { url, categoryId, downloadImages }),
  importClipping: (clipping: Omit<WebClipping, "unavailableAttachments">, categoryId: string | null, downloadImages: boolean) =>
    invoke<Extract<LinkImportResult, { kind: "article" }>["article"]>("import_clipping", { clipping, categoryId, downloadImages }),
  importMarkdown: (categoryId: string | null) => invoke<{ entry: Entry; unavailableImages: number } | null>("import_markdown", { categoryId }),
  importDocument: async (file: File, categoryId: string | null) => {
    if (file.size > 8 * 1024 * 1024) throw new Error("单个文档不能超过 8 MB");
    return invoke<{ entry: Entry; unavailableImages: number }>("import_document", await file.arrayBuffer(), {
      headers: { "x-document-metadata": encodeURIComponent(JSON.stringify({ name: file.name, categoryId })) },
    });
  },
  retryWechatImages: (entry: string) => invoke<WechatImportJob>("wechat_retry_images", { entry }),
  wechatGraphics: (markdown: string) => invoke<SourceFragment[]>("wechat_graphics", { markdown }),
  mcpStatus: () => invoke<McpStatus>("mcp_status"),
  syncStatus: () => invoke<SyncBinding | null>("sync_status"),
  syncChangeUrl: (url: string) => invoke<SyncBinding>("sync_change_url", { url }),
  syncDefaultDeviceName: () => invoke<string | null>("sync_default_device_name"),
  syncConnect: (url: string, name: string, accessKey?: string) =>
    invoke<SyncBinding>("sync_connect", { url, name, accessKey }),
  syncRecover: (url: string, name: string, recoveryKey: string) =>
    invoke<SyncBinding>("sync_recover", { url, name, recoveryKey }),
  syncReauthorize: (url: string, name: string, accessKey: string) =>
    invoke<SyncBinding>("sync_reauthorize", { url, name, accessKey }),
  syncConnectionInfo: () => invoke<{ url: string; accessKey: string }>("sync_connection_info"),
  syncDevices: () => invoke<SyncDevices>("sync_devices"),
  syncCreateAccessKey: () => invoke<string>("sync_create_access_key"),
  syncCreateRecoveryKey: () => invoke<string>("sync_create_recovery_key"),
  syncRevokeDevice: (deviceId: string) => invoke<void>("sync_revoke_device", { deviceId }),
  syncGenerateSecret: () => invoke<string>("sync_generate_secret"),
  syncRun: () => invoke<void>("sync_run"),
  syncWake: (source?: "foreground" | "immediate") => invoke<void>("sync_wake", { source }),
  syncActivity: () => invoke<SyncActivity | null>("sync_activity"),
  onSyncStatusChanged: (callback: () => void) => listen("sync-status-changed", callback),
  syncPrepareApply: (automatic: boolean) => invoke<boolean>("sync_prepare_apply", { automatic }),
  syncApply: () => invoke<SyncApplied>("sync_apply"),
  syncRebuildStage: () => invoke<void>("sync_rebuild_stage"),
  syncRebuildApply: () => invoke<SyncApplied & { recoveryArchive: string }>("sync_rebuild_apply"),
  syncConflicts: () => invoke<SyncConflict[]>("sync_conflicts"),
  syncResolve: (entityType: SyncConflict["entityType"], entityId: string, choice: SyncResolution, remoteRevision: number, localGeneration: number) =>
    invoke<SyncApplied>("sync_resolve", { entityType, entityId, choice, remoteRevision, localGeneration }),
  onMcpStatusChanged: (callback: () => void) => listen("mcp-status-changed", callback),
  saveMcp: (config: McpConfig) => invoke<McpStatus>("mcp_save", { config }),
  copyMcpConfig: (client: McpClient) => invoke<void>("mcp_copy_config", { client }),
  resetMcpToken: () => invoke<void>("mcp_reset_token"),
  onWorkspaceChanged: (callback: () => void) => listen("workspace-changed", callback),
  reviewSettings: () => invoke<ReviewSettings>("review_settings"),
  saveReviewSettings: (enabled: boolean, apiKey?: string) => invoke<ReviewSettings>("review_save_settings", { enabled, apiKey }),
  reviewCheck: (text: string, projectionVersion: number, force = false, context?: { entryId: string; title: string; scope: "document" | "selection" }) => invoke<ReviewResult>("review_check", { checkerId: "zhuque_text", text, projectionVersion, force, context }),
  reviewTestConnection: (apiKey?: string) => invoke<ReviewResult>("review_test_connection", { apiKey }),
  reviewUsage: () => invoke<ReviewUsage>("review_usage"),
  reviewClearCache: (entryId?: string) => invoke<void>("review_clear_cache", { entryId }),
  reviewCacheList: (entryId: string) => invoke<ReviewCacheEntry[]>("review_cache_list", { entryId }),
  reviewCacheDelete: (entryId: string, id: string) => invoke<void>("review_cache_delete", { entryId, id }),
  aiSettings: () => invoke<AiSettings>("ai_settings"),
  aiAgentVersions: () => invoke<[AiAgent, string | null][]>("ai_agent_versions"),
  aiAgentModels: () => invoke<[AiAgent, AiAgentModel[]][]>("ai_agent_models"),
  saveAiPreferences: (preferences: AiPreferences) => invoke<AiSettings>("ai_save_preferences", { preferences }),
  aiModelHasKey: (id: string) => invoke<boolean>("ai_model_has_key", { id }),
  saveAiModel: (id: string | null, kind: AiModelKind, name: string, config: AiModelConfig, apiKey?: string) =>
    invoke<AiSettings>("ai_save_model", { id, kind, name, config, apiKey }),
  deleteAiModel: (id: string) => invoke<AiSettings>("ai_delete_model", { id }),
  testAiTarget: (target: AiTarget) => invoke<void>("ai_test_target", { probe: { kind: "saved", target } }),
  testAiModel: (modelKind: AiModelKind, id: string | null, config: AiModelConfig, apiKey?: string) =>
    invoke<void>("ai_test_target", { probe: { kind: "draft", modelKind, id, config, apiKey } }),
  aiChatStream: (threadId: string, request: AiRequest, onEvent: (event: AiStreamEvent) => void) =>
    invoke<AiResult>("ai_chat_stream", { threadId, request, channel: new Channel(onEvent) }),
  aiCancel: (id: string) => invoke<void>("ai_cancel", { id }),
  aiThreads: (entryId: string | null) => invoke<AiThread[]>("ai_threads_list", { entryId }),
  aiThread: (entryId: string | null, threadId: string) => invoke<AiThread>("ai_thread_get", { entryId, threadId }),
  aiCreateThread: (entryId: string | null) => invoke<string>("ai_thread_create", { entryId }),
  aiUpdateThread: (threadId: string, change: { title?: string; archived?: boolean }) =>
    invoke<void>("ai_thread_update", { threadId, ...change }),
  aiDeleteThread: (threadId: string) => invoke<void>("ai_thread_delete", { threadId }),
  aiMessages: (threadId: string) => invoke<AiHistoryItem[]>("ai_messages_list", { threadId }),
  aiSaveMessage: (threadId: string, { parentId, message }: AiHistoryItem) =>
    invoke<void>("ai_message_save", { threadId, item: { parentId, message } }),
  aiProposalStatus: (proposalId: string, status: Exclude<AiProposalStatus, "pending">) =>
    invoke<void>("ai_proposal_status", { proposalId, status }),
  backupSettings: () => invoke<BackupSettings>("backup_settings"),
  storageStatus: () => invoke<StorageStatus>("storage_status"),
  chooseStorageDirectory: () => invoke<string | null>("storage_choose_directory"),
  commitStorageMigration: (directory: string) => invoke<void>("storage_commit_migration", { directory }),
  onStorageProgress: (callback: (stage: StorageStage) => void) => listen<StorageStage>("storage-progress", event => callback(event.payload)),
  configureBackup: (target: BackupTarget, secret?: ImageSecret) => invoke<void>("backup_configure", { target, secret }),
  backupUseImageStorage: () => invoke<void>("backup_use_image_storage"),
  exportWorkspace: (preferences: Record<string, unknown>) => invoke<string | null>("backup_export_workspace", { preferences }),
  importWorkspace: () => invoke<string | null>("backup_import_workspace"),
  takeMigratedPreferences: () => invoke<Record<string, unknown> | null>("backup_take_preferences"),
  backupWorkspaces: () => invoke<string[]>("backup_workspaces"),
  backupList: (workspace: string) => invoke<BackupSnapshot[]>("backup_list", { workspace }),
  createBackup: () => invoke<{ backup: BackupSnapshot; warning: string | null }>("backup_create"),
  prepareRestore: (workspace: string, name: string) => invoke<string>("backup_prepare_restore", { workspace, name }),
  discardRestore: (ticket: string) => invoke<void>("backup_discard_restore", { ticket }),
  commitRestore: (ticket: string) => invoke<void>("backup_commit_restore", { ticket }),
  restoreNotice: () => invoke<{ failed: boolean; message: string } | null>("backup_restore_notice"),
  onBackupProgress: (callback: (stage: BackupStage) => void) => listen<BackupStage>("backup-progress", event => callback(event.payload)),
  deriveImage: (kind: string, source: string, bytes: Uint8Array) => invoke<string>("asset_derive", { kind, source, png: Array.from(bytes) }),
  assetInfo: (url: string) => invoke<{ id: string; name: string } | null>("asset_info", { url }),
  publicImage: (url: string) => invoke<string>("asset_public", { url }),
  hostImage: (url: string, target: ImageTarget) => invoke<string>("asset_host_image", { url, target }),
  imageUploadProgress: (markdown: string) => invoke<UploadProgress | null>("asset_upload_progress", { markdown }),
  copyImage: (url: string) => invoke<void>("asset_copy_image", { url }),
  saveImage: (url: string) => invoke<boolean>("asset_save_image", { url }),
  exportWechatHtml: (html: string, images: ExportImage[]) => invoke<boolean>("wechat_export_html", { html, images }),
  onExit: (callback: () => void) => listen("workspace-exit-requested", callback),
  onHistory: (callback: (action: "undo" | "redo") => void) => listen<"undo" | "redo">("workspace-history-requested", event => callback(event.payload)),
  onHideRequested: (callback: () => void) => listen("app-hide-requested", callback),
  confirmHide: () => invoke<void>("app_hide_confirm"),
  cancelHide: () => invoke<void>("app_hide_cancel"),
  beginExit: () => invoke<void>("begin_exit"),
  cancelExit: () => invoke<void>("cancel_exit"),
  finishExit: () => invoke<void>("finish_exit"),
  cancelCleanup: () => invoke<void>("cancel_asset_cleanup"),
  assetLibrary: (page = 0, query = "") => invoke<AssetLibrary>("asset_library", { page, query }),
  assetDetail: (id: string) => invoke<AssetRow | null>("asset_detail", { id }),
  async onAssetsChanged(callback: (change?: "upload" | "storage") => void) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let pending: "upload" | "storage" | undefined;
    const remove = await listen<"upload" | "storage" | null>("assets-changed", ({ payload }) => {
      if (payload === "storage" || pending === "storage") pending = "storage";
      else if (!payload || timer === undefined) pending = payload ?? undefined;
      if (timer !== undefined) return;
      timer = setTimeout(() => {
        timer = undefined;
        const change = pending;
        pending = undefined;
        callback(change);
      }, 60);
    });
    return () => { clearTimeout(timer); remove(); };
  },
  assetImport: async (file: File, origin: "attachment" | "library" = "attachment") => {
    if (file.size > 20 * 1024 * 1024) throw new Error("单张图片不能超过 20 MB");
    return invoke<string>("asset_import", await file.arrayBuffer(), {
      headers: { "x-asset-name": encodeURIComponent(file.name), "x-asset-origin": origin },
    });
  },
  assetRead: (url: string, retry = false) => invoke<ArrayBuffer>("asset_read", { url, retry }),
  imageProjectOpen: (entryId: string, src: string) => invoke<ImageProject>("image_project_open", { entryId, src }),
  imageCanvasRead: (url: string) => invoke<ArrayBuffer>("image_canvas_read", { url }),
  imageCanvasInfo: (url: string) => invoke<ImageCanvasAsset>("image_canvas_info", { url }),
  imageProjectSave: (id: string, expectedVersion: number, scene: ImageScene) =>
    invoke<{ version: number }>("image_project_save", { id, expectedVersion, scene }),
  imageCanvasImport: async (file: File) => {
    if (file.size > 20 * 1024 * 1024) throw new Error("单张图片不能超过 20 MB");
    return invoke<ImageCanvasAsset>("image_canvas_import", await file.arrayBuffer(), {
      headers: { "x-asset-name": encodeURIComponent(file.name) },
    });
  },
  imageRenderPrepare: (projectId: string, version: number, renderId: string, options: ImageExportOptions, bytes: Uint8Array) =>
    invoke<PreparedImageRender>("image_render_prepare", bytes, { headers: {
      "x-project-id": projectId, "x-project-version": String(version), "x-render-id": renderId,
      "x-export-options": encodeURIComponent(JSON.stringify(options)),
    } }),
  imageRenderCommit: (renderId: string, entry?: { id: string; expectedVersion: number; fields: EntryFields; recovery?: RecoveryCommit }) =>
    invoke<ImageRenderResult>("image_render_commit", { renderId, entry }),
  assetThumbnail: (id: string) => invoke<ArrayBuffer>("asset_thumbnail", { id }),
  localizeImage: (url: string) => invoke<string>("asset_localize_image", { url }),
  assetUpload: (id: string) => invoke<void>("asset_upload", { id }),
  assetExport: (id: string) => invoke<string | null>("asset_export", { id }),
  imageStorageSave: (target: ImageTarget | null, secret?: ImageSecret, options?: ImageUploadOptions) => invoke<void>("image_storage_save", { target, secret, options }),
  imageStorageSettings: () => invoke<{ target: ImageTarget | null; enabled: boolean; secret: ImageSecret | null; options: ImageUploadOptions }>("image_storage_settings"),
  imageStorageTarget: () => invoke<ActiveImageStorage | null>("image_storage_target"),
  imageStorageTest: (target: ImageTarget, secret?: ImageSecret) => invoke<void>("image_storage_test", { target, secret }),
};

export function errorMessage(error: unknown): string {
  if (typeof error === "object" && error !== null && "message" in error) return String(error.message);
  return String(error);
}
export type ReviewSettings = { enabled: boolean; hasKey: boolean; revision: number; maxTextBytes: number };
export type ReviewUsage = { month: string; knownTokens: number; unknownCalls: number; successfulCalls: number; cacheHits: number };
export type ReviewResult = {
  checkerId: "zhuque_text"; contentHash: string; projectionVersion: number; checkedAt: number;
  cacheHit: boolean; chargedTokens: number | null; cached: boolean; persistenceError: string | null; settingsRevision: number;
  summary: { humanRatio: number; aiRatio: number; suspectedRatio: number; ratioConfidence: number; softmaxConfidence: number };
  findings: { id: string; category: "ai_generated" | "ai_suspected"; range: { from: number; to: number } | null; confidence: number }[];
};
export type ReviewCacheEntry = {
  id: string; title: string; scope: "document" | "selection"; checkedAt: number; summary: ReviewResult["summary"];
};
