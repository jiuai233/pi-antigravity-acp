import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  AGY_ACP_QUOTA_BRIDGE_SYMBOL,
  buildUsageArgv,
  clearAgyQuotaCache,
  ensureAgyQuotaBridge,
  parseAgyQuotaOutput,
  parseAgyQuotaSummary,
  queryAntigravityQuota,
  runAgyUsageCli,
} from "../src/quota.ts";

const SAMPLE_JSON_OUTPUT = JSON.stringify({
  conversation_id: "",
  status: "SUCCESS",
  response: [
    "Gemini Models\tWeekly Limit Remaining\t4%\t2026-12-03T09:31:25Z",
    "Gemini Models\tFive Hour Limit Remaining\t96%\t2026-12-01T05:20:14Z",
    "Claude and GPT models\tWeekly Limit Remaining\t67%\t2026-12-03T12:29:21Z",
    "Claude and GPT models\tFive Hour Limit Remaining\t100%\t1970-01-01T00:00:00Z",
  ].join("\n"),
  duration_seconds: 0,
  num_turns: 0,
  command: {
    name: "usage",
    data: {
      groups: [
        {
          name: "Claude and GPT models",
          buckets: [
            {
              id: "3p-weekly",
              name: "Weekly Limit Remaining",
              window: "weekly",
              remaining_fraction: 0.6733412146568298,
              reset_time: "2026-12-03T12:29:21Z",
            },
            {
              id: "3p-5h",
              name: "Five Hour Limit Remaining",
              window: "5h",
              remaining_fraction: 1,
              reset_time: "1970-01-01T00:00:00Z",
            },
          ],
        },
        {
          name: "Gemini Models",
          buckets: [
            {
              id: "gemini-weekly",
              name: "Weekly Limit Remaining",
              window: "weekly",
              remaining_fraction: 0.039989493787288666,
              reset_time: "2026-12-03T09:31:25Z",
            },
            {
              id: "gemini-5h",
              name: "Five Hour Limit Remaining",
              window: "5h",
              remaining_fraction: 0.9639903903007507,
              reset_time: "2026-12-01T05:20:14Z",
            },
          ],
        },
      ],
    },
  },
});

test("parseAgyQuotaOutput parses official JSON, orders Gemini then Claude/GPT and 5h before weekly, and ignores epoch 0 resets", () => {
  const summary = parseAgyQuotaOutput(SAMPLE_JSON_OUTPUT, 1_700_000_000_000);
  assert.equal(summary.source, "cli-usage");
  assert.equal(summary.capturedAt, 1_700_000_000_000);
  assert.equal(summary.buckets.length, 4);

  assert.deepEqual(
    summary.buckets.map(b => [b.groupLabel, b.windowMinutes, b.remainingPercent, b.usedPercent, b.resetsAt]),
    [
      ["Gemini", 300, 96.4, 3.6, Date.parse("2026-12-01T05:20:14Z")],
      ["Gemini", 10080, 4, 96, Date.parse("2026-12-03T09:31:25Z")],
      ["Claude/GPT", 300, 100, 0, null],
      ["Claude/GPT", 10080, 67.33, 32.67, Date.parse("2026-12-03T12:29:21Z")],
    ],
  );
});

test("parseAgyQuotaOutput falls back cleanly to plain TSV output and rejects non-SUCCESS JSON status", () => {
  const tsv = [
    "Gemini Models\tWeekly Limit Remaining\t5%\t2026-12-03T09:31:25Z",
    "Gemini Models\tFive Hour Limit Remaining\t97%\t2026-12-01T05:20:14Z",
    "Claude and GPT models\tFive Hour Limit Remaining\t100%\t1970-01-01T00:00:00Z",
  ].join("\n");

  const summary = parseAgyQuotaOutput(tsv, 1_700_000_000_123);
  assert.deepEqual(
    summary.buckets.map(b => [b.groupLabel, b.windowMinutes, b.remainingPercent, b.resetsAt]),
    [
      ["Gemini", 300, 97, Date.parse("2026-12-01T05:20:14Z")],
      ["Gemini", 10080, 5, Date.parse("2026-12-03T09:31:25Z")],
      ["Claude/GPT", 300, 100, null],
    ],
  );

  assert.throws(
    () => parseAgyQuotaSummary({ status: "ERROR", error: "not logged in" }),
    /not logged in/,
  );
  assert.throws(() => parseAgyQuotaOutput("   "), /empty output/);
});

