import { spawn } from "node:child_process";
import { readAgyNetworkMonitor } from "./network-monitor.ts";
import { resolveBinary } from "./platform.ts";
import { installAgyDeathHooks, killAgyTree, trackAgyChild, untrackAgyChild } from "./processes.ts";

export const AGY_ACP_QUOTA_BRIDGE_SYMBOL = Symbol.for("pi-stack.antigravity-acp.quota.v1");
export const DEFAULT_QUOTA_TIMEOUT_MS = 30_000;
const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;

export interface AgyQuotaBucket {
  id: string;
  label: string;
  groupLabel: string;
  usedPercent: number;
  remainingPercent: number;
  windowMinutes: number | null;
  resetsAt: number | null;
}

export interface AgyQuotaSummary {
  capturedAt: number;
  source: "cli-usage";
  cached?: boolean;
  buckets: AgyQuotaBucket[];
}

export interface UsageCommandRequest {
  executable: string;
  argv: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  signal: AbortSignal;
}

export interface UsageCommandResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
}

export type UsageCommandRunner = (request: UsageCommandRequest) => Promise<UsageCommandResult>;

export interface QueryAntigravityQuotaOptions {
  forceRefresh?: boolean;
  maxCacheAgeMs?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  cwd?: string;
  binary?: string;
  env?: NodeJS.ProcessEnv;
  runUsageCommand?: UsageCommandRunner;
}

export interface AgyQuotaBridge {
  queryQuota(options?: QueryAntigravityQuotaOptions): Promise<AgyQuotaSummary>;
  configureDefaults(defaults: { cwd?: () => string; binary?: () => string }): void;
}

interface QuotaFlight {
  promise: Promise<AgyQuotaSummary>;
  controller: AbortController;
  waiters: number;
}

interface QuotaState {
  defaults: {
    cwd?: () => string;
    binary?: () => string;
  };
  inFlight?: QuotaFlight;
  cachedSummary?: AgyQuotaSummary;
}

const AGY_QUOTA_STATE_SYMBOL = Symbol.for("pi-stack.antigravity-acp.quota-state.v2");

function getState(): QuotaState {
  const host = globalThis as Record<symbol, unknown>;
  let existing = host[AGY_QUOTA_STATE_SYMBOL] as QuotaState | undefined;
  if (!existing) {
    existing = { defaults: {} };
    host[AGY_QUOTA_STATE_SYMBOL] = existing;
  }
  return existing;
}

export function clearAgyQuotaCache(): void {
  getState().cachedSummary = undefined;
}

function createAbortError(): Error {
  const error = new Error("Antigravity quota query was aborted.");
  error.name = "AbortError";
  return error;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function toFiniteNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim().length > 0) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function resolveRemainingFraction(bucket: Record<string, unknown>): number | undefined {
  const direct = toFiniteNumber(bucket.remaining_fraction ?? bucket.remainingFraction);
  if (direct !== undefined) return direct;
  const nested = asRecord(bucket.remaining);
  if (!nested) return undefined;
  const nestedDirect = toFiniteNumber(nested.remaining_fraction ?? nested.remainingFraction);
  if (nestedDirect !== undefined) return nestedDirect;
  if (nested.case === "remainingFraction") return toFiniteNumber(nested.value);
  return undefined;
}

function parseResetTimestamp(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    return raw >= 100_000_000_000 ? Math.trunc(raw) : Math.trunc(raw * 1_000);
  }
  const text = nonEmptyString(raw);
  if (!text) return null;
  if (/^-?\d+(\.\d+)?$/.test(text)) {
    const num = Number(text);
    if (!Number.isFinite(num) || num <= 0) return null;
    return num >= 100_000_000_000 ? Math.trunc(num) : Math.trunc(num * 1_000);
  }
  const parsed = Date.parse(text);
  // agy returns Unix epoch (1970-01-01T00:00:00Z) when a full bucket has no active reset window.
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function groupRankAndLabel(titleRaw: string | undefined): { rank: number; label: string; scope: string } {
  const title = nonEmptyString(titleRaw) ?? "Quota";
  const lower = title.toLowerCase();
  const rank = lower.includes("gemini") ? 0 : lower.includes("claude") || lower.includes("gpt") ? 1 : 2;
  const label = rank === 0 ? "Gemini" : rank === 1 ? "Claude/GPT" : title;
  const scope = label.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "quota";
  return { rank, label, scope };
}

