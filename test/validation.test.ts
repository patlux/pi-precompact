import assert from "node:assert/strict";
import { test } from "node:test";
import { estimateTokens, SessionManager } from "@earendil-works/pi-coding-agent";
import {
  activeBranchSlice,
  findActiveWindowStart,
  fingerprint,
  fingerprintBranch,
  type Snapshot,
  snapshotValid,
  validateResult,
} from "../src/validation.ts";
import { assistant, native, result } from "./helpers.ts";

const settings = { enabled: true, reserveTokens: 2000, keepRecentTokens: 100 };

test("streaming fingerprint handles long strings and surrogate pairs across chunk boundaries", () => {
  // Place a surrogate pair right across the 20_480 UTF-16 code unit boundary.
  const prefix = "a".repeat(20_479);
  const emoji = "🚀";
  const suffix = "b".repeat(30_000);
  const full = `${prefix}${emoji}${suffix}`;
  const editedMiddle = `${prefix}🛸${suffix}`;
  const editedEnd = `${prefix}${emoji}${suffix}c`;

  assert.equal(fingerprint(full), fingerprint(`${prefix}${emoji}${suffix}`));
  assert.notEqual(fingerprint(full), fingerprint(editedMiddle));
  assert.notEqual(fingerprint(full), fingerprint(editedEnd));
  assert.notEqual(fingerprint({ a: "1", b: "2" }), fingerprint({ a: "1b:2" }));
  assert.notEqual(fingerprint(0), fingerprint(-0));
});

test("active window slicing skips pre-compaction history while preserving exact validation", () => {
  const manager = SessionManager.inMemory();
  manager.appendMessage({ role: "system", content: "system prompt ".repeat(500), timestamp: 1 });
  manager.appendMessage({
    role: "user",
    content: [
      { type: "text", text: "Old turn with big image" },
      { type: "image", mimeType: "image/png", data: "A".repeat(200_000) },
    ],
    timestamp: 2,
  });
  manager.appendMessage(assistant("old answer", 20_000));
  const keptId = manager.appendMessage({ role: "user", content: "Kept turn", timestamp: 3 });
  manager.appendMessage(assistant("kept answer", 40_000));
  manager.appendCompaction("First summary", keptId, 40_000, undefined, false);
  manager.appendMessage({ role: "user", content: `Follow-up ${"x".repeat(2000)}`, timestamp: 4 });
  manager.appendMessage(assistant("follow-up answer", 60_000));
  manager.appendMessage({ role: "user", content: "Latest question", timestamp: 5 });
  manager.appendMessage(assistant("latest answer", 70_000));

  const branch = manager.getBranch();
  const keptIndex = branch.findIndex((entry) => entry.id === keptId);
  assert.equal(findActiveWindowStart(branch), keptIndex);
  assert.equal(activeBranchSlice(branch).length, branch.length - keptIndex);

  const preparation = native.prepareCompaction(branch, settings);
  assert.ok(preparation);
  const snapshot: Snapshot = {
    sessionId: manager.getSessionId(),
    identity: "fixture",
    entryCount: branch.length,
    branchHash: fingerprintBranch(branch, branch.length),
    preparation: {
      firstKeptEntryId: preparation.firstKeptEntryId,
      tokensBefore: preparation.tokensBefore,
      settings: { ...preparation.settings },
    },
  };
  assert.equal(snapshotValid(snapshot, manager.getSessionId(), "fixture", branch), true);

  // Appending a normal follow-up after snapshot stays valid and validates identically to full SessionManager.
  manager.appendMessage({ role: "user", content: "Extra post-snapshot prompt", timestamp: 6 });
  const extended = manager.getBranch();
  assert.equal(snapshotValid(snapshot, manager.getSessionId(), "fixture", extended), true);

  const branchLengthBefore = extended.length;
  const accepted = validateResult(snapshot, result(preparation), extended, 50_000, 70_000);
  assert.ok(accepted);
  assert.equal(extended.length, branchLengthBefore);

  manager.appendCompaction(
    accepted.summary,
    accepted.firstKeptEntryId,
    accepted.tokensBefore,
    accepted.details,
    true,
  );
  const expectedTokens = manager
    .buildSessionProjection()
    .messages.reduce((sum, message) => sum + estimateTokens(message), 0);
  assert.equal(accepted.estimatedTokensAfter, expectedTokens);
});

test("fingerprintBranch detects structural prefix replacement and active-window mutations", () => {
  const manager = SessionManager.inMemory();
  manager.appendMessage({ role: "user", content: "Old message", timestamp: 1 });
  manager.appendMessage(assistant("old answer", 20_000));
  const keptId = manager.appendMessage({ role: "user", content: "Kept message", timestamp: 2 });
  manager.appendMessage(assistant("kept answer", 40_000));
  manager.appendCompaction("Summary", keptId, 40_000, undefined, false);
  manager.appendMessage({ role: "user", content: "Active prompt", timestamp: 3 });
  manager.appendMessage(assistant("active answer", 60_000));

  const branch = manager.getBranch();
  const originalHash = fingerprintBranch(branch, branch.length);

  // Structural change in compacted-away prefix still invalidates.
  const swappedPrefix = branch.map((entry, idx) => (idx === 0 ? { ...entry, id: "different-id" } : entry));
  assert.notEqual(fingerprintBranch(swappedPrefix, swappedPrefix.length), originalHash);

  // Content mutation inside active window invalidates even with identical IDs.
  const mutatedActive = branch.map((entry, idx) =>
    idx === branch.length - 2 && entry.type === "message" && entry.message.role === "user"
      ? { ...entry, message: { ...entry.message, content: "Mutated active prompt" } }
      : entry,
  );
  assert.notEqual(fingerprintBranch(mutatedActive, mutatedActive.length), originalHash);
});