test("queryAntigravityQuota caches within TTL, forces refresh on demand, and deduplicates concurrent callers", async () => {
  clearAgyQuotaCache();
  let invocations = 0;
  let releaseFirst;
  const firstGate = new Promise(resolve => { releaseFirst = resolve; });

  const runner = async (req) => {
    invocations++;
    assert.deepEqual(req.argv, buildUsageArgv(req.timeoutMs));
    if (invocations === 1) await firstGate;
    return { stdout: SAMPLE_JSON_OUTPUT, stderr: "", exitCode: 0 };
  };

  const p1 = queryAntigravityQuota({ binary: "/fake/agy", cwd: "/tmp", env: {}, runUsageCommand: runner });
  const p2 = queryAntigravityQuota({ binary: "/fake/agy", cwd: "/tmp", env: {}, runUsageCommand: runner });
  releaseFirst();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(invocations, 1);
  assert.equal(r1.cached, undefined);
  assert.equal(r2.cached, undefined);
  assert.equal(r1.buckets.length, 4);

  const cached = await queryAntigravityQuota({
    binary: "/fake/agy",
    cwd: "/tmp",
    env: {},
    maxCacheAgeMs: 60_000,
    runUsageCommand: runner,
  });
  assert.equal(invocations, 1);
  assert.equal(cached.cached, true);

  const forced = await queryAntigravityQuota({
    binary: "/fake/agy",
    cwd: "/tmp",
    env: {},
    maxCacheAgeMs: 60_000,
    forceRefresh: true,
    runUsageCommand: runner,
  });
  assert.equal(invocations, 2);
  assert.equal(forced.cached, undefined);
});

test("queryAntigravityQuota aborts underlying runner only when all waiting callers abort", async () => {
  clearAgyQuotaCache();
  let underlyingAborted = false;
  let releaseRun;
  const runGate = new Promise(resolve => { releaseRun = resolve; });

  const runner = async (req) => {
    req.signal.addEventListener("abort", () => { underlyingAborted = true; }, { once: true });
    await runGate;
    if (req.signal.aborted) {
      const err = new Error("aborted");
      err.name = "AbortError";
      throw err;
    }
    return { stdout: SAMPLE_JSON_OUTPUT, stderr: "", exitCode: 0 };
  };

  const c1 = new AbortController();
  const c2 = new AbortController();
  const p1 = queryAntigravityQuota({ binary: "/fake/agy", cwd: "/tmp", env: {}, signal: c1.signal, runUsageCommand: runner });
  const p2 = queryAntigravityQuota({ binary: "/fake/agy", cwd: "/tmp", env: {}, signal: c2.signal, runUsageCommand: runner });

  c1.abort();
  await assert.rejects(p1, { name: "AbortError" });
  assert.equal(underlyingAborted, false);

  releaseRun();
  const summary = await p2;
  assert.equal(summary.buckets.length, 4);

  // Now verify single waiter abort aborts the underlying runner immediately.
  clearAgyQuotaCache();
  let singleAborted = false;
  const c3 = new AbortController();
  const p3 = queryAntigravityQuota({
    binary: "/fake/agy",
    cwd: "/tmp",
    env: {},
    signal: c3.signal,
    runUsageCommand: (req) => new Promise((_resolve, reject) => {
      req.signal.addEventListener("abort", () => {
        singleAborted = true;
        const err = new Error("aborted");
        err.name = "AbortError";
        reject(err);
      }, { once: true });
    }),
  });
  c3.abort();
  await assert.rejects(p3, { name: "AbortError" });
  assert.equal(singleAborted, true);
});