function classifyBucket(fields: { window?: string; id?: string; name?: string }): {
  order: number;
  windowMinutes: number | null;
  label: string;
} {
  const candidates: string[] = [];
  for (const raw of [fields.window, fields.id, fields.name]) {
    if (!raw) continue;
    let normalized = raw.trim().toLowerCase().replace(/_/g, "-");
    candidates.push(normalized);
    if (normalized.endsWith(" remaining")) {
      normalized = normalized.slice(0, -" remaining".length).trim();
      candidates.push(normalized);
    }
    if (normalized.endsWith(" limit")) {
      normalized = normalized.slice(0, -" limit".length).trim();
      candidates.push(normalized);
    }
  }
  const sessionAliases = ["session", "5h", "5-hour", "five hour", "five-hour"];
  if (candidates.some(c => sessionAliases.some(alias => c === alias || c.endsWith(`-${alias}`)))) {
    return { order: 0, windowMinutes: 300, label: "5 小时额度" };
  }
  if (candidates.some(c => c === "weekly" || c.endsWith("-weekly") || c === "7d" || c.endsWith("-7d"))) {
    return { order: 1, windowMinutes: 10080, label: "周额度" };
  }
  return { order: 2, windowMinutes: null, label: fields.name ?? fields.id ?? "额度" };
}

function buildBucket(
  groupScope: string,
  groupLabel: string,
  bucketId: string,
  classified: { windowMinutes: number | null; label: string },
  remainingFraction: number,
  resetsAt: number | null,
  usedIds: Set<string>,
): AgyQuotaBucket {
  const clamped = Math.min(1, Math.max(0, remainingFraction));
  const remainingPercent = Number((clamped * 100).toFixed(2));
  const usedPercent = Number(Math.max(0, 100 - remainingPercent).toFixed(2));
  const slug = bucketId.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "") || "bucket";
  const baseId = slug.startsWith(`${groupScope}-`) ? slug : `${groupScope}-${slug}`;
  let id = baseId;
  let ordinal = 1;
  while (usedIds.has(id)) {
    id = `${baseId}-${ordinal++}`;
  }
  usedIds.add(id);
  return {
    id,
    label: classified.label,
    groupLabel,
    usedPercent,
    remainingPercent,
    windowMinutes: classified.windowMinutes,
    resetsAt,
  };
}

