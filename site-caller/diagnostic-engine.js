import { AgentNetwork } from "./runtime/kernel.js";

const ALLOWED_URL_SCHEMES = new Set(["http:", "https:"]);
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);
const MAX_REQUESTS_PER_RUN = 6;
const MAX_REDIRECT_HOPS = 2;
const MAX_LCS_CELLS = 2_000_000;
const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_MANIFEST_BYTES = 256 * 1024;
const MAX_NETWORK_BYTES = 1024 * 1024;

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function isLoopbackHost(hostname) {
  return LOOPBACK_HOSTS.has(String(hostname || "").toLowerCase());
}

function defaultAllowLoopback() {
  try {
    return typeof globalThis.location === "object"
      && globalThis.location !== null
      && isLoopbackHost(globalThis.location.hostname);
  } catch {
    return false;
  }
}

function initialBridgeStatus(manifest) {
  return manifest?.actions?.bridge ? "not_checked" : "not_declared";
}

function splitLinesForDiff(text) {
  const normalized = String(text || "").replace(/\r\n/g, "\n");
  const endsWithNewline = normalized.endsWith("\n");
  const lines = normalized.length === 0 ? [] : normalized.split("\n");
  if (endsWithNewline) {
    lines.pop();
  }
  return { lines, endsWithNewline };
}

/**
 * Generates a git-apply-compatible unified diff with 3 lines of context,
 * handling trailing-newline-only changes and bounding DP memory.
 */
export function createLineDiff(beforeText, afterText, filename) {
  const beforeNorm = String(beforeText || "").replace(/\r\n/g, "\n");
  const afterNorm = String(afterText || "").replace(/\r\n/g, "\n");
  if (beforeNorm === afterNorm) return "";

  const { lines: a, endsWithNewline: beforeEndsNl } = splitLinesForDiff(beforeNorm);
  const { lines: b, endsWithNewline: afterEndsNl } = splitLinesForDiff(afterNorm);
  const m = a.length;
  const n = b.length;

  const sameLines = m === n && a.every((line, idx) => line === b[idx]);
  if (sameLines && beforeEndsNl !== afterEndsNl && m > 0) {
    const startIdx = Math.max(0, m - 3);
    const slice = a.slice(startIdx, m - 1);
    const lastLine = a[m - 1];
    const oldStart = startIdx + 1;
    const count = m - startIdx;
    const out = [
      `--- a/${filename}`,
      `+++ b/${filename}`,
      `@@ -${oldStart},${count} +${oldStart},${count} @@`,
      ...slice.map((line) => ` ${line}`),
      `-${lastLine}`,
      ...(beforeEndsNl ? [] : ["\\ No newline at end of file"]),
      `+${lastLine}`,
      ...(afterEndsNl ? [] : ["\\ No newline at end of file"]),
    ];
    return `${out.join("\n")}\n`;
  }

  let ops;
  if (m * n > MAX_LCS_CELLS) {
    ops = [
      ...a.map((line, idx) => ({ type: "-", text: line, oldLine: idx + 1, newLine: 1 })),
      ...b.map((line, idx) => ({ type: "+", text: line, oldLine: 1, newLine: idx + 1 })),
    ];
  } else {
    const dp = Array.from({ length: m + 1 }, () => new Uint32Array(n + 1));
    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        if (a[i] === b[j]) {
          dp[i][j] = dp[i + 1][j + 1] + 1;
        } else {
          dp[i][j] = dp[i + 1][j] >= dp[i][j + 1] ? dp[i + 1][j] : dp[i][j + 1];
        }
      }
    }

    ops = [];
    let i = 0;
    let j = 0;
    let oldLine = 1;
    let newLine = 1;
    while (i < m && j < n) {
      if (a[i] === b[j]) {
        ops.push({ type: " ", text: a[i], oldLine, newLine });
        i++;
        j++;
        oldLine++;
        newLine++;
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        ops.push({ type: "-", text: a[i], oldLine, newLine });
        i++;
        oldLine++;
      } else {
        ops.push({ type: "+", text: b[j], oldLine, newLine });
        j++;
        newLine++;
      }
    }
    while (i < m) {
      ops.push({ type: "-", text: a[i], oldLine, newLine });
      i++;
      oldLine++;
    }
    while (j < n) {
      ops.push({ type: "+", text: b[j], oldLine, newLine });
      j++;
      newLine++;
    }
  }

  const changeIndices = [];
  for (let k = 0; k < ops.length; k++) {
    if (ops[k].type !== " ") changeIndices.push(k);
  }
  if (changeIndices.length === 0) return "";

  const CONTEXT = 3;
  const hunks = [];
  let start = Math.max(0, changeIndices[0] - CONTEXT);
  let end = Math.min(ops.length - 1, changeIndices[0] + CONTEXT);

  for (let idx = 1; idx < changeIndices.length; idx++) {
    const nextStart = Math.max(0, changeIndices[idx] - CONTEXT);
    const nextEnd = Math.min(ops.length - 1, changeIndices[idx] + CONTEXT);
    if (nextStart <= end + 1) {
      end = nextEnd;
    } else {
      hunks.push([start, end]);
      start = nextStart;
      end = nextEnd;
    }
  }
  hunks.push([start, end]);

  const out = [`--- a/${filename}`, `+++ b/${filename}`];
  for (let hIdx = 0; hIdx < hunks.length; hIdx++) {
    const [hStart, hEnd] = hunks[hIdx];
    const slice = ops.slice(hStart, hEnd + 1);
    let oldCount = 0;
    let newCount = 0;
    let firstOld = null;
    let firstNew = null;
    for (const op of slice) {
      if (op.type !== "+") {
        if (firstOld === null) firstOld = op.oldLine;
        oldCount++;
      }
      if (op.type !== "-") {
        if (firstNew === null) firstNew = op.newLine;
        newCount++;
      }
    }
    if (firstOld === null) {
      firstOld = Math.max(0, (slice[0]?.oldLine || 1) - 1);
    }
    if (firstNew === null) {
      firstNew = Math.max(0, (slice[0]?.newLine || 1) - 1);
    }
    out.push(`@@ -${firstOld},${oldCount} +${firstNew},${newCount} @@`);
    for (const op of slice) {
      out.push(`${op.type}${op.text}`);
      if (op.type === "-" && op.oldLine === m && !beforeEndsNl) {
        out.push("\\ No newline at end of file");
      } else if (op.type === "+" && op.newLine === n && !afterEndsNl) {
        out.push("\\ No newline at end of file");
      } else if (op.type === " " && op.oldLine === m && op.newLine === n && (!beforeEndsNl || !afterEndsNl)) {
        out.push("\\ No newline at end of file");
      }
    }
  }

  return `${out.join("\n")}\n`;
}

