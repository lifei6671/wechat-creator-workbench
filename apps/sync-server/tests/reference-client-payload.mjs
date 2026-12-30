// Previous client payload contract, retained as an independent cross-language test oracle.
import { validateImagePayload } from "./reference-image-canvas.mjs";
import { declarations } from "../dist/client-planning.js";
export const KiB = 1024;
export const PROTOCOL_VERSION = 4;
export const MiB = 1024 * KiB;
export const MAX_PUSH_BYTES = MiB;
export const MAX_BLOB_BYTES = 25 * MiB;
export const MAX_PAGE_BYTES = 2 * MiB;
export const MAX_MUTATIONS = 256;
const utf8 = new TextEncoder();
const identifier = /^[a-zA-Z0-9_-]{1,128}$/;
export const hashPattern = /^[a-f0-9]{64}$/;
export class SyncError extends Error {
    status;
    code;
    reason;
    field;
    constructor(status, code, reason, field) {
        super(code);
        this.status = status;
        this.code = code;
        this.reason = reason;
        this.field = field;
    }
}
export function invalid(code = "invalid_request", field) {
    throw new SyncError(400, code, undefined, field);
}
export function record(value) {
    if (typeof value !== "object" || value === null || Array.isArray(value))
        invalid();
    return value;
}
export function id(value) {
    if (typeof value !== "string" || !identifier.test(value))
        invalid("invalid_id");
    return value;
}
export function text(value, max) {
    if (typeof value !== "string" || value.trim().length === 0 || value.includes("\0") || value !== value.trim() || value.length > max)
        invalid();
    return value;
}
export function integer(value) {
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
        invalid("invalid_integer");
    return value;
}
export function queryInteger(value, fallback) {
    if (value === undefined)
        return fallback;
    if (!/^\d+$/.test(value))
        invalid("invalid_integer");
    return integer(Number(value));
}
export function entityType(value) {
    if (value !== "asset" && value !== "category" && value !== "entry" && value !== "collection"
        && value !== "collection_node" && value !== "collection_edge" && value !== "wechat_publication_defaults"
        && value !== "image_project" && value !== "image_render")
        invalid("unsupported_entity");
    return value;
}
export async function sha256(value) {
    const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", utf8.encode(value)));
    return hex(bytes);
}
function hex(bytes) {
    return Array.from(bytes, (value) => value.toString(16).padStart(2, "0")).join("");
}
export function token() {
    return hex(crypto.getRandomValues(new Uint8Array(32)));
}
export function equalDigest(left, right) {
    let difference = 0;
    for (let index = 0; index < 64; index++)
        difference |= left.charCodeAt(index) ^ right.charCodeAt(index);
    return difference === 0;
}
function mutation(value, validatePayload) {
    const input = record(value);
    const type = entityType(input.entityType);
    const entityId = id(input.entityId);
    const baseRevision = integer(input.baseRevision);
    const operation = input.operation;
    if (type === "wechat_publication_defaults" && (entityId !== "default" || operation !== "upsert"))
        invalid("invalid_publication_defaults");
    if (operation !== "upsert" && !(operation === "delete" && type !== "asset" && type !== "image_render")
        && !(operation === "restore" && type === "entry")) {
        invalid("invalid_operation");
    }
    const payload = operation === "delete" && (type !== "entry" || input.payload == null)
        ? null : record(input.payload);
    // Receipt lookup must still identify operations accepted before validation
    // tightened, without making those payloads eligible for a new write.
    if (!validatePayload)
        return { entityType: type, entityId, baseRevision, operation, payload };
    if (payload && type === "wechat_publication_defaults") {
        if (payload.schemaVersion !== 1 || !Number.isInteger(payload.recommendationCount)
            || Number(payload.recommendationCount) < 1 || Number(payload.recommendationCount) > 0xffffffff)
            invalid("invalid_publication_defaults");
        integer(payload.updatedAt);
        if (payload.recommendationAuthors !== undefined && (!Array.isArray(payload.recommendationAuthors)
            || payload.recommendationAuthors.some(author => typeof author !== "string" || !author.trim() || author !== author.trim())
            || new Set(payload.recommendationAuthors).size !== payload.recommendationAuthors.length))
            invalid("invalid_publication_defaults");
        if (Object.keys(payload).some(key => !["schemaVersion", "recommendationCount", "recommendationAuthors", "updatedAt"].includes(key)))
            invalid("invalid_publication_defaults");
    }
    if (payload && type === "category") {
        text(payload.name, 256);
        if (payload.parentId != null)
            id(payload.parentId);
        if (payload.iconColor != null && (typeof payload.iconColor !== "string"
            || !/^(red|orange|amber|green|blue|violet|#[a-fA-F0-9]{6})$/.test(payload.iconColor)))
            invalid("invalid_category_field", "iconColor");
    }
    if (payload && type === "entry") {
        const kind = payload.kind;
        if (kind !== "article" && kind !== "idea" && kind !== "reference")
            invalid("invalid_entry_kind");
        if (typeof payload.title !== "string")
            invalid("invalid_entry_title");
        entryFields(payload, kind);
        if (payload.categoryId != null)
            id(payload.categoryId);
        if (payload.coverAssetId != null)
            id(payload.coverAssetId);
        if (payload.wechatPublication != null)
            publication(payload.wechatPublication);
        for (const references of [payload.sourceEntryIds, payload.assetIds]) {
            if (references === undefined)
                continue;
            if (!Array.isArray(references))
                invalid("invalid_references");
            references.forEach(id);
            if (new Set(references).size !== references.length)
                invalid("invalid_references");
        }
        markdown(payload, "invalid_entry_content");
    }
    if (payload && type === "asset") {
        if (typeof payload.name !== "string")
            invalid("invalid_asset", "name");
        if (typeof payload.kind !== "string" || !["original", "derived"].includes(payload.kind))
            invalid("invalid_asset", "kind");
        for (const field of ["bytes", "width", "height"]) {
            if (payload[field] != null && !Number.isSafeInteger(payload[field]))
                invalid("invalid_asset_field", field);
        }
        if (payload.createdAt !== undefined && !Number.isSafeInteger(payload.createdAt))
            invalid("invalid_asset_field", "createdAt");
        if (payload.sourceKey != null && typeof payload.sourceKey !== "string")
            invalid("invalid_asset_field", "sourceKey");
        if (payload.mimeType != null && typeof payload.mimeType !== "string")
            invalid("invalid_asset_field", "mimeType");
        if (payload.retainOnExit !== undefined && typeof payload.retainOnExit !== "boolean")
            invalid("invalid_asset_field", "retainOnExit");
        if (payload.sha256 !== null) {
            if (typeof payload.sha256 !== "string" || !hashPattern.test(payload.sha256) ||
                integer(payload.bytes) > MAX_BLOB_BYTES ||
                !["image/png", "image/jpeg", "image/gif", "image/webp", "image/svg+xml"].includes(String(payload.mimeType))) {
                invalid("invalid_asset_blob");
            }
        }
    }
    if (payload && type === "collection") {
        if (typeof payload.title !== "string" || !payload.title.trim() || typeof payload.description !== "string")
            invalid("invalid_collection");
        integer(payload.createdAt);
        integer(payload.updatedAt);
        // Viewport values are device preferences and never belong in the cloud snapshot.
        if (["viewport", "viewportX", "viewportY", "viewportZoom"].some(key => key in payload))
            invalid("invalid_collection");
    }
    if (payload && type === "collection_node")
        canvasNode(payload);
    if (payload && (type === "image_project" || type === "image_render"))
        validateImagePayload(type, payload);
    if (payload && type === "collection_edge") {
        id(payload.collectionId);
        if (id(payload.sourceNodeId) === id(payload.targetNodeId) || typeof payload.label !== "string" ||
            [...payload.label].length > 120 || /[\r\n]/.test(payload.label))
            invalid("invalid_canvas_edge");
        integer(payload.createdAt);
    }
    if (utf8.encode(JSON.stringify(payload)).byteLength > 512 * KiB)
        throw new SyncError(413, "entity_too_large");
    return { entityType: type, entityId, baseRevision, operation, payload };
}
function httpUrl(value, code, field) {
    if (typeof value !== "string" || !URL.canParse(value.trim()))
        invalid(code, field);
    const url = new URL(value.trim());
    if (!["http:", "https:"].includes(url.protocol) || !url.hostname || url.username || url.password)
        invalid(code, field);
}
function entryFields(payload, kind) {
    const statuses = kind === "article" ? ["draft", "ready", "published", "archived"]
        : kind === "idea" ? ["inbox", "planned", "used", "archived"] : ["unread", "reviewed", "used", "archived"];
    if (payload.status !== undefined && (typeof payload.status !== "string" || !statuses.includes(payload.status)))
        invalid("invalid_entry_status", "status");
    for (const field of ["summary", "publishedUrl"]) {
        if (payload[field] !== undefined && typeof payload[field] !== "string")
            invalid("invalid_entry_field", field);
    }
    if (payload.themeId != null && typeof payload.themeId !== "string")
        invalid("invalid_entry_field", "themeId");
    if (payload.tags !== undefined && (!Array.isArray(payload.tags) || payload.tags.some(tag => typeof tag !== "string")))
        invalid("invalid_entry_field", "tags");
    if (payload.publishedAt != null && !Number.isSafeInteger(payload.publishedAt))
        invalid("invalid_entry_field", "publishedAt");
    if (typeof payload.publishedUrl === "string" && payload.publishedUrl.trim())
        httpUrl(payload.publishedUrl, "invalid_entry_url", "publishedUrl");
    if (payload.source != null) {
        const source = record(payload.source);
        httpUrl(source.url, "invalid_entry_url", "source.url");
        for (const field of ["author", "accountName"]) {
            if (source[field] !== undefined && typeof source[field] !== "string")
                invalid("invalid_entry_field", `source.${field}`);
        }
        for (const field of ["originalPublishedAt", "importedAt"]) {
            if (source[field] != null && !Number.isSafeInteger(source[field]))
                invalid("invalid_entry_field", `source.${field}`);
        }
    }
    if (payload.publicationPlatforms != null) {
        if (!Array.isArray(payload.publicationPlatforms))
            invalid("invalid_entry_field", "publicationPlatforms");
        const names = new Set();
        for (const [index, value] of payload.publicationPlatforms.entries()) {
            const item = record(value), field = `publicationPlatforms[${index}]`;
            if (typeof item.platform !== "string" || !item.platform.trim() || names.has(item.platform.trim().toLowerCase()))
                invalid("invalid_entry_field", `${field}.platform`);
            names.add(item.platform.trim().toLowerCase());
            if (typeof item.url !== "string")
                invalid("invalid_entry_field", `${field}.url`);
            if (item.url.trim())
                httpUrl(item.url, "invalid_entry_url", `${field}.url`);
        }
    }
    if (payload.customProperties != null) {
        if (!Array.isArray(payload.customProperties))
            invalid("invalid_entry_field", "customProperties");
        const names = new Set();
        for (const [index, value] of payload.customProperties.entries()) {
            const item = record(value), field = `customProperties[${index}]`;
            if (typeof item.key !== "string" || !item.key.trim() || names.has(item.key.trim().toLowerCase()))
                invalid("invalid_entry_field", `${field}.key`);
            names.add(item.key.trim().toLowerCase());
            if (item.kind === "tags") {
                if (!Array.isArray(item.value) || item.value.some(tag => typeof tag !== "string"))
                    invalid("invalid_entry_field", `${field}.value`);
            }
            else if (item.kind === "text" || item.kind === "date") {
                if (typeof item.value !== "string")
                    invalid("invalid_entry_field", `${field}.value`);
                if (item.kind === "date" && item.value) {
                    const parts = /^\p{White_Space}*([+-]\d+|\d{1,4})-\p{White_Space}*(\d{1,2})-\p{White_Space}*(\d{1,2})$/u.exec(item.value);
                    if (!parts)
                        invalid("invalid_entry_field", `${field}.value`);
                    const date = new Date(0), year = Number(parts[1]), month = Number(parts[2]), day = Number(parts[3]);
                    date.setUTCFullYear(year, month - 1, day);
                    if (year < -262143 || year > 262142 || date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day)
                        invalid("invalid_entry_field", `${field}.value`);
                }
            }
            else
                invalid("invalid_entry_field", `${field}.kind`);
        }
    }
}
function publication(value) {
    const config = record(value);
    const recommendations = record(config.recommendations);
    if (config.schemaVersion !== 1 || typeof recommendations.enabled !== "boolean"
        || (recommendations.mode !== "auto" && recommendations.mode !== "manual") || !Array.isArray(recommendations.items))
        invalid("invalid_publication");
    if (recommendations.countOverride != null && (!Number.isInteger(recommendations.countOverride)
        || Number(recommendations.countOverride) < 1 || Number(recommendations.countOverride) > 0xffffffff))
        invalid("invalid_publication");
    if (recommendations.inputFingerprint != null && (typeof recommendations.inputFingerprint !== "string"
        || !hashPattern.test(recommendations.inputFingerprint)))
        invalid("invalid_publication");
    const ids = new Set();
    const urls = new Set();
    for (const value of recommendations.items) {
        const item = record(value);
        const entryId = id(item.entryId);
        if (typeof item.title !== "string" || !item.title.trim() || typeof item.url !== "string" || !URL.canParse(item.url))
            invalid("invalid_publication");
        const url = new URL(item.url);
        if (!["http:", "https:"].includes(url.protocol) || url.host !== "mp.weixin.qq.com" || url.username || url.password)
            invalid("invalid_publication");
        let canonical;
        if (/^\/s\/[^/]+$/.test(url.pathname))
            canonical = url.pathname;
        else if (url.pathname === "/s" && ["__biz", "mid", "idx"].every(key => url.searchParams.get(key))) {
            canonical = JSON.stringify(["__biz", "mid", "idx"].map(key => url.searchParams.get(key)));
        }
        else
            invalid("invalid_publication");
        if (ids.has(entryId) || urls.has(canonical))
            invalid("duplicate_publication");
        ids.add(entryId);
        urls.add(canonical);
        if (Object.keys(item).some(key => !["entryId", "title", "url"].includes(key)))
            invalid("invalid_publication");
    }
    if (Object.keys(config).some(key => !["schemaVersion", "recommendations"].includes(key))
        || Object.keys(recommendations).some(key => !["enabled", "mode", "countOverride", "inputFingerprint", "items"].includes(key))
        || utf8.encode(JSON.stringify(config)).byteLength > 256 * KiB)
        invalid("invalid_publication");
}
function markdown(payload, invalidContent) {
    if (payload.contentBlobHash === undefined) {
        if (payload.contentBlobSize !== undefined)
            invalid("invalid_content_blob", "contentBlobSize");
        if (typeof payload.contentMd !== "string")
            invalid(invalidContent);
        if (utf8.encode(payload.contentMd).byteLength >= 64 * KiB)
            throw new SyncError(413, "content_requires_blob");
    }
    else if (typeof payload.contentBlobHash !== "string" || !hashPattern.test(payload.contentBlobHash) ||
        payload.contentMd !== undefined || integer(payload.contentBlobSize) > MAX_BLOB_BYTES) {
        invalid("invalid_content_blob");
    }
}
function canvasNode(payload) {
    id(payload.collectionId);
    integer(payload.createdAt);
    integer(payload.updatedAt);
    if (typeof payload.x !== "number" || !Number.isFinite(payload.x) || typeof payload.y !== "number" || !Number.isFinite(payload.y) ||
        typeof payload.width !== "number" || !(payload.width >= 1 && payload.width <= 1200) ||
        typeof payload.height !== "number" || !(payload.height >= 1 && payload.height <= 1000))
        invalid("invalid_canvas_geometry");
    if (payload.color != null && (typeof payload.color !== "string" || !["red", "orange", "amber", "green", "blue", "violet"].includes(payload.color)))
        invalid("invalid_canvas_color");
    if (payload.customColor != null && (typeof payload.customColor !== "string" || !/^#[a-fA-F0-9]{6}$/.test(payload.customColor)))
        invalid("invalid_canvas_color");
    if (payload.kind === "entry")
        id(payload.entryId);
    else if (payload.kind === "image")
        id(payload.assetId);
    else if (payload.kind === "web") {
        const url = payload.externalUrl;
        if (typeof url !== "string" || !/^https?:\/\/[^/\\\s]/i.test(url) || /\s/.test(url) || !URL.canParse(url))
            invalid("invalid_canvas_url");
    }
    else if (payload.kind === "text") {
        markdown(payload, "invalid_canvas_content");
        if (payload.assetIds !== undefined) {
            if (!Array.isArray(payload.assetIds))
                invalid("invalid_references");
            payload.assetIds.forEach(id);
        }
    }
    else
        invalid("invalid_canvas_node");
    if ((payload.kind !== "entry" && payload.entryId != null) || (payload.kind !== "image" && payload.assetId != null) ||
        (payload.kind !== "web" && payload.externalUrl != null) || (payload.kind !== "text" &&
        (payload.contentMd !== "" || payload.contentBlobHash !== undefined || payload.assetIds !== undefined)))
        invalid("invalid_canvas_node");
}
export function operation(value, validatePayload = true) {
    const input = record(value);
    const operationId = id(input.operationId);
    if (!Array.isArray(input.mutations) || input.mutations.length === 0 || input.mutations.length > MAX_MUTATIONS) {
        invalid("invalid_mutation_count");
    }
    const mutations = input.mutations.map(value => mutation(value, validatePayload));
    const keys = new Set(mutations.map(({ entityType, entityId }) => entityType + "/" + entityId));
    if (keys.size !== mutations.length)
        invalid("duplicate_entity");
    return { operationId, mutations, ...(input.declarations === undefined ? {} : { declarations: declarations(input.declarations) }) };
}
