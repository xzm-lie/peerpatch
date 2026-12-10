import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import { Readable } from "node:stream";

const PORT = Number(process.env.VERTEX_BRIDGE_PORT || 4000);
const HOST = "127.0.0.1";
const KEY_PATH = process.env.GOOGLE_APPLICATION_CREDENTIALS || "D:\\keys\\vertex-key.json";
const DEFAULT_LOCATION = process.env.GOOGLE_CLOUD_LOCATION || process.env.VERTEX_LOCATION || "global";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const DEFAULT_ALLOWED_ORIGINS = "http://localhost:8090,http://127.0.0.1:8090,http://localhost:8081,http://127.0.0.1:8081";

const ALLOWED_ORIGINS = new Set(
  (process.env.VERTEX_BRIDGE_ALLOWED_ORIGINS || DEFAULT_ALLOWED_ORIGINS)
    .split(",")
    .map((s) => s.trim())
    .filter((candidate) => {
      try {
        const parsed = new URL(candidate);
        return parsed.protocol === "http:" && LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
      } catch {
        return false;
      }
    }),
);

// Per-launch ephemeral bearer token (ignore env overrides so fixed weak tokens cannot be injected)
const BRIDGE_TOKEN = crypto.randomBytes(16).toString("hex");
const MAX_BODY_BYTES = 256 * 1024;
const MAX_CONCURRENT = 2;
const MAX_SESSION_CALLS = 200;

let inFlight = 0;
let totalCalls = 0;

const SUPPORTED_MODELS = [
  "auto",
  "gemini-3.5-flash-lite",
  "gemini-3-flash-preview",
  "gemini-3.5-flash",
  "gemini-4-neon",
  "gemini-4-hydrogen",
  "gemini-4-argon",
  "gemini-4-carbon",
  "gemini-3.8-flash",
];

// Verified working targets on this project, ordered from most reliable/highest-quota GA first.
const FALLBACK_TARGETS = [
  { model: "google/gemini-3.5-flash-lite", location: "global" },
  { model: "google/gemini-3-flash-preview", location: "global" },
  { model: "google/gemini-3.5-flash", location: "global" },
  { model: "google/gemini-4-neon", location: "global" },
];

const cred = JSON.parse(fs.readFileSync(KEY_PATH, "utf8"));
const PROJECT_ID = process.env.GOOGLE_CLOUD_PROJECT || cred.project_id;
if (!PROJECT_ID || !cred.client_email || !cred.private_key) {
  throw new Error("Invalid service account credentials configuration.");
}

let cachedToken = "";
let tokenExpiresAtMs = 0;

function base64Url(input) {
  return Buffer.from(input)
    .toString("base64")
    .replace(/=/g, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function buildCorsHeaders(reqOrigin) {
  const base = {
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    Vary: "Origin",
  };
  if (reqOrigin && ALLOWED_ORIGINS.has(reqOrigin)) {
    base["Access-Control-Allow-Origin"] = reqOrigin;
  }
  return base;
}

function isAllowedHostHeader(hostHeader) {
  if (!hostHeader) return false;
  const trimmed = String(hostHeader).trim().toLowerCase();
  return trimmed === `127.0.0.1:${PORT}` || trimmed === `localhost:${PORT}`;
}

function getRetryDelayMs(resp, attempt) {
  const retryAfter = resp.headers.get("retry-after");
  if (retryAfter) {
    const secs = Number(retryAfter);
    if (Number.isFinite(secs) && secs >= 0) {
      return Math.min(secs * 1000, 6000);
    }
    const dateMs = Date.parse(retryAfter);
    if (Number.isFinite(dateMs)) {
      return Math.max(0, Math.min(dateMs - Date.now(), 6000));
    }
  }
  return attempt === 1 ? 1500 : 3000;
}

async function fetchWithRetry(url, options, maxAttempts = 3) {
  let lastErr;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const resp = await fetch(url, options);
      if (resp.status === 429 && attempt < maxAttempts) {
        const waitMs = getRetryDelayMs(resp, attempt);
        try { await resp.body?.cancel(); } catch {}
        await delay(waitMs);
        continue;
      }
      return resp;
    } catch (err) {
      lastErr = err;
      if (attempt < maxAttempts) {
        await delay(attempt === 1 ? 500 : 1500);
        continue;
      }
      throw lastErr;
    }
  }
  throw lastErr;
}

