import type { ContentfulStatusCode } from "hono/utils/http-status";
import { declarations } from "./client-planning.js";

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
  constructor(readonly status: ContentfulStatusCode, readonly code: string, readonly reason?: string, readonly field?: string) {
    super(code);
  }
}

export function invalid(code = "invalid_request", field?: string): never {
  throw new SyncError(400, code, undefined, field);
}

export function record(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) invalid();
  return value as Record<string, unknown>;
}

export function id(value: unknown): string {
  if (typeof value !== "string" || !identifier.test(value)) invalid("invalid_id");
  return value;
}

export function text(value: unknown, max: number): string {
  if (typeof value !== "string" || value.trim().length === 0 || value.includes("\0") || value !== value.trim() || value.length > max) invalid();
  return value;
}

export function integer(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) invalid("invalid_integer");
  return value;
}

export function queryInteger(value: string | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (!/^\d+$/.test(value)) invalid("invalid_integer");
  return integer(Number(value));
}

export function entityType(value: unknown) {
  if (value !== "asset" && value !== "category" && value !== "entry" && value !== "collection"
      && value !== "collection_node" && value !== "collection_edge" && value !== "wechat_publication_defaults"
      && value !== "image_project" && value !== "image_render"
      && value !== "analytics_account" && value !== "analytics_publication"
      && value !== "analytics_publication_month" && value !== "analytics_account_month") invalid("unsupported_entity");
  return value;
}

export async function sha256(value: string): Promise<string> {
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", utf8.encode(value)));
  return hex(bytes);
}

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (value) => value.toString(16).padStart(2, "0")).join("");
}

export function token(): string {
  return hex(crypto.getRandomValues(new Uint8Array(32)));
}

export function equalDigest(left: string, right: string): boolean {
  let difference = 0;
  for (let index = 0; index < 64; index++) difference |= left.charCodeAt(index) ^ right.charCodeAt(index);
  return difference === 0;
}

function mutation(value:unknown,_validatePayload:boolean) {
 const input=record(value),type=entityType(input.entityType),entityId=id(input.entityId),baseRevision=integer(input.baseRevision);
 const action=input.operation;if(action!=='upsert'&&action!=='delete'&&action!=='restore')invalid('invalid_operation');
 const payload=action==='delete'&&input.payload==null?null:record(input.payload);
 if(payload&&utf8.encode(JSON.stringify(payload)).byteLength>512*KiB)throw new SyncError(413,'entity_too_large');
 return {entityType:type,entityId,baseRevision,operation:action,payload};
}

export function operation(value: unknown, validatePayload = true) {
  const input = record(value);
  const operationId = id(input.operationId);
  if (!Array.isArray(input.mutations) || input.mutations.length === 0 || input.mutations.length > MAX_MUTATIONS) {
    invalid("invalid_mutation_count");
  }
  const mutations = input.mutations.map(value => mutation(value, validatePayload));
  const keys = new Set(mutations.map(({ entityType, entityId }) => entityType + "/" + entityId));
  if (keys.size !== mutations.length) invalid("duplicate_entity");
  return { operationId, mutations, ...(input.declarations === undefined ? {} : { declarations: declarations(input.declarations) }) };
}