function scrubString(value, maxLen = 1200) {
  let text = String(value)
    .replace(/([a-z][a-z0-9+.-]*:\/\/)([^/@?#\s]+)@/gi, "$1[REDACTED]@")
    .replace(/([?&][^=\s#]+=)([^&#\s]+)/gi, "$1[REDACTED]")
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]")
    .replace(/\bAIza[A-Za-z0-9_-]{20,}\b/g, "[REDACTED]")
    .replace(/\bsk-[A-Za-z0-9_-]{16,}\b/g, "[REDACTED]")
    .replace(/("(?:[^"]*(?:key|token|secret|authorization|cookie|credential|password)[^"]*)"\s*:\s*")([^"]*)(")/gi, "$1[REDACTED]$3");
  if (text.length > maxLen) {
    text = `${text.slice(0, maxLen)}… [truncated]`;
  }
  return text;
}

export function redactUrlForReport(rawUrl) {
  let text = String(rawUrl || "").trim();
  if (!text) return "";
  text = text.replace(/([a-z][a-z0-9+.-]*:\/\/)([^/@?#\s]+)@/gi, "$1[REDACTED]@");
  const qIdx = text.indexOf("?");
  const hIdx = text.indexOf("#");
  if (qIdx !== -1 && (hIdx === -1 || qIdx < hIdx)) {
    const suffix = hIdx !== -1 ? "#[REDACTED_FRAGMENT]" : "";
    text = `${text.slice(0, qIdx)}?[REDACTED_QUERY]${suffix}`;
  } else if (hIdx !== -1) {
    text = `${text.slice(0, hIdx)}#[REDACTED_FRAGMENT]`;
  }
  return scrubString(text, 300);
}

export function validateUrlPolicy(parsed, options = {}) {
  const allowLoopback = options.allowLoopback ?? defaultAllowLoopback();
  if (!ALLOWED_URL_SCHEMES.has(parsed.protocol)) {
    return { ok: false, reason: `Unsupported scheme "${parsed.protocol}". Use https:// (or http:// only for local loopback dev).` };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, reason: "URLs containing embedded username/password credentials are not allowed." };
  }
  if (parsed.search || parsed.hash) {
    return { ok: false, reason: "Query strings and URL fragments are not allowed in Profile 0.3 discovery URLs." };
  }
  if (parsed.protocol === "http:" && !(allowLoopback && isLoopbackHost(parsed.hostname))) {
    return {
      ok: false,
      reason: `Plain http:// is disallowed for "${parsed.hostname}". Public peers must use https://.`,
    };
  }
  return { ok: true };
}

export function parsePeerUrl(rawUrl, options = {}) {
  const input = String(rawUrl || "").trim();
  let parsed;
  try {
    parsed = new URL(input);
  } catch {
    return { ok: false, reason: `Invalid URL "${redactUrlForReport(input)}". Provide a full https:// peer network URL.` };
  }
  const policy = validateUrlPolicy(parsed, options);
  if (!policy.ok) return policy;

  const segments = parsed.pathname.split("/").filter(Boolean);
  if (segments.length === 0) {
    return {
      ok: false,
      reason: `URL "${redactUrlForReport(input)}" is missing the trailing network name (e.g., https://peerpatch-peer.pages.dev/camp_gear_helper).`,
    };
  }
  const networkName = segments[segments.length - 1];
  const baseSegments = segments.slice(0, -1);
  const basePath = baseSegments.length ? `/${baseSegments.join("/")}/` : "/";
  const siteBase = `${parsed.origin}${basePath}`;
  return {
    ok: true,
    url: `${parsed.origin}${basePath}${networkName}`,
    origin: parsed.origin,
    siteBase,
    networkName,
    manifestUrl: `${siteBase}agent-manifest.json`,
  };
}

export function validateDerivedUrl(rawHref, baseHref, options = {}) {
  const target = String(rawHref || "").trim();
  if (!target) {
    return { ok: false, reason: "Derived URL is empty." };
  }
  let parsed;
  try {
    parsed = new URL(target, baseHref);
  } catch {
    return { ok: false, reason: `Invalid derived URL "${redactUrlForReport(target)}".` };
  }
  const policy = validateUrlPolicy(parsed, options);
  if (!policy.ok) return policy;
  return {
    ok: true,
    href: parsed.href,
    origin: parsed.origin,
  };
}

export function validateNetworkSchema(networkJson) {
  if (!isPlainObject(networkJson)) {
    return { ok: false, reason: "Network root must be a JSON object." };
  }
  if (!Array.isArray(networkJson.tools)) {
    return { ok: false, reason: "Network JSON must contain a tools[] array." };
  }
  for (let i = 0; i < networkJson.tools.length; i++) {
    const item = networkJson.tools[i];
    if (!isPlainObject(item) || typeof item.name !== "string" || !item.name.trim()) {
      return { ok: false, reason: `tools[${i}] must be an object with a non-empty string name.` };
    }
    if (item.tools !== undefined && !Array.isArray(item.tools)) {
      return {
        ok: false,
        reason: `Agent "${item.name}" has invalid tools field (expected array, got ${item.tools === null ? "null" : typeof item.tools}).`,
      };
    }
  }
  return { ok: true };
}

function sanitizePatchMetadata(patch) {
  if (!isPlainObject(patch)) return null;
  return {
    targetFile: typeof patch.targetFile === "string" ? scrubString(patch.targetFile, 200) : "unknown",
    description: typeof patch.description === "string" ? scrubString(patch.description, 400) : "",
    hasPatchedContent: Boolean(patch.patchedContent),
    diffOmittedFromSanitizedReport: Boolean(patch.diff),
  };
}

function sanitizeReportItem(report) {
  if (!isPlainObject(report)) return null;
  const allowReport = {
    ok: typeof report.ok === "boolean" ? report.ok : undefined,
    status: report.status,
    faultClass: report.faultClass ?? null,
    isSampleReplay: Boolean(report.isSampleReplay),
    source: report.source || (report.isSampleReplay ? "sample" : "live"),
    runId: report.runId,
    checkedAt: report.checkedAt,
    peerUrl: typeof report.peerUrl === "string" ? redactUrlForReport(report.peerUrl) : undefined,
    origin: typeof report.origin === "string" ? scrubString(report.origin, 200) : undefined,
    manifestUrl: typeof report.manifestUrl === "string" ? redactUrlForReport(report.manifestUrl) : undefined,
    networkUrl: typeof report.networkUrl === "string" ? redactUrlForReport(report.networkUrl) : undefined,
    frontAgent: typeof report.frontAgent === "string" ? scrubString(report.frontAgent, 120) : undefined,
    brand: typeof report.brand === "string" ? scrubString(report.brand, 120) : undefined,
    summary: typeof report.summary === "string" ? scrubString(report.summary, 600) : "",
    owner: typeof report.owner === "string" ? scrubString(report.owner, 240) : "",
    callerSuggestion: typeof report.callerSuggestion === "string" ? scrubString(report.callerSuggestion, 300) : undefined,
    artifactChecks: report.artifactChecks,
    actionBridgeStatus: report.actionBridgeStatus,
    consentStatus: report.consentStatus,
    executionStatus: report.executionStatus,
    testedCapabilities: Array.isArray(report.testedCapabilities)
      ? report.testedCapabilities.map((c) => scrubString(c, 120))
      : [],
    availableNetworks: Array.isArray(report.availableNetworks)
      ? report.availableNetworks.slice(0, 20).map((n) => ({
        name: scrubString(n?.name || "", 120),
        url: redactUrlForReport(n?.url || ""),
      }))
      : undefined,
    evidence: Array.isArray(report.evidence)
      ? report.evidence.slice(0, 30).map((ev) => ({
        step: scrubString(ev?.step || "", 100),
        url: redactUrlForReport(ev?.url || ""),
        field: ev?.field ? scrubString(ev.field, 120) : undefined,
        detail: scrubString(ev?.detail || "", 500),
      }))
      : [],
    patch: sanitizePatchMetadata(report.patch),
  };
  return JSON.parse(JSON.stringify(allowReport));
}

/**
 * Strict allowlist sanitizer for exported reports and LLM tool responses.
 * Excludes raw manifest/network bodies and raw patch diffs/patchedContent.
 */
export function sanitizeReport(input) {
  if (!isPlainObject(input)) return {};
  if ("latestReport" in input || "timeline" in input) {
    const out = {
      ok: typeof input.ok === "boolean" ? input.ok : undefined,
      targetUrl: typeof input.targetUrl === "string" ? redactUrlForReport(input.targetUrl) : undefined,
      latestReport: input.latestReport ? sanitizeReportItem(input.latestReport) : null,
      timeline: Array.isArray(input.timeline)
        ? input.timeline.slice(-40).map((entry) => ({
          timestamp: entry?.timestamp,
          runId: entry?.runId,
          source: entry?.source,
          targetKey: typeof entry?.targetKey === "string" ? redactUrlForReport(entry.targetKey) : undefined,
          stage: scrubString(entry?.stage || "", 60),
          status: scrubString(entry?.status || "", 40),
          origin: typeof entry?.origin === "string" ? scrubString(entry.origin, 200) : "",
          detail: scrubString(entry?.detail || "", 500),
        }))
        : [],
    };
    return JSON.parse(JSON.stringify(out));
  }
  return sanitizeReportItem(input) || {};
}

class DiagnosticPolicyError extends Error {
  constructor(faultClass, message, url = "", extra = {}) {
    super(message);
    this.faultClass = faultClass;
    this.url = url;
    this.extra = extra;
  }
}

async function readResponseTextWithLimit(resp, maxBytes) {
  if (!resp.body || typeof resp.body.getReader !== "function") {
    const text = await resp.text();
    const size = new TextEncoder().encode(text).byteLength;
    if (size > maxBytes) {
      throw new Error(`Response exceeded size limit (${size} > ${maxBytes} bytes).`);
    }
    return text;
  }

  const reader = resp.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        try { await reader.cancel("Exceeded response byte limit"); } catch {}
        throw new Error(`Response exceeded size limit (> ${maxBytes} bytes).`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8").decode(combined);
}

export class PeerDiagnosticEngine {
  constructor() {
    this.targetUrl = "https://peerpatch-peer.pages.dev/camp_gear_helper";
    this.latestReport = null;
    this.timeline = [];
    this.listeners = new Set();
    this.onAuthorizeOutbound = null;
    this.runCounter = 0;
    this.latestRunId = 0;
  }

  subscribe(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  emit() {
    const state = this.getState();
    for (const fn of this.listeners) {
      try {
        fn(state);
      } catch (err) {
        console.error("PeerPatch listener error", err);
      }
    }
  }

  getState() {
    return {
      targetUrl: this.targetUrl,
      latestReport: this.latestReport,
      timeline: [...this.timeline],
    };
  }

  pushTimeline(stage, status, detail, origin = "", meta = {}) {
    this.timeline.push({
      timestamp: new Date().toISOString(),
      stage,
      status,
      origin,
      source: meta.source || "live",
      runId: meta.runId ?? this.latestRunId,
      targetKey: meta.targetKey || "",
      detail,
    });
    if (this.timeline.length > 40) {
      this.timeline.shift();
    }
    this.emit();
  }

  recordRuntimeEvent(stage, status, detail, origin = "", targetKey = "", runId = undefined) {
    this.pushTimeline(stage, status, detail, origin, {
      source: "live",
      runId: runId ?? this.latestRunId,
      targetKey: redactUrlForReport(targetKey || this.targetUrl),
    });
  }

  async authorizeOutbound(request) {
    if (request.initiator === "model" || request.crossOriginFromTarget) {
      if (typeof this.onAuthorizeOutbound !== "function") {
        return false;
      }
      try {
        return Boolean(await this.onAuthorizeOutbound(request));
      } catch {
        return false;
      }
    }
    return true;
  }

  async fetchNoStore(url, options = {}) {
    return fetch(url, {
      cache: "no-store",
      credentials: "omit",
      referrerPolicy: "no-referrer",
      redirect: "manual",
      signal: options.signal,
    });
  }

  hasPriorLiveFailure(targetKey) {
    for (let i = this.timeline.length - 1; i >= 0; i--) {
      const entry = this.timeline[i];
      if (
        entry.source === "live"
        && entry.targetKey === targetKey
        && (entry.stage === "Diagnose" || entry.stage === "Retest")
        && (entry.status === "failed" || entry.status === "passed")
      ) {
        return entry.status === "failed";
      }
    }
    return false;
  }

  commitReport(runId, report, timelineStage, timelineStatus, timelineDetail, origin, targetKey) {
    if (this.latestRunId !== runId) {
      return report;
    }
    this.latestReport = report;
    if (timelineStage) {
      this.pushTimeline(timelineStage, timelineStatus, timelineDetail || report.summary, origin, {
        source: "live",
        runId,
        targetKey,
      });
    } else {
      this.emit();
    }
    return report;
  }

  async diagnose(peerUrlInput, options = {}) {
    const initiator = options.initiator === "model" ? "model" : "visitor";
    const allowLoopback = options.allowLoopback;
    const runId = ++this.runCounter;
    this.latestRunId = runId;

    const rawTarget = (peerUrlInput || this.targetUrl || "").trim();
    const parsed = parsePeerUrl(rawTarget, { allowLoopback });

    if (!parsed.ok) {
      const safeTarget = redactUrlForReport(rawTarget);
      const report = {
        status: "broken",
        faultClass: "invalid_peer_url",
        source: "live",
        runId,
        checkedAt: new Date().toISOString(),
        peerUrl: safeTarget,
        summary: parsed.reason,
        owner: "Caller Site Developer (fix the target network URL)",
        artifactChecks: "failed",
        actionBridgeStatus: "not_declared",
        consentStatus: "not_requested",
        executionStatus: "not_run",
        testedCapabilities: [],
        evidence: [{ step: "URL parse", url: safeTarget, detail: parsed.reason }],
        patch: null,
      };
      this.targetUrl = safeTarget;
      return this.commitReport(runId, report, "Diagnose", "failed", report.summary, safeTarget, safeTarget);
    }

    const targetKey = parsed.url;
    this.targetUrl = parsed.url;
    let consentStatus = "not_requested";
    let bridgeStatusBeforeCheck = "not_declared";

    try {
      if (initiator === "model") {
        const approved = await this.authorizeOutbound({
          initiator: "model",
          origin: parsed.origin,
          url: parsed.manifestUrl,
          purpose: `Inspect Agentic Web artifacts for ${parsed.url}`,
          crossOriginFromTarget: false,
        });
        if (!approved) {
          const report = {
            status: "cancelled",
            faultClass: "probe_declined",
            source: "live",
            runId,
            checkedAt: new Date().toISOString(),
            peerUrl: parsed.url,
            origin: parsed.origin,
            manifestUrl: parsed.manifestUrl,
            summary: `Outbound probe to ${parsed.origin} was declined before any network request was sent.`,
            owner: "Visitor Consent Boundary",
            artifactChecks: "failed",
            actionBridgeStatus: "not_declared",
            consentStatus: "declined",
            executionStatus: "not_run",
            testedCapabilities: [],
            evidence: [
              {
                step: "Outbound authorization",
                url: parsed.manifestUrl,
                detail: "Model-initiated probe declined before network fetch; 0 requests sent.",
              },
            ],
            patch: null,
          };
          return this.commitReport(runId, report, "Consent", "declined", report.summary, parsed.origin, targetKey);
        }
        consentStatus = "allowed";
      }

      const hadPriorFailure = this.hasPriorLiveFailure(targetKey);
      if (this.latestRunId !== runId) {
        return { status: "cancelled", faultClass: "superseded_run", runId };
      }
      this.pushTimeline(
        hadPriorFailure ? "Retest" : "Connect",
        "running",
        `Fetching ${parsed.manifestUrl} from browser`,
        parsed.origin,
        { source: "live", runId, targetKey },
      );

      let requestCount = 0;
      const guardedFetch = async (initialUrl, { maxBytes }) => {
        let currentUrl = initialUrl;
        let resolutionMode = "direct";
        for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
          if (requestCount >= MAX_REQUESTS_PER_RUN) {
            throw new Error(`Exceeded maximum ${MAX_REQUESTS_PER_RUN} requests for a single diagnostic run.`);
          }
          requestCount++;
          const currentOrigin = new URL(currentUrl).origin;

          const controller = new AbortController();
          const timeoutPromise = new Promise((_, reject) => {
            const timer = setTimeout(() => {
              const err = new Error(`Request timed out after ${DEFAULT_TIMEOUT_MS}ms`);
              controller.abort(err);
              reject(err);
            }, DEFAULT_TIMEOUT_MS);
            controller.signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
          });

          let timerCleared = false;
          const fullTimer = setTimeout(() => {
            if (!timerCleared) {
              controller.abort(new Error(`Request timed out after ${DEFAULT_TIMEOUT_MS}ms`));
            }
          }, DEFAULT_TIMEOUT_MS);

          try {
            const runFetchAndRead = async () => {
              const resp = await this.fetchNoStore(currentUrl, {
                maxBytes,
                timeoutMs: DEFAULT_TIMEOUT_MS,
                signal: controller.signal,
              });

              if (resp.type === "opaqueredirect") {
                try { await resp.body?.cancel(); } catch {}
                const parsedCurrent = new URL(currentUrl);
                if (
                  hop < MAX_REDIRECT_HOPS
                  && parsedCurrent.pathname.endsWith(".html")
                  && parsedCurrent.pathname.length > 5
                ) {
                  parsedCurrent.pathname = parsedCurrent.pathname.slice(0, -5);
                  return { redirectTo: parsedCurrent.href, mode: "extensionless_fallback" };
                }
                throw new DiagnosticPolicyError(
                  "derived_url_blocked",
                  `Blocked opaque redirect from ${currentUrl} because browser hides the destination origin.`,
                  currentUrl,
                );
              }

              if (resp.status >= 300 && resp.status < 400) {
                const loc = resp.headers?.get?.("location");
                try { await resp.body?.cancel(); } catch {}
                if (hop >= MAX_REDIRECT_HOPS) {
                  throw new DiagnosticPolicyError(
                    "derived_url_blocked",
                    `Exceeded maximum ${MAX_REDIRECT_HOPS} redirect hops starting from ${initialUrl}.`,
                    currentUrl,
                  );
                }
                if (!loc) {
                  throw new DiagnosticPolicyError(
                    "derived_url_blocked",
                    `HTTP ${resp.status} redirect from ${currentUrl} had no Location header.`,
                    currentUrl,
                  );
                }
                const hopPolicy = validateDerivedUrl(loc, currentUrl, { allowLoopback });
                if (!hopPolicy.ok) {
                  throw new DiagnosticPolicyError(
                    "derived_url_blocked",
                    `Blocked unsafe redirect target: ${hopPolicy.reason}`,
                    redactUrlForReport(loc),
                  );
                }
                let hopMode = "same_origin_redirect";
                if (hopPolicy.origin !== currentOrigin) {
                  const approved = await this.authorizeOutbound({
                    initiator,
                    origin: hopPolicy.origin,
                    url: hopPolicy.href,
                    purpose: `Follow cross-origin HTTP redirect from ${currentUrl}`,
                    crossOriginFromTarget: true,
                  });
                  if (!approved) {
                    consentStatus = "declined";
                    throw new DiagnosticPolicyError(
                      "derived_origin_blocked",
                      `Blocked cross-origin redirect to ${hopPolicy.origin} (${hopPolicy.href}) without explicit authorization.`,
                      hopPolicy.href,
                      { origin: hopPolicy.origin },
                    );
                  }
                  consentStatus = "allowed";
                  hopMode = "cross_origin_redirect";
                }
                return { redirectTo: hopPolicy.href, mode: hopMode };
              }

              const text = resp.ok ? await readResponseTextWithLimit(resp, maxBytes) : "";
              return { resp, text, finalUrl: currentUrl, resolutionMode };
            };

            const outcome = await Promise.race([runFetchAndRead(), timeoutPromise]);
            if (outcome.redirectTo) {
              currentUrl = outcome.redirectTo;
              if (resolutionMode !== "cross_origin_redirect") {
                resolutionMode = outcome.mode || resolutionMode;
              }
              continue;
            }
            return outcome;
          } finally {
            timerCleared = true;
            clearTimeout(fullTimer);
            if (!controller.signal.aborted) {
              controller.abort("done");
            }
          }
        }
      };

      const evidence = [];

      // 1. Fetch agent-manifest.json
      let manifestResult;
      try {
        manifestResult = await guardedFetch(parsed.manifestUrl, {
          maxBytes: MAX_MANIFEST_BYTES,
          targetOrigin: parsed.origin,
        });
      } catch (err) {
        if (err instanceof DiagnosticPolicyError) {
          evidence.push({ step: "Fetch manifest", url: err.url || parsed.manifestUrl, detail: err.message });
          const report = {
            status: "broken",
            faultClass: err.faultClass,
            source: "live",
            runId,
            checkedAt: new Date().toISOString(),
            peerUrl: parsed.url,
            origin: parsed.origin,
            manifestUrl: parsed.manifestUrl,
            summary: err.message,
            owner: "Peer Site Host / Visitor Consent Boundary",
            artifactChecks: "failed",
            actionBridgeStatus: "not_declared",
            consentStatus,
            executionStatus: "not_run",
            testedCapabilities: [],
            evidence,
            patch: null,
          };
          return this.commitReport(runId, report, "Diagnose", "failed", report.summary, err.extra?.origin || parsed.origin, targetKey);
        }

        const msg = err instanceof Error ? err.message : String(err);
        evidence.push({
          step: "Fetch manifest",
          url: parsed.manifestUrl,
          detail: `Browser fetch threw: ${msg} (origin offline or missing Access-Control-Allow-Origin header).`,
        });
        const report = {
          status: "broken",
          faultClass: "cors_or_unreachable",
          source: "live",
          runId,
          checkedAt: new Date().toISOString(),
          peerUrl: parsed.url,
          origin: parsed.origin,
          manifestUrl: parsed.manifestUrl,
          summary: `Cannot fetch ${parsed.manifestUrl} from this browser origin (${msg}). Either the peer server is down or CORS headers are missing on agent-manifest.json.`,
          owner: "Peer Site Host / Operator (cannot be auto-patched remotely)",
          artifactChecks: "failed",
          actionBridgeStatus: "not_declared",
          consentStatus,
          executionStatus: "not_run",
          testedCapabilities: [],
          evidence,
          patch: {
            targetFile: "Static hosting headers on peer origin (reference advice, not auto-applied)",
            description: "Ensure public agent files return Access-Control-Allow-Origin: * (or serve locally with serve_site.mjs).",
            diff: [
              "# Example static header rule for public agent artifacts:",
              "/agent-manifest.json",
              "  Access-Control-Allow-Origin: *",
              "/*.network.json",
              "  Access-Control-Allow-Origin: *",
            ].join("\n"),
            patchedContent: null,
          },
        };
        return this.commitReport(runId, report, "Diagnose", "failed", report.summary, parsed.origin, targetKey);
      }

      const manifestResp = manifestResult.resp;
      if (!manifestResp.ok) {
        evidence.push({
          step: "Fetch manifest",
          url: parsed.manifestUrl,
          detail: `HTTP ${manifestResp.status} ${manifestResp.statusText}`,
        });
        const report = {
          status: "broken",
          faultClass: "manifest_http_error",
          source: "live",
          runId,
          checkedAt: new Date().toISOString(),
          peerUrl: parsed.url,
          origin: parsed.origin,
          manifestUrl: parsed.manifestUrl,
          summary: `Manifest endpoint returned HTTP ${manifestResp.status} at ${parsed.manifestUrl}.`,
          owner: "Peer Site Owner",
          artifactChecks: "failed",
          actionBridgeStatus: "not_declared",
          consentStatus,
          executionStatus: "not_run",
          testedCapabilities: [],
          evidence,
          patch: null,
        };
        return this.commitReport(runId, report, "Diagnose", "failed", report.summary, parsed.origin, targetKey);
      }

      let manifest;
      try {
        manifest = JSON.parse(manifestResult.text);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        evidence.push({
          step: "Parse manifest JSON",
          url: parsed.manifestUrl,
          detail: `Invalid JSON: ${msg}`,
        });
        const report = {
          status: "broken",
          faultClass: "invalid_manifest_json",
          source: "live",
          runId,
          checkedAt: new Date().toISOString(),
          peerUrl: parsed.url,
          origin: parsed.origin,
          manifestUrl: parsed.manifestUrl,
          summary: `agent-manifest.json is not valid JSON (${msg}).`,
          owner: "Peer Site Owner (agent-manifest.json)",
          artifactChecks: "failed",
          actionBridgeStatus: "not_declared",
          consentStatus,
          executionStatus: "not_run",
          testedCapabilities: [],
          evidence,
          patch: null,
        };
        return this.commitReport(runId, report, "Diagnose", "failed", report.summary, parsed.origin, targetKey);
      }

      const validManifestShape = isPlainObject(manifest)
        && Array.isArray(manifest.networks)
        && manifest.networks.every((entry) => isPlainObject(entry))
        && (manifest.actions === undefined || (
          isPlainObject(manifest.actions)
          && (manifest.actions.agentTools === undefined || Array.isArray(manifest.actions.agentTools))
        ));

      if (!validManifestShape) {
        evidence.push({
          step: "Validate manifest schema",
          url: parsed.manifestUrl,
          detail: "Manifest root must be a JSON object with a networks array of objects (and actions.agentTools array if present).",
        });
        const report = {
          status: "broken",
          faultClass: "invalid_manifest_schema",
          source: "live",
          runId,
          checkedAt: new Date().toISOString(),
          peerUrl: parsed.url,
          origin: parsed.origin,
          manifestUrl: parsed.manifestUrl,
          summary: "agent-manifest.json is valid JSON but does not match expected schema (expected networks array of objects).",
          owner: "Peer Site Owner (agent-manifest.json)",
          artifactChecks: "failed",
          actionBridgeStatus: initialBridgeStatus(manifest),
          consentStatus,
          executionStatus: "not_run",
          testedCapabilities: [],
          evidence,
          patch: null,
        };
        return this.commitReport(runId, report, "Diagnose", "failed", report.summary, parsed.origin, targetKey);
      }

      bridgeStatusBeforeCheck = initialBridgeStatus(manifest);
      const networks = manifest.networks;
      evidence.push({
        step: "Fetch manifest",
        url: parsed.manifestUrl,
        detail: `HTTP ${manifestResp.status}; declared networks: ${networks.map((n) => n.name || "(unnamed)").join(", ") || "(none)"}`,
      });

      // 2. Fault Class 1: Exact network name mismatch
      const matchedIndex = networks.findIndex((n) => n.name === parsed.networkName);
      if (matchedIndex === -1) {
        const availableNetworks = networks
          .filter((n) => typeof n.name === "string" && n.name.length > 0)
          .map((n) => ({
            name: n.name,
            url: `${parsed.siteBase}${n.name}`,
          }));

        if (networks.length === 1 && typeof networks[0]?.name === "string" && networks[0].name.length > 0) {
          const foundName = networks[0].name;
          evidence.push({
            step: "Match network name",
            url: parsed.manifestUrl,
            field: "networks[0].name",
            detail: `Requested network "${parsed.networkName}" not found; single declared network is "${foundName}". Profile 0.3 §3.2 requires exact match and fails closed.`,
          });

          const patchedManifest = cloneJson(manifest);
          patchedManifest.networks[0].name = parsed.networkName;
          const beforePretty = `${JSON.stringify(manifest, null, 2)}\n`;
          const afterPretty = `${JSON.stringify(patchedManifest, null, 2)}\n`;

          const report = {
            status: "broken",
            faultClass: "manifest_name_mismatch",
            source: "live",
            runId,
            checkedAt: new Date().toISOString(),
            peerUrl: parsed.url,
            origin: parsed.origin,
            manifestUrl: parsed.manifestUrl,
            availableNetworks,
            summary: `Manifest network name mismatch: URL asks for "${parsed.networkName}", but ${parsed.manifestUrl} declares networks[0].name = "${foundName}".`,
            owner: "Peer Site Owner (agent-manifest.json) — or Caller Site Developer if URL is mistyped",
            callerSuggestion: `If "${foundName}" is the intended peer network, update your caller URL to ${parsed.siteBase}${foundName}.`,
            artifactChecks: "failed",
            actionBridgeStatus: bridgeStatusBeforeCheck,
            consentStatus,
            executionStatus: "not_run",
            testedCapabilities: [],
            evidence,
            patch: {
              targetFile: "agent-manifest.json",
              description: `Update networks[0].name from "${foundName}" to "${parsed.networkName}" so exact resolution succeeds (or update caller URL to ${parsed.siteBase}${foundName}).`,
              diff: createLineDiff(beforePretty, afterPretty, "agent-manifest.json"),
              patchedContent: afterPretty,
            },
          };
          if (this.latestRunId !== runId) return report;
          this.latestReport = report;
          this.pushTimeline("Diagnose", "failed", report.summary, parsed.origin, { source: "live", runId, targetKey });
          this.pushTimeline("Patch", "ready", "Generated unified diff for agent-manifest.json", parsed.origin, { source: "live", runId, targetKey });
          return report;
        }

        evidence.push({
          step: "Match network name",
          url: parsed.manifestUrl,
          field: "networks",
          detail: `Requested network "${parsed.networkName}" not found among ${networks.length} declared network(s): ${availableNetworks.map((n) => n.name).join(", ") || "(none)"}.`,
        });

        const report = {
          status: "broken",
          faultClass: "manifest_name_mismatch",
          source: "live",
          runId,
          checkedAt: new Date().toISOString(),
          peerUrl: parsed.url,
          origin: parsed.origin,
          manifestUrl: parsed.manifestUrl,
          availableNetworks,
          summary: `Requested network "${parsed.networkName}" was not found in ${parsed.manifestUrl} (${networks.length} networks declared). Cannot auto-rename an arbitrary entry without risking breaking other callers.`,
          owner: "Ambiguous — Caller URL or Peer Site Owner",
          callerSuggestion: availableNetworks.length
            ? `Choose one of the declared peer URLs: ${availableNetworks.map((n) => n.url).join(", ")}`
            : "Peer manifest declares no named networks.",
          artifactChecks: "failed",
          actionBridgeStatus: bridgeStatusBeforeCheck,
          consentStatus,
          executionStatus: "not_run",
          testedCapabilities: [],
          evidence,
          patch: null,
        };
        return this.commitReport(runId, report, "Diagnose", "failed", report.summary, parsed.origin, targetKey);
      }

      const networkEntry = networks[matchedIndex];
      const declaredHocon = typeof networkEntry.hocon === "string" ? networkEntry.hocon : "";
      const hoconPolicy = validateDerivedUrl(declaredHocon, parsed.siteBase, { allowLoopback });

      if (!hoconPolicy.ok) {
        evidence.push({
          step: "Validate derived hocon URL",
          url: redactUrlForReport(declaredHocon) || parsed.manifestUrl,
          field: `networks[${matchedIndex}].hocon`,
          detail: `Blocked unsafe or invalid hocon URL "${redactUrlForReport(declaredHocon)}": ${hoconPolicy.reason}`,
        });
        const report = {
          status: "broken",
          faultClass: "derived_url_blocked",
          source: "live",
          runId,
          checkedAt: new Date().toISOString(),
          peerUrl: parsed.url,
          origin: parsed.origin,
          manifestUrl: parsed.manifestUrl,
          summary: `Blocked unsafe hocon target "${redactUrlForReport(declaredHocon)}": ${hoconPolicy.reason}`,
          owner: "Peer Site Owner (agent-manifest.json)",
          artifactChecks: "failed",
          actionBridgeStatus: bridgeStatusBeforeCheck,
          consentStatus,
          executionStatus: "not_run",
          testedCapabilities: [],
          evidence,
          patch: null,
        };
        return this.commitReport(runId, report, "Diagnose", "failed", report.summary, parsed.origin, targetKey);
      }

      const hoconUrl = hoconPolicy.href;
      if (hoconPolicy.origin !== parsed.origin) {
        const crossApproved = await this.authorizeOutbound({
          initiator,
          origin: hoconPolicy.origin,
          url: hoconUrl,
          purpose: `Fetch cross-origin network file declared by ${parsed.manifestUrl}`,
          crossOriginFromTarget: true,
        });
        if (!crossApproved) {
          evidence.push({
            step: "Cross-origin hocon authorization",
            url: hoconUrl,
            field: `networks[${matchedIndex}].hocon`,
            detail: `Manifest redirects network file to different origin ${hoconPolicy.origin}; cross-origin fetch was declined before sending any request.`,
          });
          const report = {
            status: "broken",
            faultClass: "derived_origin_blocked",
            source: "live",
            runId,
            checkedAt: new Date().toISOString(),
            peerUrl: parsed.url,
            origin: parsed.origin,
            manifestUrl: parsed.manifestUrl,
            networkUrl: hoconUrl,
            summary: `Blocked cross-origin hocon redirect to ${hoconPolicy.origin} (${hoconUrl}) without explicit authorization.`,
            owner: "Peer Site Owner / Visitor Consent Boundary",
            artifactChecks: "failed",
            actionBridgeStatus: bridgeStatusBeforeCheck,
            consentStatus: "declined",
            executionStatus: "not_run",
            testedCapabilities: [],
            evidence,
            patch: null,
          };
          return this.commitReport(runId, report, "Diagnose", "failed", report.summary, hoconPolicy.origin, targetKey);
        }
        consentStatus = "allowed";
      }

      // Fetch optional same-origin links.json early so conventional fallback verification can use it
      const symbolicLinks = new Set();
      const linksPolicy = validateDerivedUrl("./links.json", parsed.siteBase, { allowLoopback });
      if (linksPolicy.ok && linksPolicy.origin === parsed.origin) {
        try {
          const linksResult = await guardedFetch(linksPolicy.href, {
            maxBytes: MAX_MANIFEST_BYTES,
            targetOrigin: parsed.origin,
          });
          if (linksResult.resp.ok) {
            const linksJson = JSON.parse(linksResult.text);
            const perNet = linksJson?.networks?.[parsed.networkName];
            if (isPlainObject(perNet)) {
              for (const key of Object.keys(perNet)) symbolicLinks.add(key);
            }
          }
        } catch {
          // links.json is optional
        }
      }

      const declaredActions = new Set(
        (manifest.actions?.agentTools || [])
          .filter((name) => typeof name === "string")
          .map((name) => `website_${name}`),
      );

      // 3. Fault Class 2: Missing or unreachable network definition file
      let networkResp = null;
      let networkRawText = "";
      let hoconFetchError = "";
      try {
        const netRes = await guardedFetch(hoconUrl, {
          maxBytes: MAX_NETWORK_BYTES,
          targetOrigin: hoconPolicy.origin,
        });
        networkResp = netRes.resp;
        networkRawText = netRes.text;
      } catch (err) {
        if (err instanceof DiagnosticPolicyError) {
          evidence.push({ step: "Fetch network definition", url: err.url || hoconUrl, detail: err.message });
          const report = {
            status: "broken",
            faultClass: err.faultClass,
            source: "live",
            runId,
            checkedAt: new Date().toISOString(),
            peerUrl: parsed.url,
            origin: parsed.origin,
            manifestUrl: parsed.manifestUrl,
            networkUrl: hoconUrl,
            summary: err.message,
            owner: "Peer Site Owner / Visitor Consent Boundary",
            artifactChecks: "failed",
            actionBridgeStatus: bridgeStatusBeforeCheck,
            consentStatus,
            executionStatus: "not_run",
            testedCapabilities: [],
            evidence,
            patch: null,
          };
          return this.commitReport(runId, report, "Diagnose", "failed", report.summary, err.extra?.origin || parsed.origin, targetKey);
        }
        hoconFetchError = err instanceof Error ? err.message : String(err);
      }

      if (hoconFetchError || !networkResp?.ok) {
        const statusText = hoconFetchError
          ? `fetch error (${hoconFetchError})`
          : `HTTP ${networkResp.status} ${networkResp.statusText}`;

        evidence.push({
          step: "Fetch network definition",
          url: hoconUrl,
          field: `networks[${matchedIndex}].hocon`,
          detail: `Manifest points hocon to "${declaredHocon}" (${hoconUrl}), which failed with ${statusText}.`,
        });

        const conventionalPath = `./${parsed.networkName}.network.json`;
        const conventionalPolicy = validateDerivedUrl(conventionalPath, parsed.siteBase, { allowLoopback });
        let fallbackVerified = false;
        if (conventionalPolicy.ok && conventionalPolicy.href !== hoconUrl && conventionalPolicy.origin === parsed.origin) {
          try {
            const probe = await guardedFetch(conventionalPolicy.href, {
              maxBytes: MAX_NETWORK_BYTES,
              targetOrigin: parsed.origin,
            });
            if (probe.resp.ok) {
              const probeJson = JSON.parse(probe.text);
              const probeSchema = validateNetworkSchema(probeJson);
              const probeFrontOk = !networkEntry.front_man
                || (probeSchema.ok && probeJson.tools.some((t) => t.name === networkEntry.front_man));
              if (probeSchema.ok && probeFrontOk) {
                const probeNet = new AgentNetwork(probeJson, parsed.networkName);
                let hasBrokenRef = false;
                for (const agent of probeJson.tools) {
                  for (const ref of agent.tools || []) {
                    const cls = probeNet.classifyTool(ref);
                    const isWeb = typeof ref === "string" && declaredActions.has(ref);
                    const isSym = typeof ref === "string" && symbolicLinks.has(ref);
                    if (cls.kind === "missing" && !isWeb && !isSym) {
                      hasBrokenRef = true;
                      break;
                    }
                  }
                  if (hasBrokenRef) break;
                }
                if (!hasBrokenRef) {
                  fallbackVerified = true;
                  evidence.push({
                    step: "Probe conventional path",
                    url: conventionalPolicy.href,
                    detail: `Verified schema, front_man, and tool refs at conventional path "${conventionalPath}" (${probeJson.tools.length} agent defs).`,
                  });
                }
              }
            }
          } catch {
            // Do not mark fallback verified unless full schema and refs check out
          }
        }

        let patch = null;
        if (fallbackVerified) {
          const patchedManifest = cloneJson(manifest);
          patchedManifest.networks[matchedIndex].hocon = conventionalPath;
          const beforePretty = `${JSON.stringify(manifest, null, 2)}\n`;
          const afterPretty = `${JSON.stringify(patchedManifest, null, 2)}\n`;
          patch = {
            targetFile: "agent-manifest.json",
            description: `Point networks[${matchedIndex}].hocon from "${declaredHocon}" to verified file "${conventionalPath}".`,
            diff: createLineDiff(beforePretty, afterPretty, "agent-manifest.json"),
            patchedContent: afterPretty,
          };
        }

        const report = {
          status: "broken",
          faultClass: "missing_network_file",
          source: "live",
          runId,
          checkedAt: new Date().toISOString(),
          peerUrl: parsed.url,
          origin: parsed.origin,
          manifestUrl: parsed.manifestUrl,
          networkUrl: hoconUrl,
          summary: `Missing network definition: networks[${matchedIndex}].hocon points to "${declaredHocon}" (${statusText})${fallbackVerified ? `, while valid network JSON exists at "${conventionalPath}"` : ""}.`,
          owner: "Peer Site Owner (agent-manifest.json)",
          artifactChecks: "failed",
          actionBridgeStatus: bridgeStatusBeforeCheck,
          consentStatus,
          executionStatus: "not_run",
          testedCapabilities: [],
          evidence,
          patch,
        };
        if (this.latestRunId !== runId) return report;
        this.latestReport = report;
        this.pushTimeline("Diagnose", "failed", report.summary, parsed.origin, { source: "live", runId, targetKey });
        if (patch) {
          this.pushTimeline("Patch", "ready", "Generated unified diff for agent-manifest.json", parsed.origin, { source: "live", runId, targetKey });
        }
        return report;
      }

      evidence.push({
        step: "Fetch network definition",
        url: hoconUrl,
        detail: `HTTP ${networkResp.status} loaded network JSON (${networkRawText.length} bytes).`,
      });

      // 4. Parse and validate full network JSON schema (including nested agent.tools array)
      let networkJson;
      try {
        networkJson = JSON.parse(networkRawText);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        evidence.push({
          step: "Parse network JSON",
          url: hoconUrl,
          detail: `Invalid JSON: ${msg}`,
        });
        const report = {
          status: "broken",
          faultClass: "invalid_network_json",
          source: "live",
          runId,
          checkedAt: new Date().toISOString(),
          peerUrl: parsed.url,
          origin: parsed.origin,
          manifestUrl: parsed.manifestUrl,
          networkUrl: hoconUrl,
          summary: `Network definition at ${hoconUrl} is not valid JSON (${msg}).`,
          owner: "Peer Site Owner",
          artifactChecks: "failed",
          actionBridgeStatus: bridgeStatusBeforeCheck,
          consentStatus,
          executionStatus: "not_run",
          testedCapabilities: [],
          evidence,
          patch: null,
        };
        return this.commitReport(runId, report, "Diagnose", "failed", report.summary, parsed.origin, targetKey);
      }

      const netSchema = validateNetworkSchema(networkJson);
      if (!netSchema.ok) {
        evidence.push({
          step: "Validate network schema",
          url: hoconUrl,
          detail: netSchema.reason,
        });
        const report = {
          status: "broken",
          faultClass: "invalid_network_schema",
          source: "live",
          runId,
          checkedAt: new Date().toISOString(),
          peerUrl: parsed.url,
          origin: parsed.origin,
          manifestUrl: parsed.manifestUrl,
          networkUrl: hoconUrl,
          summary: `Network definition at ${hoconUrl} violates expected schema: ${netSchema.reason}`,
          owner: "Peer Site Owner",
          artifactChecks: "failed",
          actionBridgeStatus: bridgeStatusBeforeCheck,
          consentStatus,
          executionStatus: "not_run",
          testedCapabilities: [],
          evidence,
          patch: null,
        };
        return this.commitReport(runId, report, "Diagnose", "failed", report.summary, parsed.origin, targetKey);
      }

      const agentDefs = networkJson.tools;
      const definedAgentNames = new Set(agentDefs.map((a) => a.name));

      // Check front_man separately from dangling tool refs so we never emit a no-op network patch
      if (!networkEntry.front_man || !definedAgentNames.has(networkEntry.front_man)) {
        const declaredFront = networkEntry.front_man || "(empty)";
        evidence.push({
          step: "Validate front_man",
          url: parsed.manifestUrl,
          field: `networks[${matchedIndex}].front_man`,
          detail: `Manifest front_man "${declaredFront}" is not defined in ${hoconUrl} tools[] (defined: ${[...definedAgentNames].join(", ") || "none"}).`,
        });

        let patch = null;
        if (agentDefs.length === 1) {
          const patchedManifest = cloneJson(manifest);
          patchedManifest.networks[matchedIndex].front_man = agentDefs[0].name;
          const beforePretty = `${JSON.stringify(manifest, null, 2)}\n`;
          const afterPretty = `${JSON.stringify(patchedManifest, null, 2)}\n`;
          patch = {
            targetFile: "agent-manifest.json",
            description: `Set networks[${matchedIndex}].front_man to the sole defined agent "${agentDefs[0].name}".`,
            diff: createLineDiff(beforePretty, afterPretty, "agent-manifest.json"),
            patchedContent: afterPretty,
          };
        }

        const report = {
          status: "broken",
          faultClass: "missing_front_man",
          source: "live",
          runId,
          checkedAt: new Date().toISOString(),
          peerUrl: parsed.url,
          origin: parsed.origin,
          manifestUrl: parsed.manifestUrl,
          networkUrl: hoconUrl,
          summary: `Manifest front_man "${declaredFront}" is missing from ${hoconUrl} (${agentDefs.length} agent(s) defined).${patch ? "" : " Manual selection required; cannot auto-patch safely."}`,
          owner: "Peer Site Owner (agent-manifest.json)",
          artifactChecks: "failed",
          actionBridgeStatus: bridgeStatusBeforeCheck,
          consentStatus,
          executionStatus: "not_run",
          testedCapabilities: [],
          evidence,
          patch,
        };
        if (this.latestRunId !== runId) return report;
        this.latestReport = report;
        this.pushTimeline("Diagnose", "failed", report.summary, parsed.origin, { source: "live", runId, targetKey });
        if (patch) {
          this.pushTimeline("Patch", "ready", "Generated unified diff for agent-manifest.json", parsed.origin, { source: "live", runId, targetKey });
        }
        return report;
      }

      // Classify tools with the locked runtime AgentNetwork implementation
      const runtimeNetwork = new AgentNetwork(networkJson, parsed.networkName);
      const brokenRefs = [];
      for (const agent of agentDefs) {
        const refs = Array.isArray(agent.tools) ? agent.tools : [];
        refs.forEach((ref, idx) => {
          const classified = runtimeNetwork.classifyTool(ref);
          const isDeclaredWebsite = typeof ref === "string" && declaredActions.has(ref);
          const isSymbolicLink = typeof ref === "string" && symbolicLinks.has(ref);
          if (classified.kind === "missing" && !isDeclaredWebsite && !isSymbolicLink) {
            brokenRefs.push({
              agent: agent.name,
              field: `tools[${idx}]`,
              value: typeof ref === "string" ? ref : JSON.stringify(ref),
            });
          }
        });
      }

      const filename = hoconUrl.split("/").pop() || `${parsed.networkName}.network.json`;
      if (brokenRefs.length > 0) {
        for (const issue of brokenRefs) {
          evidence.push({
            step: "Validate internal references",
            url: hoconUrl,
            field: `${issue.agent}.${issue.field}`,
            detail: `Agent "${issue.agent}" references "${issue.value}" in ${issue.field}, which is not an internal agent, http(s) peer URL, declared link_slots slot, MCP tool, declared website_* action, or links.json binding.`,
          });
        }

        const patchedNetwork = cloneJson(networkJson);
        const invalidTokens = new Set(brokenRefs.map((b) => b.value));
        for (const agent of patchedNetwork.tools || []) {
          if (isPlainObject(agent) && Array.isArray(agent.tools)) {
            agent.tools = agent.tools.filter((ref) => {
              const token = typeof ref === "string" ? ref : JSON.stringify(ref);
              return !invalidTokens.has(token);
            });
          }
        }

        const beforePretty = `${JSON.stringify(networkJson, null, 2)}\n`;
        const afterPretty = `${JSON.stringify(patchedNetwork, null, 2)}\n`;
        const firstIssue = brokenRefs[0];

        const report = {
          status: "broken",
          faultClass: "broken_internal_ref",
          source: "live",
          runId,
          checkedAt: new Date().toISOString(),
          peerUrl: parsed.url,
          origin: parsed.origin,
          manifestUrl: parsed.manifestUrl,
          networkUrl: hoconUrl,
          summary: `Broken internal reference in ${filename}: ${firstIssue.agent}.${firstIssue.field} references undefined tool "${firstIssue.value}".`,
          owner: `Peer Site Owner (${filename} or source .hocon)`,
          artifactChecks: "failed",
          actionBridgeStatus: bridgeStatusBeforeCheck,
          consentStatus,
          executionStatus: "not_run",
          testedCapabilities: [],
          evidence,
          patch: {
            targetFile: filename,
            description: `Remove dangling tool reference(s) (${[...invalidTokens].join(", ")}) from tools[] (normalized 2-space JSON diff). Warning: removing a tool drops that capability unless you define/bind the missing tool; re-run live partner task after patching.`,
            diff: createLineDiff(beforePretty, afterPretty, filename),
            patchedContent: afterPretty,
          },
        };
        if (this.latestRunId !== runId) return report;
        this.latestReport = report;
        this.pushTimeline("Diagnose", "failed", report.summary, parsed.origin, { source: "live", runId, targetKey });
        this.pushTimeline("Patch", "ready", `Generated unified diff for ${filename}`, parsed.origin, { source: "live", runId, targetKey });
        return report;
      }

      evidence.push({
        step: "Validate internal references",
        url: hoconUrl,
        detail: `Verified front_man "${networkEntry.front_man}" and ${agentDefs.length} agent definition(s); all internal refs, link_slots, and action bindings valid.`,
      });

      // 5. Required check when actions.bridge is declared
      const testedCapabilities = ["manifest_valid", "network_schema_valid", "tool_refs_valid"];
      let actionBridgeStatus = "not_declared";
      if (manifest.actions?.bridge) {
        const bridgePolicy = validateDerivedUrl(manifest.actions.bridge, parsed.siteBase, { allowLoopback });
        if (!bridgePolicy.ok) {
          actionBridgeStatus = "unreachable";
          evidence.push({
            step: "Verify action bridge",
            url: redactUrlForReport(String(manifest.actions.bridge)),
            detail: `Invalid bridge URL: ${bridgePolicy.reason}`,
          });
          const report = {
            status: "broken",
            faultClass: "action_bridge_unreachable",
            source: "live",
            runId,
            checkedAt: new Date().toISOString(),
            peerUrl: parsed.url,
            origin: parsed.origin,
            manifestUrl: parsed.manifestUrl,
            networkUrl: hoconUrl,
            frontAgent: networkEntry.front_man,
            brand: manifest.brand || parsed.networkName,
            summary: `Declared action bridge URL "${redactUrlForReport(manifest.actions.bridge)}" violates URL policy (${bridgePolicy.reason}); partner actions will fail.`,
            owner: "Peer Site Owner (agent-manifest.json / bridge)",
            artifactChecks: "passed",
            actionBridgeStatus,
            consentStatus,
            executionStatus: "not_run",
            testedCapabilities,
            evidence,
            patch: null,
          };
          return this.commitReport(runId, report, "Diagnose", "failed", report.summary, parsed.origin, targetKey);
        }

        if (bridgePolicy.origin !== parsed.origin) {
          const bridgeApproved = await this.authorizeOutbound({
            initiator,
            origin: bridgePolicy.origin,
            url: bridgePolicy.href,
            purpose: `Verify cross-origin action bridge declared by ${parsed.manifestUrl}`,
            crossOriginFromTarget: true,
          });
          if (!bridgeApproved) {
            const report = {
              status: "broken",
              faultClass: "derived_origin_blocked",
              source: "live",
              runId,
              checkedAt: new Date().toISOString(),
              peerUrl: parsed.url,
              origin: parsed.origin,
              manifestUrl: parsed.manifestUrl,
              networkUrl: hoconUrl,
              summary: `Blocked cross-origin action bridge check at ${bridgePolicy.origin} without explicit authorization.`,
              owner: "Peer Site Owner / Visitor Consent Boundary",
              artifactChecks: "passed",
              actionBridgeStatus: "unreachable",
              consentStatus: "declined",
              executionStatus: "not_run",
              testedCapabilities,
              evidence,
              patch: null,
            };
            return this.commitReport(runId, report, "Diagnose", "failed", report.summary, bridgePolicy.origin, targetKey);
          }
          consentStatus = "allowed";
        }

        let bridgeOk = false;
        let bridgeDetail = "";
        try {
          const bRes = await guardedFetch(bridgePolicy.href, {
            maxBytes: MAX_MANIFEST_BYTES,
            targetOrigin: bridgePolicy.origin,
          });
          if (bRes.resp.ok) {
            bridgeOk = true;
            if (bRes.resolutionMode === "extensionless_fallback") {
              bridgeDetail = `HTTP ${bRes.resp.status} (opaque redirect on declared .html URL; extensionless URL ${bRes.finalUrl} reachable; postMessage handshake runs on partner call).`;
            } else if (bRes.resolutionMode === "cross_origin_redirect") {
              bridgeDetail = `HTTP ${bRes.resp.status} (via authorized cross-origin redirect to ${bRes.finalUrl}); action bridge page reachable (postMessage handshake runs on partner call).`;
            } else if (bRes.finalUrl && bRes.finalUrl !== bridgePolicy.href) {
              bridgeDetail = `HTTP ${bRes.resp.status} (via same-origin redirect to ${bRes.finalUrl}); action bridge page reachable (postMessage handshake runs on partner call).`;
            } else {
              bridgeDetail = `HTTP ${bRes.resp.status} action bridge page reachable (postMessage handshake runs on partner call).`;
            }
          } else {
            bridgeDetail = `Action bridge returned HTTP ${bRes.resp.status}.`;
          }
        } catch (err) {
          if (err instanceof DiagnosticPolicyError) {
            evidence.push({ step: "Verify action bridge", url: err.url || bridgePolicy.href, detail: err.message });
            const report = {
              status: "broken",
              faultClass: err.faultClass,
              source: "live",
              runId,
              checkedAt: new Date().toISOString(),
              peerUrl: parsed.url,
              origin: parsed.origin,
              manifestUrl: parsed.manifestUrl,
              networkUrl: hoconUrl,
              summary: err.message,
              owner: "Peer Site Owner / Visitor Consent Boundary",
              artifactChecks: "passed",
              actionBridgeStatus: "unreachable",
              consentStatus,
              executionStatus: "not_run",
              testedCapabilities,
              evidence,
              patch: null,
            };
            return this.commitReport(runId, report, "Diagnose", "failed", report.summary, err.extra?.origin || bridgePolicy.origin, targetKey);
          }
          bridgeDetail = `Action bridge fetch failed (${err instanceof Error ? err.message : String(err)}).`;
        }

        evidence.push({
          step: "Verify action bridge",
          url: bridgePolicy.href,
          detail: bridgeDetail,
        });

        if (!bridgeOk) {
          actionBridgeStatus = "unreachable";
          const report = {
            status: "broken",
            faultClass: "action_bridge_unreachable",
            source: "live",
            runId,
            checkedAt: new Date().toISOString(),
            peerUrl: parsed.url,
            origin: parsed.origin,
            manifestUrl: parsed.manifestUrl,
            networkUrl: hoconUrl,
            frontAgent: networkEntry.front_man,
            brand: manifest.brand || parsed.networkName,
            summary: `Artifact schema passed, but declared action bridge at ${bridgePolicy.href} is unreachable (${bridgeDetail}). Cross-site actions cannot execute until fixed.`,
            owner: "Peer Site Owner (bridge/action-bridge.html)",
            artifactChecks: "passed",
            actionBridgeStatus,
            consentStatus,
            executionStatus: "not_run",
            testedCapabilities,
            evidence,
            patch: null,
          };
          return this.commitReport(runId, report, "Diagnose", "failed", report.summary, parsed.origin, targetKey);
        }

        actionBridgeStatus = "reachable";
        testedCapabilities.push("action_bridge_reachable");
      }

      const report = {
        status: "healthy",
        faultClass: null,
        source: "live",
        runId,
        checkedAt: new Date().toISOString(),
        peerUrl: parsed.url,
        origin: parsed.origin,
        manifestUrl: parsed.manifestUrl,
        networkUrl: hoconUrl,
        frontAgent: networkEntry.front_man,
        brand: manifest.brand || parsed.networkName,
        summary: `Basic artifact checks passed for "${parsed.networkName}" at ${parsed.origin} (live partner execution: not_run).`,
        owner: "Artifacts Valid (run partner task to verify execution)",
        artifactChecks: "passed",
        actionBridgeStatus,
        consentStatus,
        executionStatus: "not_run",
        testedCapabilities,
        evidence,
        patch: null,
      };
      return this.commitReport(
        runId,
        report,
        hadPriorFailure ? "Retest" : "Diagnose",
        "passed",
        report.summary,
        parsed.origin,
        targetKey,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const report = {
        status: "broken",
        faultClass: "diagnostic_internal_error",
        source: "live",
        runId,
        checkedAt: new Date().toISOString(),
        peerUrl: parsed.url,
        origin: parsed.origin,
        summary: `Unexpected diagnostic error: ${msg}`,
        owner: "PeerPatch Diagnostic Engine",
        artifactChecks: "failed",
        actionBridgeStatus: bridgeStatusBeforeCheck,
        consentStatus,
        executionStatus: "not_run",
        testedCapabilities: [],
        evidence: [{ step: "Internal exception", url: parsed.url, detail: msg }],
        patch: null,
      };
      return this.commitReport(runId, report, "Diagnose", "failed", report.summary, parsed.origin, targetKey);
    }
  }

  loadSampleReplay() {
    const runId = ++this.runCounter;
    this.latestRunId = runId;

    const sampleBefore = `${JSON.stringify({
      brand: "Camp Gear Helper",
      networks: [
        {
          name: "camp_gear_v1",
          front_man: "gear_specialist",
          hocon: "./camp_gear_helper.network.json",
        },
      ],
    }, null, 2)}\n`;

    const sampleAfter = `${JSON.stringify({
      brand: "Camp Gear Helper",
      networks: [
        {
          name: "camp_gear_helper",
          front_man: "gear_specialist",
          hocon: "./camp_gear_helper.network.json",
        },
      ],
    }, null, 2)}\n`;

    const sampleUrl = "https://peerpatch-peer.pages.dev/camp_gear_helper";
    const sampleManifestUrl = "https://camp-gear-demo.example/agent-manifest.json";

    const report = {
      isSampleReplay: true,
      source: "sample",
      runId,
      status: "broken",
      faultClass: "manifest_name_mismatch",
      checkedAt: new Date().toISOString(),
      peerUrl: sampleUrl,
      origin: "https://camp-gear-demo.example",
      manifestUrl: sampleManifestUrl,
      summary: `[Sample Replay — non-live demo data] Manifest network name mismatch: URL asks for "camp_gear_helper", but ${sampleManifestUrl} declares networks[0].name = "camp_gear_v1".`,
      owner: "Peer Site Owner (agent-manifest.json)",
      artifactChecks: "failed",
      actionBridgeStatus: "not_checked",
      consentStatus: "not_requested",
      executionStatus: "not_run",
      testedCapabilities: [],
      evidence: [
        {
          step: "Fetch manifest",
          url: sampleManifestUrl,
          detail: "HTTP 200; declared networks: camp_gear_v1",
        },
        {
          step: "Match network name",
          url: sampleManifestUrl,
          field: "networks[0].name",
          detail: 'Requested network "camp_gear_helper" not found; manifest declares "camp_gear_v1". Profile 0.3 §3.2 requires exact match and fails closed.',
        },
      ],
      patch: {
        targetFile: "agent-manifest.json",
        description: 'Update networks[0].name from "camp_gear_v1" to "camp_gear_helper" so exact resolution succeeds.',
        diff: createLineDiff(sampleBefore, sampleAfter, "agent-manifest.json"),
        patchedContent: sampleAfter,
      },
    };

    this.targetUrl = sampleUrl;
    this.latestReport = report;
    this.pushTimeline(
      "Sample",
      "ready",
      "Loaded non-live sample fault report for preview.",
      report.origin,
      { source: "sample", runId, targetKey: sampleUrl },
    );
    return report;
  }
}

export const peerPatchEngine = new PeerDiagnosticEngine();