async function getAccessToken() {
  const nowMs = Date.now();
  if (cachedToken && nowMs < tokenExpiresAtMs - 60_000) {
    return cachedToken;
  }

  const iat = Math.floor(nowMs / 1000);
  const exp = iat + 3300; // 55 minutes
  const header = base64Url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claim = base64Url(
    JSON.stringify({
      iss: cred.client_email,
      scope: "https://www.googleapis.com/auth/cloud-platform",
      aud: cred.token_uri || "https://oauth2.googleapis.com/token",
      exp,
      iat,
    }),
  );

  const signingInput = `${header}.${claim}`;
  const signer = crypto.createSign("RSA-SHA256");
  signer.update(signingInput);
  signer.end();
  const signature = base64Url(signer.sign(cred.private_key));
  const assertion = `${signingInput}.${signature}`;

  const tokenUrl = cred.token_uri || "https://oauth2.googleapis.com/token";
  const resp = await fetchWithRetry(tokenUrl, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion,
    }),
  });

  if (!resp.ok) {
    const errText = await resp.text();
    throw new Error(`OAuth token exchange failed (${resp.status}): ${errText.slice(0, 300)}`);
  }

  const data = await resp.json();
  cachedToken = data.access_token;
  tokenExpiresAtMs = nowMs + (Number(data.expires_in) || 3300) * 1000;
  return cachedToken;
}

function sendJson(res, status, obj, corsHeaders) {
  res.writeHead(status, {
    ...corsHeaders,
    "Content-Type": "application/json; charset=utf-8",
  });
  res.end(JSON.stringify(obj));
}

function readBodyLimited(req, limitBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    req.on("data", (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > limitBytes) {
        settled = true;
        const err = new Error(`Request body exceeded ${limitBytes} bytes`);
        err.statusCode = 413;
        req.destroy();
        reject(err);
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (!settled) {
        settled = true;
        resolve(Buffer.concat(chunks).toString("utf8"));
      }
    });
    req.on("error", (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
  });
}

function normalizeVertexModel(model) {
  const raw = String(model || "").trim();
  if (!raw || raw.toLowerCase() === "auto" || raw.toLowerCase() === "google/auto") {
    return "auto";
  }
  return raw.includes("/") ? raw : `google/${raw}`;
}

function isDeprecatedAlias(normalizedModel) {
  return /^(google\/)?gemini-2\.5-flash/i.test(normalizedModel);
}

function buildTargetChain(requestedModel) {
  const chain = [];
  const seen = new Set();
  const pushTarget = (model, location) => {
    const key = `${location}|${model}`;
    if (!seen.has(key)) {
      seen.add(key);
      chain.push({ model, location });
    }
  };

  if (requestedModel !== "auto") {
    pushTarget(requestedModel, DEFAULT_LOCATION);
  }
  for (const target of FALLBACK_TARGETS) {
    pushTarget(target.model, target.location);
  }
  return chain;
}

function buildTargetPayload(baseBody, targetModel) {
  const payload = { ...baseBody, model: targetModel };
  if (/^(google\/)?gemini-3\.[56]/i.test(targetModel)) {
    delete payload.temperature;
    delete payload.top_p;
    delete payload.top_k;
  }
  return JSON.stringify(payload);
}

async function requestSingleTarget(target, payloadText, token) {
  const baseHost = target.location === "global"
    ? "https://aiplatform.googleapis.com"
    : `https://${target.location}-aiplatform.googleapis.com`;

  for (const apiVer of ["v1", "v1beta1"]) {
    const url = `${baseHost}/${apiVer}/projects/${encodeURIComponent(PROJECT_ID)}/locations/${encodeURIComponent(target.location)}/endpoints/openapi/chat/completions`;
    const upstream = await fetchWithRetry(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: payloadText,
    });
    if (upstream.status === 404 && apiVer === "v1") {
      try { await upstream.body?.cancel(); } catch {}
      continue;
    }
    return upstream;
  }
}

async function forwardChatCompletions(baseBody, token) {
  const requestedModel = normalizeVertexModel(baseBody.model);
  const targets = buildTargetChain(requestedModel);
  const allowFallbackOn404 = requestedModel === "auto" || isDeprecatedAlias(requestedModel);

  let lastUpstream = null;
  let lastTarget = targets[0];

  for (let idx = 0; idx < targets.length; idx++) {
    const target = targets[idx];
    const payloadText = buildTargetPayload(baseBody, target.model);

    let upstream;
    try {
      upstream = await requestSingleTarget(target, payloadText, token);
    } catch (err) {
      if (idx + 1 < targets.length) {
        const next = targets[idx + 1];
        console.error(`[bridge] error on ${target.model} (${target.location}), fallback ${target.model} -> ${next.model} (${next.location})`);
        continue;
      }
      throw err;
    }

    lastUpstream = upstream;
    lastTarget = target;

    const shouldFallback =
      idx + 1 < targets.length
      && (upstream.status === 429 || (upstream.status === 404 && allowFallbackOn404));

    if (shouldFallback) {
      const next = targets[idx + 1];
      console.error(`[bridge] HTTP ${upstream.status} on ${target.model} (${target.location}), fallback ${target.model} -> ${next.model} (${next.location})`);
      try { await upstream.body?.cancel(); } catch {}
      continue;
    }

    return { upstream, target };
  }

  return { upstream: lastUpstream, target: lastTarget };
}

