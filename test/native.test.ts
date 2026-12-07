import assert from "node:assert/strict";
import { test } from "node:test";
import { estimateTokens, SessionManager } from "@earendil-works/pi-coding-agent";
import { inheritOwnFiles } from "../src/files.ts";
import { loadNativeCompaction, resolveHostNativeCompaction, supportsPi } from "../src/native.ts";
import { fingerprint, validateResult } from "../src/validation.ts";
import { assistant, native, result } from "./helpers.ts";

const settings = { enabled: true, reserveTokens: 100, keepRecentTokens: 10 };

test("adapter accepts the tested Pi releases and rejects others unless explicitly allowed", async () => {
  for (const version of [
    "1.2.0",
    "1.3.0",
    "1.3.7",
    "1.4.0",
    "1.4.12",
    "1.5.0",
    "1.5.9",
    "1.6.0",
    "1.6.9",
    "1.7.0",
    "1.7.9",
    "1.8.0",
    "1.8.9",
  ])
    assert.equal(supportsPi(version), true, version);
  for (const version of ["1.1.9", "1.9.0", "2.0.0", "1.8.0-beta.1", "1.8", ""]) {
    assert.equal(supportsPi(version), false, version);
  }
  await assert.rejects(
    loadNativeCompaction(undefined, "1.9.0", false),
    /supports Pi 1\.2\.0 up to 1\.8\.x, not 1\.9\.0/,
  );
  // The opt-in skips only the range check: the installed package must still match the runtime.
  await assert.rejects(loadNativeCompaction(undefined, "1.9.0", true), /versions do not match/);
});

test("canonical preparation respects omitted and replaced context", () => {
  const manager = SessionManager.inMemory();
  const omitted = manager.appendMessage({ role: "user", content: "OMIT-ME", timestamp: 1 });
  const replaced = manager.appendMessage({ role: "user", content: "OLD-CONTENT", timestamp: 2 });
  manager.appendMessage(assistant("Old response"));
  manager.appendContextEdit(omitted, null);
  manager.appendContextEdit(replaced, { content: "REPLACEMENT" });
  manager.appendMessage({ role: "user", content: `Recent ${"x".repeat(100)}`, timestamp: 3 });
  manager.appendMessage(assistant("Recent response"));
  const preparation = native.prepareCompaction(manager.getBranch(), settings);
  assert.ok(preparation);
  const serialized = JSON.stringify([preparation.messagesToSummarize, preparation.turnPrefixMessages]);
  assert.doesNotMatch(serialized, /OMIT-ME|OLD-CONTENT/);
  assert.match(serialized, /REPLACEMENT/);
});

test("native preparation tracks nested Codemode file operations", () => {
  const manager = SessionManager.inMemory();
  manager.appendMessage({ role: "user", content: "Inspect files", timestamp: 1 });
  manager.appendMessage({
    ...assistant(""),
    content: [{ type: "toolCall", id: "code-1", name: "codemode", arguments: { code: "fixture" } }],
  });
  manager.appendMessage({
    role: "toolResult",
    toolCallId: "code-1",
    toolName: "codemode",
    content: [{ type: "text", text: "done" }],
    isError: false,
    timestamp: 2,
    nestedCalls: {
      complete: true,
      calls: [
        {
          id: "code-1/read",
          name: "read",
          arguments: { path: "/fixture/read.ts" },
          status: "ok",
          durationMs: 1,
        },
        {
          id: "code-1/write",
          name: "write",
          arguments: { path: "/fixture/write.ts", content: "new" },
          status: "ok",
          durationMs: 1,
        },
      ],
    },
  });
  manager.appendMessage({ role: "user", content: `New task ${"x".repeat(100)}`, timestamp: 3 });
  manager.appendMessage(assistant("new response"));
  const preparation = native.prepareCompaction(manager.getBranch(), settings);
  assert.ok(preparation);
  assert.ok(preparation.fileOps.read.has("/fixture/read.ts"));
  assert.ok(preparation.fileOps.written.has("/fixture/write.ts"));
});

test("own fromHook file lists survive subsequent native preparation", () => {
  const manager = SessionManager.inMemory();
  const kept = manager.appendMessage({ role: "user", content: "Retained history", timestamp: 1 });
  manager.appendCompaction(
    "old summary",
    kept,
    1000,
    { readFiles: ["/fixture/read.ts"], modifiedFiles: ["/fixture/write.ts"], precompact: 1 },
    true,
  );
  manager.appendMessage(assistant("work"));
  manager.appendMessage({ role: "user", content: `New task ${"x".repeat(100)}`, timestamp: 2 });
  manager.appendMessage(assistant("new response"));
  const preparation = native.prepareCompaction(manager.getBranch(), settings);
  assert.ok(preparation);
  assert.equal(preparation.fileOps.read.has("/fixture/read.ts"), false); // Pi 1.2 to 1.8 limitation
  inheritOwnFiles(preparation, manager.getBranch());
  assert.ok(preparation.fileOps.read.has("/fixture/read.ts"));
  assert.ok(preparation.fileOps.edited.has("/fixture/write.ts"));
});

test("size validation includes replayed system prompt exactly as native append does", () => {
  const manager = SessionManager.inMemory();
  manager.appendMessage({ role: "system", content: "system ".repeat(3000), timestamp: 1 });
  manager.appendMessage({ role: "user", content: `Old task ${"x".repeat(1000)}`, timestamp: 2 });
  manager.appendMessage(assistant("old response"));
  manager.appendMessage({ role: "user", content: `New task ${"x".repeat(100)}`, timestamp: 3 });
  manager.appendMessage(assistant("new response"));
  const branch = manager.getBranch();
  const preparation = native.prepareCompaction(branch, settings);
  assert.ok(preparation);
  const snapshot = {
    sessionId: manager.getSessionId(),
    identity: "fixture",
    entryCount: branch.length,
    branchHash: fingerprint(branch),
    preparation,
  };
  assert.equal(validateResult(snapshot, result(preparation), branch, 2000, 10_000), undefined);
  const accepted = validateResult(snapshot, result(preparation), branch, 20_000, 10_000);
  assert.ok(accepted);
  manager.appendCompaction(
    accepted.summary,
    accepted.firstKeptEntryId,
    accepted.tokensBefore,
    accepted.details,
    true,
  );
  assert.equal(
    accepted.estimatedTokensAfter,
    manager.buildSessionProjection().messages.reduce((sum, message) => sum + estimateTokens(message), 0),
  );
});

test("recognizes hosts that ship no Pi package next to the binary", async () => {
  const { mkdtemp, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { hasPackageMetadata } = await import("../src/native.ts");

  const withoutPackage = await mkdtemp(join(tmpdir(), "precompact-nopkg-"));
  assert.equal(hasPackageMetadata(withoutPackage), false, "a standalone binary host has no package");

  const withPackage = await mkdtemp(join(tmpdir(), "precompact-pkg-"));
  await writeFile(join(withPackage, "package.json"), "{}");
  assert.equal(hasPackageMetadata(withPackage), true, "an installed Pi package is detected");
});

test("reuses host compaction exports directly when available without importing unbundled dist", () => {
  assert.equal(resolveHostNativeCompaction({}), undefined);
  assert.equal(resolveHostNativeCompaction({ compact: native.compact }), undefined);
  const resolved = resolveHostNativeCompaction({
    prepareCompaction: native.prepareCompaction,
    compact: native.compact,
  });
  assert.ok(resolved);
  assert.equal(resolved.prepareCompaction, native.prepareCompaction);
  assert.equal(resolved.compact, native.compact);
});