function parseQuotaGroups(groupsRaw: unknown[], capturedAt: number): AgyQuotaSummary {
  const indexedGroups = groupsRaw
    .map((entry, index) => ({ group: asRecord(entry), index }))
    .filter((entry): entry is { group: Record<string, unknown>; index: number } => entry.group !== null)
    .map(({ group, index }) => ({
      group,
      index,
      ...groupRankAndLabel(nonEmptyString(group.name ?? group.displayName ?? group.display_name)),
    }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index);

  const buckets: AgyQuotaBucket[] = [];
  const usedIds = new Set<string>();
  const scopeCounts = new Map<string, number>();

  for (const { group, label: groupLabel, scope: baseScope } of indexedGroups) {
    const count = scopeCounts.get(baseScope) ?? 0;
    scopeCounts.set(baseScope, count + 1);
    const groupScope = count === 0 ? baseScope : `${baseScope}-${count}`;
    const rawBuckets = Array.isArray(group.buckets) ? group.buckets : [];
    const sortedBuckets = rawBuckets
      .map((item, idx) => ({ bucket: asRecord(item), idx }))
      .filter((item): item is { bucket: Record<string, unknown>; idx: number } => item.bucket !== null)
      .map(({ bucket, idx }) => ({
        bucket,
        idx,
        classified: classifyBucket({
          window: nonEmptyString(bucket.window),
          id: nonEmptyString(bucket.id ?? bucket.bucketId ?? bucket.bucket_id),
          name: nonEmptyString(bucket.name ?? bucket.displayName ?? bucket.display_name),
        }),
      }))
      .sort((a, b) => a.classified.order - b.classified.order || a.idx - b.idx);

    for (const { bucket, classified } of sortedBuckets) {
      if (bucket.disabled === true) continue;
      const bucketId = nonEmptyString(bucket.id ?? bucket.bucketId ?? bucket.bucket_id ?? bucket.window ?? bucket.name);
      if (!bucketId) continue;
      const fraction = resolveRemainingFraction(bucket);
      if (fraction === undefined) continue;
      const resetsAt = parseResetTimestamp(bucket.reset_time ?? bucket.resetTime);
      buckets.push(buildBucket(groupScope, groupLabel, bucketId, classified, fraction, resetsAt, usedIds));
    }
  }

  if (!buckets.length) {
    throw new Error("Antigravity quota summary contained no usable quota buckets.");
  }

  return { capturedAt, source: "cli-usage", buckets };
}

function parseAgyUsageTsv(text: string, capturedAt: number): AgyQuotaSummary {
  const lines = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const grouped = new Map<string, { name: string; buckets: Record<string, unknown>[] }>();

  for (const line of lines) {
    const cols = line.split("\t").map(part => part.trim());
    if (cols.length < 3) continue;
    const [groupName, bucketName, percentRaw, resetRaw] = cols;
    const percentMatch = percentRaw.match(/^(\d+(?:\.\d+)?)%$/);
    if (!groupName || !bucketName || !percentMatch) continue;
    const percent = Number(percentMatch[1]);
    if (!Number.isFinite(percent)) continue;
    let group = grouped.get(groupName);
    if (!group) {
      group = { name: groupName, buckets: [] };
      grouped.set(groupName, group);
    }
    group.buckets.push({
      id: bucketName,
      name: bucketName,
      remaining_fraction: percent / 100,
      reset_time: resetRaw ?? null,
    });
  }

  if (!grouped.size) {
    throw new Error("Antigravity /usage output did not contain recognizable quota data.");
  }
  return parseQuotaGroups([...grouped.values()], capturedAt);
}

function extractCliError(envelope: Record<string, unknown>): string | undefined {
  const direct = nonEmptyString(envelope.error ?? envelope.message);
  if (direct) return direct;
  const nestedError = asRecord(envelope.error);
  if (nestedError) {
    const nestedMsg = nonEmptyString(nestedError.message ?? nestedError.error);
    if (nestedMsg) return nestedMsg;
  }
  return nonEmptyString(envelope.response);
}

export function parseAgyQuotaSummary(raw: unknown, capturedAt = Date.now()): AgyQuotaSummary {
  const envelope = asRecord(raw);
  if (!envelope) throw new Error("Antigravity quota summary response is not an object.");

  const status = nonEmptyString(envelope.status);
  if (status && status.toUpperCase() !== "SUCCESS") {
    const detail = extractCliError(envelope);
    throw new Error(detail ? `agy /usage failed (${status}): ${detail}` : `agy /usage failed (${status}).`);
  }

  const command = asRecord(envelope.command);
  const commandData = asRecord(command?.data);
  const payload = commandData ?? asRecord(envelope.data) ?? asRecord(envelope.summary) ?? envelope;
  const groupsRaw = Array.isArray(payload.groups) ? payload.groups : null;
  if (groupsRaw) return parseQuotaGroups(groupsRaw, capturedAt);

  const responseText = nonEmptyString(envelope.response);
  if (responseText) return parseAgyUsageTsv(responseText, capturedAt);

  throw new Error("Antigravity quota summary is missing groups.");
}

export function parseAgyQuotaOutput(stdout: string, capturedAt = Date.now()): AgyQuotaSummary {
  const trimmed = stdout.trim();
  if (!trimmed) throw new Error("agy -p /usage returned empty output.");

  let parsedJson: unknown;
  let isJson = false;
  try {
    parsedJson = JSON.parse(trimmed);
    isJson = true;
  } catch {
    // Fall back to TSV text output if the CLI emits plain text.
  }

  if (isJson) return parseAgyQuotaSummary(parsedJson, capturedAt);
  return parseAgyUsageTsv(trimmed, capturedAt);
}

export function buildUsageArgv(timeoutMs = DEFAULT_QUOTA_TIMEOUT_MS): string[] {
  const timeoutSeconds = Math.max(1, Math.ceil(timeoutMs / 1000));
  return ["-p", "/usage", "--output-format", "json", "--print-timeout", `${timeoutSeconds}s`];
}

export async function runAgyUsageCli(request: UsageCommandRequest): Promise<UsageCommandResult> {
  if (request.signal.aborted) throw createAbortError();
  installAgyDeathHooks();

  return new Promise<UsageCommandResult>((resolve, reject) => {
    const child = spawn(request.executable, request.argv, {
      cwd: request.cwd,
      env: request.env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
      windowsHide: true,
    });
    trackAgyChild(child);

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;

    const cleanup = () => {
      clearTimeout(timer);
      request.signal.removeEventListener("abort", onAbort);
      untrackAgyChild(child);
    };

    const finishResolve = (result: UsageCommandResult) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };

    const finishReject = (error: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };

    const onAbort = () => {
      killAgyTree(child);
      finishReject(createAbortError());
    };

    const timer = setTimeout(() => {
      killAgyTree(child);
      finishReject(new Error(`agy -p /usage timed out after ${request.timeoutMs}ms.`));
    }, request.timeoutMs);
    timer.unref?.();

    request.signal.addEventListener("abort", onAbort, { once: true });

    child.stdout.on("data", (chunk: Buffer) => {
      if (stdoutBytes >= MAX_OUTPUT_BYTES) return;
      const slice = chunk.subarray(0, MAX_OUTPUT_BYTES - stdoutBytes);
      stdoutChunks.push(slice);
      stdoutBytes += slice.length;
    });

    child.stderr.on("data", (chunk: Buffer) => {
      if (stderrBytes >= MAX_OUTPUT_BYTES) return;
      const slice = chunk.subarray(0, MAX_OUTPUT_BYTES - stderrBytes);
      stderrChunks.push(slice);
      stderrBytes += slice.length;
    });

    child.once("error", error => {
      finishReject(error);
    });

    child.once("close", (code, sig) => {
      const stdout = Buffer.concat(stdoutChunks).toString("utf8");
      const stderr = Buffer.concat(stderrChunks).toString("utf8");
      if (code === 0) {
        finishResolve({ stdout, stderr, exitCode: code });
        return;
      }
      // Prefer structured JSON error message from stdout if present.
      try {
        const parsed = JSON.parse(stdout.trim());
        const envelope = asRecord(parsed);
        const detail = envelope ? extractCliError(envelope) : undefined;
        if (detail) {
          finishReject(new Error(`agy -p /usage failed: ${detail}`));
          return;
        }
      } catch {
        // Stdout is not JSON; fall through to stderr / exit status.
      }
      const stderrText = stderr.trim();
      const reason = stderrText || (sig ? `killed by signal ${sig}` : `exited with code ${code ?? "unknown"}`);
      finishReject(new Error(`agy -p /usage failed: ${reason}`));
    });
  });
}