test("runAgyUsageCli spawns official argv, surfaces non-zero errors, and enforces abort/timeout", async t => {
  if (process.platform === "win32") return;
  const dir = await mkdtemp(path.join(os.tmpdir(), "pi-acp-quota-cli-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const fakeAgy = path.join(dir, "fake-agy");
  await writeFile(fakeAgy, `#!/usr/bin/env node
const mode = process.env.FAKE_AGY_MODE || "ok";
if (mode === "echo-args") {
  process.stdout.write(JSON.stringify({ argv: process.argv.slice(2) }));
  process.exit(0);
}
if (mode === "sleep") {
  setTimeout(() => process.exit(0), 10_000);
} else if (mode === "fail-json") {
  process.stdout.write(JSON.stringify({ status: "ERROR", error: "auth expired" }));
  process.exit(1);
} else if (mode === "fail-stderr") {
  process.stderr.write("network unreachable\\n");
  process.exit(2);
} else {
  process.stdout.write(${JSON.stringify(SAMPLE_JSON_OUTPUT)});
  process.exit(0);
}
`, "utf8");
  await chmod(fakeAgy, 0o755);

  const ok = await runAgyUsageCli({
    executable: fakeAgy,
    argv: buildUsageArgv(15_000),
    cwd: dir,
    env: { ...process.env, FAKE_AGY_MODE: "ok" },
    timeoutMs: 15_000,
    signal: new AbortController().signal,
  });
  assert.equal(ok.exitCode, 0);
  assert.equal(parseAgyQuotaOutput(ok.stdout).buckets.length, 4);

  const argsCheck = await runAgyUsageCli({
    executable: fakeAgy,
    argv: buildUsageArgv(15_000),
    cwd: dir,
    env: { ...process.env, FAKE_AGY_MODE: "echo-args" },
    timeoutMs: 15_000,
    signal: new AbortController().signal,
  });
  assert.deepEqual(JSON.parse(argsCheck.stdout).argv, ["-p", "/usage", "--output-format", "json", "--print-timeout", "15s"]);

  await assert.rejects(
    runAgyUsageCli({
      executable: fakeAgy,
      argv: buildUsageArgv(5_000),
      cwd: dir,
      env: { ...process.env, FAKE_AGY_MODE: "fail-json" },
      timeoutMs: 5_000,
      signal: new AbortController().signal,
    }),
    /auth expired/,
  );

  await assert.rejects(
    runAgyUsageCli({
      executable: fakeAgy,
      argv: buildUsageArgv(5_000),
      cwd: dir,
      env: { ...process.env, FAKE_AGY_MODE: "fail-stderr" },
      timeoutMs: 5_000,
      signal: new AbortController().signal,
    }),
    /network unreachable/,
  );

  const abortCtrl = new AbortController();
  const sleepPromise = runAgyUsageCli({
    executable: fakeAgy,
    argv: buildUsageArgv(10_000),
    cwd: dir,
    env: { ...process.env, FAKE_AGY_MODE: "sleep" },
    timeoutMs: 10_000,
    signal: abortCtrl.signal,
  });
  setTimeout(() => abortCtrl.abort(), 50);
  await assert.rejects(sleepPromise, { name: "AbortError" });

  await assert.rejects(
    runAgyUsageCli({
      executable: fakeAgy,
      argv: buildUsageArgv(100),
      cwd: dir,
      env: { ...process.env, FAKE_AGY_MODE: "sleep" },
      timeoutMs: 120,
      signal: new AbortController().signal,
    }),
    /timed out/,
  );
});

test("ensureAgyQuotaBridge exposes global bridge on AGY_ACP_QUOTA_BRIDGE_SYMBOL", () => {
  const bridge = ensureAgyQuotaBridge();
  assert.equal(globalThis[AGY_ACP_QUOTA_BRIDGE_SYMBOL], bridge);
  assert.equal(typeof bridge.queryQuota, "function");
  assert.equal(typeof bridge.configureDefaults, "function");
});
