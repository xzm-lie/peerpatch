import { after, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  PeerDiagnosticEngine,
  createLineDiff,
  parsePeerUrl,
  sanitizeReport,
} from "../site-caller/diagnostic-engine.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const PEER_DIR = path.join(ROOT, "site-peer");
const FIXTURES_DIR = path.join(PEER_DIR, "fixtures");

function readPeerFile(...segments) {
  return fs.readFileSync(path.join(PEER_DIR, ...segments), "utf8");
}

function readFixtureFile(fixtureName, filename) {
  return fs.readFileSync(path.join(FIXTURES_DIR, fixtureName, filename), "utf8");
}

describe("PeerPatch Diagnostic Engine", () => {
  let server;
  let baseUrl;
  let routes;

  function loadHealthyRoutes() {
    routes = {
      "/agent-manifest.json": readFixtureFile("healthy", "agent-manifest.json"),
      "/camp_gear_helper.network.json": readFixtureFile("healthy", "camp_gear_helper.network.json"),
      "/links.json": readPeerFile("links.json"),
      "/bridge/action-bridge.html": readPeerFile("bridge", "action-bridge.html"),
    };
  }

  before(async () => {
    loadHealthyRoutes();
    server = http.createServer((req, res) => {
      const reqPath = new URL(req.url || "/", "http://127.0.0.1").pathname;
      if (reqPath === "/redirect-cross-origin") {
        res.writeHead(302, {
          Location: "http://127.0.0.1:4000/internal.network.json",
          "Access-Control-Allow-Origin": "*",
        });
        res.end();
        return;
      }
      if (Object.prototype.hasOwnProperty.call(routes, reqPath)) {
        const contentType = reqPath.endsWith(".html")
          ? "text/html; charset=utf-8"
          : "application/json; charset=utf-8";
        res.writeHead(200, {
          "Content-Type": contentType,
          "Access-Control-Allow-Origin": "*",
        });
        res.end(routes[reqPath]);
        return;
      }
      res.writeHead(404, {
        "Content-Type": "text/plain; charset=utf-8",
        "Access-Control-Allow-Origin": "*",
      });
      res.end("Not found");
    });

    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  beforeEach(() => {
    loadHealthyRoutes();
  });

  it("1. fault1_manifest_name: diagnoses mismatch, generates patch, and recovers on retest", async () => {
    routes["/agent-manifest.json"] = readFixtureFile("fault1_manifest_name", "agent-manifest.json");
    const engine = new PeerDiagnosticEngine();
    const peerUrl = `${baseUrl}/camp_gear_helper`;

    const broken = await engine.diagnose(peerUrl, { allowLoopback: true });
    assert.equal(broken.status, "broken");
    assert.equal(broken.faultClass, "manifest_name_mismatch");
    assert.equal(broken.patch?.targetFile, "agent-manifest.json");
    assert.match(broken.patch?.diff || "", /-"name": "camp_gear_v1"|-\s+"name": "camp_gear_v1"/);
    assert.match(broken.patch?.diff || "", /\+"name": "camp_gear_helper"|\+\s+"name": "camp_gear_helper"/);
    assert.ok(broken.patch?.patchedContent);

    routes["/agent-manifest.json"] = broken.patch.patchedContent;
    const recovered = await engine.diagnose(peerUrl, { allowLoopback: true });
    assert.equal(recovered.status, "healthy");
    assert.equal(recovered.executionStatus, "not_run");
    assert.equal(recovered.patch, null);
    assert.ok(
      engine.timeline.some((entry) => entry.stage === "Retest" && entry.status === "passed"),
      "Expected Retest (passed) in timeline after recovery",
    );
  });

  it("2. fault2_missing_hocon: verifies conventional network JSON, generates patch, and recovers on retest", async () => {
    routes["/agent-manifest.json"] = readFixtureFile("fault2_missing_hocon", "agent-manifest.json");
    const engine = new PeerDiagnosticEngine();
    const peerUrl = `${baseUrl}/camp_gear_helper`;

    const broken = await engine.diagnose(peerUrl, { allowLoopback: true });
    assert.equal(broken.status, "broken");
    assert.equal(broken.faultClass, "missing_network_file");
    assert.equal(broken.patch?.targetFile, "agent-manifest.json");
    assert.match(broken.summary, /missing_gear\.network\.json/);
    assert.ok(broken.patch?.patchedContent);

    routes["/agent-manifest.json"] = broken.patch.patchedContent;
    const recovered = await engine.diagnose(peerUrl, { allowLoopback: true });
    assert.equal(recovered.status, "healthy");
    assert.equal(recovered.patch, null);
  });

  it("3. fault3_broken_ref: detects dangling tool ref, warns capability loss, and recovers on retest", async () => {
    routes["/camp_gear_helper.network.json"] = readFixtureFile("fault3_broken_ref", "camp_gear_helper.network.json");
    const engine = new PeerDiagnosticEngine();
    const peerUrl = `${baseUrl}/camp_gear_helper`;

    const broken = await engine.diagnose(peerUrl, { allowLoopback: true });
    assert.equal(broken.status, "broken");
    assert.equal(broken.faultClass, "broken_internal_ref");
    assert.equal(broken.patch?.targetFile, "camp_gear_helper.network.json");
    assert.match(broken.summary, /inventory_checker_missing/);
    assert.match(broken.patch?.description || "", /Warning:/);
    assert.ok(broken.patch?.patchedContent);

    routes["/camp_gear_helper.network.json"] = broken.patch.patchedContent;
    const recovered = await engine.diagnose(peerUrl, { allowLoopback: true });
    assert.equal(recovered.status, "healthy");
    assert.equal(recovered.patch, null);
  });

  it("4. healthy: reports honest artifact pass and executionStatus not_run", async () => {
    const engine = new PeerDiagnosticEngine();
    const report = await engine.diagnose(`${baseUrl}/camp_gear_helper`, { allowLoopback: true });

    assert.equal(report.status, "healthy");
    assert.equal(report.faultClass, null);
    assert.equal(report.frontAgent, "gear_specialist");
    assert.equal(report.artifactChecks, "passed");
    assert.equal(report.actionBridgeStatus, "reachable");
    assert.equal(report.executionStatus, "not_run");
    assert.equal(report.patch, null);
    assert.ok(report.testedCapabilities.includes("action_bridge_reachable"));
  });

  it("5. cors_or_unreachable: catches fetch error and returns CORS header guidance", async () => {
    const engine = new PeerDiagnosticEngine();
    engine.fetchNoStore = async () => {
      throw new TypeError("Failed to fetch");
    };

    const report = await engine.diagnose(`${baseUrl}/camp_gear_helper`, { allowLoopback: true });
    assert.equal(report.status, "broken");
    assert.equal(report.faultClass, "cors_or_unreachable");
    assert.equal(report.patch?.patchedContent, null);
    assert.match(report.patch?.diff || "", /Access-Control-Allow-Origin: \*/);
  });

  it("6. invalid_peer_url: rejects bad scheme, missing network path, credentials, query, and non-loopback http", async () => {
    const engine = new PeerDiagnosticEngine();

    assert.equal(parsePeerUrl("ftp://example.com/net").ok, false);
    assert.equal(parsePeerUrl("https://user:pass@example.com/net").ok, false);
    assert.equal(parsePeerUrl("https://example.com/net?debug=1").ok, false);
    assert.equal(parsePeerUrl("http://example.com/net", { allowLoopback: true }).ok, false);
    assert.equal(parsePeerUrl(`${baseUrl}/camp_gear_helper`, { allowLoopback: false }).ok, false);

    const badScheme = await engine.diagnose("ftp://example.com/net");
    assert.equal(badScheme.status, "broken");
    assert.equal(badScheme.faultClass, "invalid_peer_url");

    const missingNet = await engine.diagnose("https://example.com/");
    assert.equal(missingNet.status, "broken");
    assert.equal(missingNet.faultClass, "invalid_peer_url");
  });

  it("7. sanitizeReport: uses strict allowlist and scrubs bearer/API tokens from metadata", () => {
    const dirty = {
      status: "broken",
      faultClass: "manifest_name_mismatch",
      apiKey: "AIzaSySecretKeyValue1234567890",
      authorization: "Bearer top-secret-token",
      extraSecretField: "should-be-dropped",
      summary: "Note with Bearer abc.def-123 and AIzaSyDummmyKeyForTest123456 and sk-proj1234567890abcdef",
      owner: "Peer Site Owner",
      patch: {
        targetFile: "agent-manifest.json",
        description: "Fix field",
        diff: "--- secret diff line ---",
        patchedContent: '{"extra":{"apiKey":"CANARY"}}',
      },
    };

    const clean = sanitizeReport(dirty);
    assert.equal(clean.apiKey, undefined);
    assert.equal(clean.authorization, undefined);
    assert.equal(clean.extraSecretField, undefined);
    assert.equal(clean.patch.patchedContent, undefined);
    assert.equal(clean.patch.diff, undefined);
    assert.equal(clean.patch.hasPatchedContent, true);
    assert.equal(clean.patch.diffOmittedFromSanitizedReport, true);
    assert.ok(!clean.summary.includes("abc.def-123"));
    assert.ok(!clean.summary.includes("AIzaSyDummmyKeyForTest123456"));
    assert.ok(!clean.summary.includes("sk-proj1234567890abcdef"));
  });

  it("8. loadSampleReplay: loads clearly marked non-live sample report and timeline entry", () => {
    const engine = new PeerDiagnosticEngine();
    const report = engine.loadSampleReplay();

    assert.equal(report.isSampleReplay, true);
    assert.equal(report.source, "sample");
    assert.equal(report.status, "broken");
    assert.equal(report.faultClass, "manifest_name_mismatch");
    assert.match(report.summary, /Sample Replay/);
    assert.ok(report.patch?.diff.length > 0);
    assert.ok(
      engine.timeline.some((entry) => entry.stage === "Sample" && entry.status === "ready"),
      "Expected Sample (ready) timeline event",
    );
  });

  it("9. model-initiated probe authorization: fails closed (0 HTTP requests) when declined and runs when approved", async () => {
    const engine = new PeerDiagnosticEngine();
    let fetchCalls = 0;
    const origFetch = engine.fetchNoStore.bind(engine);
    engine.fetchNoStore = async (...args) => {
      fetchCalls++;
      return origFetch(...args);
    };

    const declinedNoHandler = await engine.diagnose(`${baseUrl}/camp_gear_helper`, {
      initiator: "model",
      allowLoopback: true,
    });
    assert.equal(declinedNoHandler.status, "cancelled");
    assert.equal(declinedNoHandler.faultClass, "probe_declined");
    assert.equal(fetchCalls, 0);

    engine.onAuthorizeOutbound = async () => false;
    const declined = await engine.diagnose(`${baseUrl}/camp_gear_helper`, {
      initiator: "model",
      allowLoopback: true,
    });
    assert.equal(declined.status, "cancelled");
    assert.equal(fetchCalls, 0);

    engine.onAuthorizeOutbound = async (req) => req.initiator === "model";
    const approved = await engine.diagnose(`${baseUrl}/camp_gear_helper`, {
      initiator: "model",
      allowLoopback: true,
    });
    assert.equal(approved.status, "healthy");
    assert.equal(approved.consentStatus, "allowed");
    assert.ok(fetchCalls > 0);
  });

  it("10. derived cross-origin hocon guard: blocks unauthorized cross-origin redirect before fetching", async () => {
    const m = JSON.parse(routes["/agent-manifest.json"]);
    m.networks[0].hocon = "http://127.0.0.1:4000/internal.network.json";
    routes["/agent-manifest.json"] = JSON.stringify(m);

    const engine = new PeerDiagnosticEngine();
    let requestedInternal = false;
    const origFetch = engine.fetchNoStore.bind(engine);
    engine.fetchNoStore = async (url, opts) => {
      if (url.includes("127.0.0.1:4000")) requestedInternal = true;
      return origFetch(url, opts);
    };

    const blocked = await engine.diagnose(`${baseUrl}/camp_gear_helper`, { allowLoopback: true });
    assert.equal(blocked.status, "broken");
    assert.equal(blocked.faultClass, "derived_origin_blocked");
    assert.equal(requestedInternal, false);
  });

  it("11. multi-network mismatch: does NOT rename networks[0] and lists candidate URLs", async () => {
    const m = JSON.parse(routes["/agent-manifest.json"]);
    m.networks.push({
      name: "camp_gear_pro",
      front_man: "gear_specialist",
      hocon: "./camp_gear_helper.network.json",
    });
    routes["/agent-manifest.json"] = JSON.stringify(m);

    const engine = new PeerDiagnosticEngine();
    const report = await engine.diagnose(`${baseUrl}/wrong_network_name`, { allowLoopback: true });
    assert.equal(report.status, "broken");
    assert.equal(report.faultClass, "manifest_name_mismatch");
    assert.equal(report.patch, null);
    assert.equal(report.availableNetworks?.length, 2);
  });

  it("12. missing_front_man: does NOT emit no-op network patch", async () => {
    const m = JSON.parse(routes["/agent-manifest.json"]);
    m.networks[0].front_man = "nonexistent_agent";
    routes["/agent-manifest.json"] = JSON.stringify(m);

    const engine = new PeerDiagnosticEngine();
    const report = await engine.diagnose(`${baseUrl}/camp_gear_helper`, { allowLoopback: true });
    assert.equal(report.status, "broken");
    assert.equal(report.faultClass, "missing_front_man");
    assert.equal(report.patch?.targetFile, "agent-manifest.json");
    assert.match(report.patch?.diff || "", /"front_man": "gear_specialist"/);

    const net = JSON.parse(routes["/camp_gear_helper.network.json"]);
    net.tools.push({ name: "second_agent", instructions: "helper", tools: [] });
    routes["/camp_gear_helper.network.json"] = JSON.stringify(net);
    const multiReport = await engine.diagnose(`${baseUrl}/camp_gear_helper`, { allowLoopback: true });
    assert.equal(multiReport.faultClass, "missing_front_man");
    assert.equal(multiReport.patch, null);
  });

  it("13. network.link_slots compatibility: recognizes declared link slot as valid link tool", async () => {
    const net = JSON.parse(routes["/camp_gear_helper.network.json"]);
    net.link_slots = {
      inventory_checker_missing: {
        description: "Optional external inventory service",
      },
    };
    net.tools[0].tools.push("inventory_checker_missing");
    routes["/camp_gear_helper.network.json"] = JSON.stringify(net);

    const engine = new PeerDiagnosticEngine();
    const report = await engine.diagnose(`${baseUrl}/camp_gear_helper`, { allowLoopback: true });
    assert.equal(report.status, "healthy");
    assert.equal(report.faultClass, null);
  });

  it("14. action_bridge_unreachable: 404 on declared action-bridge fails instead of reporting healthy", async () => {
    delete routes["/bridge/action-bridge.html"];
    const engine = new PeerDiagnosticEngine();
    const report = await engine.diagnose(`${baseUrl}/camp_gear_helper`, { allowLoopback: true });

    assert.equal(report.status, "broken");
    assert.equal(report.faultClass, "action_bridge_unreachable");
    assert.equal(report.artifactChecks, "passed");
    assert.equal(report.actionBridgeStatus, "unreachable");
  });

  it("15. canary credential in manifest does not leak through sanitizeReport", async () => {
    const m = JSON.parse(routes["/agent-manifest.json"]);
    m.networks[0].name = "camp_gear_v1";
    m.extra = { apiKey: "CANARY_NOT_A_REAL_CREDENTIAL_42" };
    routes["/agent-manifest.json"] = JSON.stringify(m);

    const engine = new PeerDiagnosticEngine();
    const report = await engine.diagnose(`${baseUrl}/camp_gear_helper`, { allowLoopback: true });
    const clean = sanitizeReport(report);
    const serialized = JSON.stringify(clean);

    assert.ok(!serialized.includes("CANARY_NOT_A_REAL_CREDENTIAL_42"), "Canary secret leaked in sanitized report!");
  });

  it("16. invalid_manifest_schema: handles {\"networks\":{}} cleanly without throwing", async () => {
    routes["/agent-manifest.json"] = JSON.stringify({ networks: {} });
    const engine = new PeerDiagnosticEngine();
    const report = await engine.diagnose(`${baseUrl}/camp_gear_helper`, { allowLoopback: true });

    assert.equal(report.status, "broken");
    assert.equal(report.faultClass, "invalid_manifest_schema");
    assert.equal(engine.latestReport?.faultClass, "invalid_manifest_schema");
  });

  it("17. unified diff passes git apply --check (and applies identically when temp dir writable)", async () => {
    const cases = [
      {
        setup: () => {
          routes["/agent-manifest.json"] = readFixtureFile("fault1_manifest_name", "agent-manifest.json");
          return routes["/agent-manifest.json"];
        },
        filename: "agent-manifest.json",
        fixtureRelDir: path.join("site-peer", "fixtures", "fault1_manifest_name"),
      },
      {
        setup: () => {
          routes["/camp_gear_helper.network.json"] = readFixtureFile("fault3_broken_ref", "camp_gear_helper.network.json");
          return routes["/camp_gear_helper.network.json"];
        },
        filename: "camp_gear_helper.network.json",
        fixtureRelDir: path.join("site-peer", "fixtures", "fault3_broken_ref"),
      },
    ];

    for (const testCase of cases) {
      loadHealthyRoutes();
      const beforeText = testCase.setup();
      const engine = new PeerDiagnosticEngine();
      const report = await engine.diagnose(`${baseUrl}/camp_gear_helper`, { allowLoopback: true });
      assert.ok(report.patch?.diff, `Expected diff for ${testCase.filename}`);

      let tmpDir = "";
      try {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "peerpatch-diff-"));
      } catch {
        tmpDir = "";
      }

      if (tmpDir) {
        try {
          fs.writeFileSync(path.join(tmpDir, testCase.filename), beforeText.replace(/\r\n/g, "\n"), "utf8");
          const diffPath = path.join(tmpDir, "generated.diff");
          fs.writeFileSync(diffPath, report.patch.diff, "utf8");

          execFileSync("git", ["init", "-q"], { cwd: tmpDir });
          execFileSync("git", ["config", "core.autocrlf", "false"], { cwd: tmpDir });
          execFileSync("git", ["apply", "--check", "generated.diff"], { cwd: tmpDir });
          execFileSync("git", ["apply", "generated.diff"], { cwd: tmpDir });

          const appliedText = fs.readFileSync(path.join(tmpDir, testCase.filename), "utf8");
          assert.equal(appliedText, report.patch.patchedContent);
        } finally {
          fs.rmSync(tmpDir, { recursive: true, force: true });
        }
      } else {
        // Read-only sandbox fallback: verify diff cleanly via stdin without writing temp files
        execFileSync(
          "git",
          ["apply", "--check", `--directory=${testCase.fixtureRelDir}`, "-"],
          { cwd: ROOT, input: report.patch.diff, encoding: "utf8" },
        );
      }
    }
  });

  it("18. target and sample isolation: Sample Replay followed by healthy live probe does NOT mark Retest (passed)", async () => {
    const engine = new PeerDiagnosticEngine();
    const sample = engine.loadSampleReplay();
    assert.equal(sample.source, "sample");

    const liveHealthy = await engine.diagnose(`${baseUrl}/camp_gear_helper`, { allowLoopback: true });
    assert.equal(liveHealthy.status, "healthy");
    assert.equal(
      engine.timeline.some((e) => e.stage === "Retest" && e.status === "passed"),
      false,
      "Sample failure must not cause a live probe on another URL to emit Retest (passed)",
    );
  });

  it("19. cross-origin HTTP 302 redirect is blocked before following without authorization", async () => {
    const m = JSON.parse(routes["/agent-manifest.json"]);
    m.networks[0].hocon = "./redirect-cross-origin";
    routes["/agent-manifest.json"] = JSON.stringify(m);

    const engine = new PeerDiagnosticEngine();
    let requestedRedirectTarget = false;
    const origFetch = engine.fetchNoStore.bind(engine);
    engine.fetchNoStore = async (url, opts) => {
      if (url.includes("127.0.0.1:4000")) requestedRedirectTarget = true;
      return origFetch(url, opts);
    };

    const blocked = await engine.diagnose(`${baseUrl}/camp_gear_helper`, { allowLoopback: true });
    assert.equal(blocked.status, "broken");
    assert.equal(blocked.faultClass, "derived_origin_blocked");
    assert.equal(requestedRedirectTarget, false);
  });

  it("20. rejected URL with query canary does NOT leak through report or sanitizeReport", async () => {
    const engine = new PeerDiagnosticEngine();
    const canary = "CANARY_NOT_A_REAL_CREDENTIAL_42";
    const report = await engine.diagnose(`https://fixture.invalid/peer?token=${canary}`);
    const clean = sanitizeReport(engine.getState());

    assert.equal(report.status, "broken");
    assert.equal(report.faultClass, "invalid_peer_url");
    assert.equal(JSON.stringify(report).includes(canary), false);
    assert.equal(JSON.stringify(clean).includes(canary), false);
    assert.equal(engine.targetUrl.includes(canary), false);
  });

  it("21. nested agent.tools object returns invalid_network_schema (not healthy)", async () => {
    const net = JSON.parse(routes["/camp_gear_helper.network.json"]);
    net.tools[0].tools = {};
    routes["/camp_gear_helper.network.json"] = JSON.stringify(net);

    const engine = new PeerDiagnosticEngine();
    const report = await engine.diagnose(`${baseUrl}/camp_gear_helper`, { allowLoopback: true });
    assert.equal(report.status, "broken");
    assert.equal(report.faultClass, "invalid_network_schema");
  });

  it("22. trailing-newline-only change generates non-empty unified diff", () => {
    const diff = createLineDiff("x", "x\n", "x.txt");
    assert.ok(diff.length > 0);
    assert.match(diff, /No newline at end of file/);
    assert.match(diff, /-x/);
    assert.match(diff, /\+x/);
  });

  it("23. manifest_name_mismatch with declared bridge sets actionBridgeStatus to not_checked", async () => {
    routes["/agent-manifest.json"] = readFixtureFile("fault1_manifest_name", "agent-manifest.json");
    const engine = new PeerDiagnosticEngine();
    const report = await engine.diagnose(`${baseUrl}/camp_gear_helper`, { allowLoopback: true });

    assert.equal(report.faultClass, "manifest_name_mismatch");
    assert.equal(report.actionBridgeStatus, "not_checked");
  });

  it("24. cycle reset: fresh healthy probe after prior recovery starts with Connect, not Retest", async () => {
    routes["/agent-manifest.json"] = readFixtureFile("fault1_manifest_name", "agent-manifest.json");
    const engine = new PeerDiagnosticEngine();
    const peerUrl = `${baseUrl}/camp_gear_helper`;

    const broken = await engine.diagnose(peerUrl, { allowLoopback: true });
    routes["/agent-manifest.json"] = broken.patch.patchedContent;
    const recovered = await engine.diagnose(peerUrl, { allowLoopback: true });
    assert.equal(recovered.status, "healthy");

    // Next fresh probe on the already-healthy target should emit Connect -> Diagnose, not Retest
    const beforeLen = engine.timeline.length;
    await engine.diagnose(peerUrl, { allowLoopback: true });
    const newEntries = engine.timeline.slice(beforeLen);
    assert.equal(newEntries[0]?.stage, "Connect");
    assert.equal(newEntries[1]?.stage, "Diagnose");
    assert.equal(newEntries[1]?.status, "passed");
  });

  it("25. multi-hop redirect A -> B -> A triggers per-hop cross-origin authorization on both hops", async () => {
    const m = JSON.parse(routes["/agent-manifest.json"]);
    m.networks[0].hocon = "./hop-one";

    const engine = new PeerDiagnosticEngine();
    const fetchedUrls = [];
    const authRequests = [];

    engine.onAuthorizeOutbound = async (req) => {
      authRequests.push(req);
      // Approve hop 1 (to 127.0.0.1:4000), decline hop 2 (redirecting back to baseUrl)
      return req.origin === "http://127.0.0.1:4000";
    };

    engine.fetchNoStore = async (url) => {
      fetchedUrls.push(url);
      if (url === `${baseUrl}/agent-manifest.json`) {
        return new Response(JSON.stringify(m), { status: 200 });
      }
      if (url === `${baseUrl}/hop-one`) {
        return new Response(null, {
          status: 302,
          headers: { Location: "http://127.0.0.1:4000/hop-two" },
        });
      }
      if (url === "http://127.0.0.1:4000/hop-two") {
        return new Response(null, {
          status: 302,
          headers: { Location: `${baseUrl}/should-not-fetch` },
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    };

    const blocked = await engine.diagnose(`${baseUrl}/camp_gear_helper`, { allowLoopback: true });
    assert.equal(blocked.status, "broken");
    assert.equal(blocked.faultClass, "derived_origin_blocked");
    assert.equal(authRequests.length, 2);
    assert.equal(authRequests[0].origin, "http://127.0.0.1:4000");
    assert.equal(authRequests[1].origin, new URL(baseUrl).origin);
    assert.equal(fetchedUrls.includes(`${baseUrl}/should-not-fetch`), false);
  });

  it("26. diagnostic_internal_error after manifest parse preserves actionBridgeStatus not_checked", async () => {
    const engine = new PeerDiagnosticEngine();
    const origCommit = engine.commitReport.bind(engine);
    let thrownOnce = false;
    engine.commitReport = (runId, report, ...rest) => {
      if (!thrownOnce && report.status === "healthy") {
        thrownOnce = true;
        throw new Error("Simulated internal fault");
      }
      return origCommit(runId, report, ...rest);
    };

    const report = await engine.diagnose(`${baseUrl}/camp_gear_helper`, { allowLoopback: true });
    assert.equal(report.status, "broken");
    assert.equal(report.faultClass, "diagnostic_internal_error");
    assert.equal(report.actionBridgeStatus, "not_checked");
  });

  it("27. extensionless canonical .html fallback verifies Cloudflare-style opaque redirect bridge with redirect: manual", async () => {
    const engine = new PeerDiagnosticEngine();
    const seenCalls = [];
    const origGlobalFetch = globalThis.fetch;
    globalThis.fetch = async (url, init = {}) => {
      seenCalls.push({ url: String(url), redirect: init.redirect });
      if (url === `${baseUrl}/bridge/action-bridge.html`) {
        return {
          type: "opaqueredirect",
          status: 0,
          ok: false,
          body: { cancel: async () => {} },
        };
      }
      if (url === `${baseUrl}/bridge/action-bridge`) {
        return new Response("<!doctype html><html><body>Bridge</body></html>", {
          status: 200,
          headers: { "Content-Type": "text/html" },
        });
      }
      return origGlobalFetch(url, init);
    };

    try {
      const report = await engine.diagnose(`${baseUrl}/camp_gear_helper`, { allowLoopback: true });
      assert.equal(report.status, "healthy");
      assert.equal(report.actionBridgeStatus, "reachable");
      assert.ok(seenCalls.length >= 4);
      assert.equal(
        seenCalls.every((c) => c.redirect === "manual"),
        true,
        "All fetches must keep redirect: manual",
      );
      assert.ok(seenCalls.some((c) => c.url === `${baseUrl}/bridge/action-bridge`));
      const bridgeEv = report.evidence.find((e) => e.step === "Verify action bridge");
      assert.match(bridgeEv?.detail || "", /extensionless URL.*reachable/i);
    } finally {
      globalThis.fetch = origGlobalFetch;
    }
  });

  it("28. opaque redirect on non-.html URL or persistent opaque redirect fails closed with derived_url_blocked", async () => {
    const engine1 = new PeerDiagnosticEngine();
    engine1.fetchNoStore = async (url) => {
      if (url === `${baseUrl}/agent-manifest.json`) {
        return new Response(routes["/agent-manifest.json"], { status: 200 });
      }
      if (url === `${baseUrl}/camp_gear_helper.network.json`) {
        return {
          type: "opaqueredirect",
          status: 0,
          ok: false,
          body: { cancel: async () => {} },
        };
      }
      return new Response("", { status: 404 });
    };

    const nonHtmlBlocked = await engine1.diagnose(`${baseUrl}/camp_gear_helper`, { allowLoopback: true });
    assert.equal(nonHtmlBlocked.status, "broken");
    assert.equal(nonHtmlBlocked.faultClass, "derived_url_blocked");

    const engine2 = new PeerDiagnosticEngine();
    engine2.fetchNoStore = async (url) => {
      if (url === `${baseUrl}/agent-manifest.json`) {
        return new Response(routes["/agent-manifest.json"], { status: 200 });
      }
      if (url === `${baseUrl}/camp_gear_helper.network.json`) {
        return new Response(routes["/camp_gear_helper.network.json"], { status: 200 });
      }
      if (url === `${baseUrl}/bridge/action-bridge.html` || url === `${baseUrl}/bridge/action-bridge`) {
        return {
          type: "opaqueredirect",
          status: 0,
          ok: false,
          body: { cancel: async () => {} },
        };
      }
      return new Response("", { status: 404 });
    };

    const doubleOpaqueBlocked = await engine2.diagnose(`${baseUrl}/camp_gear_helper`, { allowLoopback: true });
    assert.equal(doubleOpaqueBlocked.status, "broken");
    assert.equal(doubleOpaqueBlocked.faultClass, "derived_url_blocked");
  });
});