async function executeUsageQuery(
  options: QueryAntigravityQuotaOptions,
  signal: AbortSignal,
): Promise<AgyQuotaSummary> {
  const state = getState();
  const executable = options.binary ?? state.defaults.binary?.() ?? resolveBinary();
  const cwd = options.cwd ?? state.defaults.cwd?.() ?? process.cwd();
  const env = options.env ?? readAgyNetworkMonitor().env;
  const timeoutMs = options.timeoutMs ?? DEFAULT_QUOTA_TIMEOUT_MS;
  const argv = buildUsageArgv(timeoutMs);
  const runner = options.runUsageCommand ?? runAgyUsageCli;
  const result = await runner({ executable, argv, cwd, env, timeoutMs, signal });
  if (result.exitCode !== null && result.exitCode !== 0) {
    const detail = result.stderr.trim() || `exited with code ${result.exitCode}`;
    throw new Error(`agy -p /usage failed: ${detail}`);
  }
  return parseAgyQuotaOutput(result.stdout, Date.now());
}

export async function queryAntigravityQuota(options: QueryAntigravityQuotaOptions = {}): Promise<AgyQuotaSummary> {
  if (options.signal?.aborted) throw createAbortError();

  const state = getState();
  const maxCacheAgeMs = options.maxCacheAgeMs ?? 0;
  if (
    !options.forceRefresh
    && maxCacheAgeMs > 0
    && state.cachedSummary
    && Date.now() - state.cachedSummary.capturedAt <= maxCacheAgeMs
  ) {
    return { ...state.cachedSummary, cached: true };
  }

  let flight = state.inFlight;
  if (!flight) {
    const controller = new AbortController();
    const promise = executeUsageQuery(options, controller.signal).then((summary) => {
      state.cachedSummary = summary;
      return summary;
    });
    flight = { promise, controller, waiters: 0 };
    state.inFlight = flight;
    void promise.finally(() => {
      if (state.inFlight === flight) state.inFlight = undefined;
    }).catch(() => undefined);
  }

  const activeFlight = flight;
  activeFlight.waiters++;

  const callerSignal = options.signal;
  if (!callerSignal) {
    try {
      return await activeFlight.promise;
    } finally {
      activeFlight.waiters--;
    }
  }

  return new Promise<AgyQuotaSummary>((resolve, reject) => {
    let done = false;
    const onAbort = () => {
      if (done) return;
      done = true;
      activeFlight.waiters--;
      if (activeFlight.waiters <= 0) activeFlight.controller.abort();
      reject(createAbortError());
    };
    callerSignal.addEventListener("abort", onAbort, { once: true });

    activeFlight.promise.then(
      (summary) => {
        if (done) return;
        done = true;
        callerSignal.removeEventListener("abort", onAbort);
        activeFlight.waiters--;
        resolve(summary);
      },
      (error) => {
        if (done) return;
        done = true;
        callerSignal.removeEventListener("abort", onAbort);
        activeFlight.waiters--;
        reject(error);
      },
    );
  });
}

export function ensureAgyQuotaBridge(): AgyQuotaBridge {
  const host = globalThis as Record<symbol, unknown>;
  const bridge: AgyQuotaBridge = {
    queryQuota: queryAntigravityQuota,
    configureDefaults: (defaults) => {
      const state = getState();
      state.defaults = { ...state.defaults, ...defaults };
    },
  };
  host[AGY_ACP_QUOTA_BRIDGE_SYMBOL] = bridge;
  return bridge;
}

ensureAgyQuotaBridge();
