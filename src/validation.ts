import { createHash } from "node:crypto";
import {
  buildSessionProjection,
  type CompactionResult,
  estimateTokens,
  type SessionEntry,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import type { Preparation } from "./native.ts";

export interface Snapshot {
  sessionId: string;
  identity: string;
  entryCount: number;
  branchHash: string;
  preparation: Pick<Preparation, "firstKeptEntryId" | "tokensBefore" | "settings">;
}

const HASH_BUFFER_BYTES = 65_536;
const MAX_STRING_CHUNK_UNITS = 20_480;
const textEncoder = new TextEncoder();
const sharedHashBuffer = new Uint8Array(HASH_BUFFER_BYTES);
let sharedHashBufferInUse = false;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function createHashWriter() {
  const hash = createHash("sha256");
  const ownsShared = !sharedHashBufferInUse;
  if (ownsShared) sharedHashBufferInUse = true;
  const buffer = ownsShared ? sharedHashBuffer : new Uint8Array(HASH_BUFFER_BYTES);
  let pos = 0;

  const flush = (): void => {
    if (pos === 0) return;
    hash.update(buffer.subarray(0, pos));
    pos = 0;
  };

  const writeString = (value: string): void => {
    if (value.length === 0) return;
    if (value.length * 3 <= buffer.length - pos) {
      const { written } = textEncoder.encodeInto(value, buffer.subarray(pos));
      pos += written;
      return;
    }
    flush();
    if (value.length * 3 <= buffer.length) {
      const { written } = textEncoder.encodeInto(value, buffer);
      pos = written;
      return;
    }
    let offset = 0;
    while (offset < value.length) {
      let end = Math.min(offset + MAX_STRING_CHUNK_UNITS, value.length);
      if (end < value.length) {
        const lastCode = value.charCodeAt(end - 1);
        if (lastCode >= 0xd800 && lastCode <= 0xdbff) end++;
      }
      const { written } = textEncoder.encodeInto(value.slice(offset, end), buffer);
      hash.update(buffer.subarray(0, written));
      offset = end;
    }
  };

  const writeValue = (value: unknown): void => {
    if (value === null) {
      writeString("n;");
      return;
    }
    if (typeof value === "string") {
      writeString("s:");
      writeString(String(value.length));
      writeString(":");
      writeString(value);
      writeString(";");
      return;
    }
    if (typeof value === "number") {
      writeString("d:");
      writeString(Object.is(value, -0) ? "-0" : String(value));
      writeString(";");
      return;
    }
    if (typeof value === "boolean") {
      writeString(value ? "b:1;" : "b:0;");
      return;
    }
    if (typeof value === "undefined") {
      writeString("u;");
      return;
    }
    if (typeof value === "bigint") {
      writeString("i:");
      writeString(String(value));
      writeString(";");
      return;
    }
    if (Array.isArray(value)) {
      writeString("[");
      writeString(String(value.length));
      writeString(":");
      for (let i = 0; i < value.length; i++) writeValue(value[i]);
      writeString("]");
      return;
    }
    if (value instanceof Date) {
      writeString("D:");
      writeString(String(value.getTime()));
      writeString(";");
      return;
    }
    if (value instanceof Set) {
      writeString("S:");
      writeString(String(value.size));
      writeString(":");
      for (const item of value) writeValue(item);
      writeString(";");
      return;
    }
    if (isRecord(value)) {
      writeString("{");
      for (const key in value) {
        if (!Object.hasOwn(value, key)) continue;
        const entryValue = value[key];
        if (entryValue === undefined) continue;
        writeString("k:");
        writeString(String(key.length));
        writeString(":");
        writeString(key);
        writeString("=");
        writeValue(entryValue);
      }
      writeString("}");
    }
  };

  const digest = (): string => {
    flush();
    return hash.digest("hex");
  };

  const release = (): void => {
    if (ownsShared) sharedHashBufferInUse = false;
  };

  return { writeString, writeValue, digest, release };
}

/**
 * Earliest index in `branch[0..count)` that can affect `buildSessionProjection()` or compaction.
 * Everything before the latest compaction's `firstKeptEntryId` is dead pre-compaction history.
 */
export function findActiveWindowStart(
  branch: readonly SessionEntry[],
  count = branch.length,
  requiredIndex?: number,
): number {
  const limit = Math.min(count, branch.length);
  let lastCompactionIdx = -1;
  for (let i = limit - 1; i >= 0; i--) {
    if (branch[i].type === "compaction") {
      lastCompactionIdx = i;
      break;
    }
  }
  if (lastCompactionIdx < 0) return 0;
  const compaction = branch[lastCompactionIdx];
  if (compaction.type !== "compaction") return 0;
  let start = -1;
  for (let i = 0; i <= lastCompactionIdx; i++) {
    if (branch[i].id === compaction.firstKeptEntryId) {
      start = i;
      break;
    }
  }
  if (start < 0) return 0;
  if (requiredIndex !== undefined && requiredIndex >= 0 && requiredIndex < start) return requiredIndex;
  return start;
}

/** Slice a branch down to the active compaction window so projection skips dead pre-compaction history. */
export function activeBranchSlice(branch: SessionEntry[], requiredIndex?: number): SessionEntry[] {
  const start = findActiveWindowStart(branch, branch.length, requiredIndex);
  return start > 0 ? branch.slice(start) : branch;
}

export function fingerprint(value: unknown): string {
  const writer = createHashWriter();
  try {
    writer.writeValue(value);
    return writer.digest();
  } finally {
    writer.release();
  }
}

/**
 * Stream-hash `branch[0..count)` without allocating a serialized copy of the branch.
 * Pre-compaction history is hashed by structural identity (`id`, `parentId`, `type`);
 * the active compaction window is hashed in full so in-place mutations invalidate the snapshot.
 */
export function fingerprintBranch(branch: readonly SessionEntry[], count = branch.length): string {
  const limit = Math.min(count, branch.length);
  const start = findActiveWindowStart(branch, limit);
  const writer = createHashWriter();
  try {
    writer.writeString("branch:");
    writer.writeString(String(limit));
    writer.writeString(":");
    writer.writeString(String(start));
    writer.writeString(";");
    for (let i = 0; i < start; i++) {
      const entry = branch[i];
      writer.writeString("p:");
      writer.writeString(String(entry.id.length));
      writer.writeString(":");
      writer.writeString(entry.id);
      writer.writeString(":");
      if (entry.parentId === null) {
        writer.writeString("null");
      } else {
        writer.writeString(String(entry.parentId.length));
        writer.writeString(":");
        writer.writeString(entry.parentId);
      }
      writer.writeString(":");
      writer.writeString(entry.type);
      writer.writeString(";");
    }
    for (let i = start; i < limit; i++) {
      writer.writeValue(branch[i]);
    }
    return writer.digest();
  } finally {
    writer.release();
  }
}

export function snapshotValid(
  snapshot: Snapshot,
  sessionId: string,
  identity: string,
  branch: SessionEntry[],
): boolean {
  if (
    sessionId !== snapshot.sessionId ||
    identity !== snapshot.identity ||
    branch.length < snapshot.entryCount
  )
    return false;
  if (fingerprintBranch(branch, snapshot.entryCount) !== snapshot.branchHash) return false;
  // Even an edit to a retained entry can change a split-turn summary. Fail closed.
  for (let i = snapshot.entryCount; i < branch.length; i++) {
    const entryType = branch[i].type;
    if (
      entryType === "context_edit" ||
      entryType === "compaction" ||
      entryType === "branch_summary" ||
      entryType === "model_change"
    )
      return false;
  }
  return true;
}

/** Preview exactly the entry Pi will append, preserving native messages and attachments. */
export function validateResult(
  snapshot: Snapshot,
  result: CompactionResult,
  branch: SessionEntry[],
  contextWindow: number,
  tokensBefore: number,
): CompactionResult | undefined {
  if (!result.summary.trim() || result.firstKeptEntryId !== snapshot.preparation.firstKeptEntryId) return;
  const firstKeptIndex = branch.findIndex((entry) => entry.id === result.firstKeptEntryId);
  if (firstKeptIndex < 0) return;
  const ceiling = contextWindow - snapshot.preparation.settings.reserveTokens;
  const tailLimit = Math.min(
    Math.max(2 * snapshot.preparation.settings.keepRecentTokens, 30_000),
    ceiling / 4,
  );
  const activeBranch = activeBranchSlice(branch, firstKeptIndex);
  if (branch.length > snapshot.entryCount) {
    const addedIds = new Set<string>();
    for (let i = snapshot.entryCount; i < branch.length; i++) addedIds.add(branch[i].id);
    const growth = buildSessionProjection(activeBranch)
      .entries.filter((entry) => addedIds.has(entry.sourceEntry.id))
      .flatMap((entry) => entry.messages)
      .reduce((sum, message) => sum + estimateTokens(message), 0);
    if (growth > tailLimit) return;
  }
  // SessionManager.inMemory() with SessionEntry[] copies only the outer array and never mutates entries.
  const preview = SessionManager.inMemory(undefined, undefined, activeBranch);
  preview.appendCompaction(result.summary, result.firstKeptEntryId, tokensBefore, result.details, true);
  const estimatedTokensAfter = preview
    .buildSessionProjection()
    .messages.reduce((sum, message) => sum + estimateTokens(message), 0);
  // Token estimates are heuristic. Leave extra room in addition to Pi's native reserve.
  if (
    !Number.isFinite(estimatedTokensAfter) ||
    estimatedTokensAfter * 1.15 >= ceiling ||
    estimatedTokensAfter >= tokensBefore
  )
    return;
  return { ...result, tokensBefore, estimatedTokensAfter };
}