function hasValidBridgeAuth(req) {
  const header = String(req.headers.authorization || "");
  return header === `Bearer ${BRIDGE_TOKEN}`;
}

const server = http.createServer(async (req, res) => {
  const reqOrigin = req.headers.origin;
  const corsHeaders = buildCorsHeaders(reqOrigin);

  try {
    if (!isAllowedHostHeader(req.headers.host)) {
      sendJson(res, 403, { error: { message: "Forbidden host header" } }, corsHeaders);
      return;
    }

    if (reqOrigin && !ALLOWED_ORIGINS.has(reqOrigin)) {
      sendJson(res, 403, { error: { message: `Origin not allowed: ${reqOrigin}` } }, corsHeaders);
      return;
    }

    const reqUrl = new URL(req.url || "/", `http://${HOST}:${PORT}`);

    if (req.method === "OPTIONS") {
      res.writeHead(204, corsHeaders);
      res.end();
      return;
    }

    if (req.method === "GET" && (reqUrl.pathname === "/v1/models" || reqUrl.pathname === "/models")) {
      sendJson(res, 200, {
        object: "list",
        data: SUPPORTED_MODELS.map((id) => ({ id, object: "model", owned_by: "google" })),
      }, corsHeaders);
      return;
    }

    if (
      req.method === "POST"
      && (reqUrl.pathname === "/v1/chat/completions" || reqUrl.pathname === "/chat/completions")
    ) {
      if (!hasValidBridgeAuth(req)) {
        sendJson(res, 401, { error: { message: "Missing or invalid bridge bearer token" } }, corsHeaders);
        return;
      }

      if (totalCalls >= MAX_SESSION_CALLS) {
        sendJson(res, 429, { error: { message: `Session call budget (${MAX_SESSION_CALLS}) reached` } }, corsHeaders);
        return;
      }

      if (inFlight >= MAX_CONCURRENT) {
        sendJson(res, 429, { error: { message: `Too many concurrent requests (limit ${MAX_CONCURRENT})` } }, corsHeaders);
        return;
      }

      // Reserve concurrency slot and budget synchronously BEFORE async readBodyLimited
      inFlight++;
      totalCalls++;
      let slotReleased = false;
      const releaseSlot = () => {
        if (!slotReleased) {
          slotReleased = true;
          inFlight = Math.max(0, inFlight - 1);
        }
      };
      res.once("finish", releaseSlot);
      res.once("close", releaseSlot);

      try {
        let rawBody;
        try {
          rawBody = await readBodyLimited(req, MAX_BODY_BYTES);
        } catch (err) {
          const status = err?.statusCode || 400;
          sendJson(res, status, { error: { message: err.message } }, corsHeaders);
          return;
        }

        let body;
        try {
          body = JSON.parse(rawBody || "{}");
        } catch {
          sendJson(res, 400, { error: { message: "Invalid JSON request body" } }, corsHeaders);
          return;
        }

        const token = await getAccessToken();
        const { upstream, target } = await forwardChatCompletions(body, token);

        const contentType = upstream.headers.get("content-type") || "application/json; charset=utf-8";
        if (!upstream.ok) {
          console.error(`[bridge] upstream HTTP ${upstream.status} (${target.model} @ ${target.location})`);
        }
        const outHeaders = {
          ...corsHeaders,
          "Content-Type": contentType,
        };
        if (contentType.includes("text/event-stream")) {
          outHeaders["Cache-Control"] = "no-cache";
        }

        res.writeHead(upstream.status, outHeaders);
        if (upstream.body) {
          const stream = Readable.fromWeb(upstream.body);
          stream.on("error", () => {
            if (!res.destroyed) res.destroy();
          });
          stream.pipe(res);
        } else {
          res.end();
        }
      } catch (innerErr) {
        if (!res.headersSent) {
          throw innerErr;
        }
        if (!res.destroyed) res.destroy();
      }
      return;
    }

    sendJson(res, 404, { error: { message: `Not found: ${req.method} ${reqUrl.pathname}` } }, corsHeaders);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const causeDetail = err && typeof err === "object" && "cause" in err && err.cause
      ? (err.cause.code || err.cause.message || String(err.cause))
      : "";
    const fullMsg = causeDetail ? `${msg} (${causeDetail})` : msg;
    console.error(`[bridge] error: ${fullMsg}`);
    if (!res.headersSent) {
      sendJson(res, 502, { error: { message: `Vertex local bridge error: ${fullMsg}` } }, corsHeaders);
    } else {
      res.end();
    }
  }
});

server.listen(PORT, HOST, () => {
  console.log(`Vertex AI local bridge listening on http://${HOST}:${PORT}/v1 (project=${PROJECT_ID}, location=${DEFAULT_LOCATION})`);
  console.log(`Allowed loopback origins: ${[...ALLOWED_ORIGINS].join(", ")}`);
  console.log(`Local dev API key (Bearer token for this session): ${BRIDGE_TOKEN}`);
});
