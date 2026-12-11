import { peerPatchEngine, sanitizeReport } from "./diagnostic-engine.js";

const SAMPLE_DEMO_URL = "https://camp-gear-demo.example/camp_gear_helper";
const PARTNER_NETWORK_URL = "https://peerpatch-peer.pages.dev/camp_gear_helper";
const PARTNER_HOST = new URL(PARTNER_NETWORK_URL).host;
const PARTNER_LABEL = "Camp Gear Helper";
const PARTNER_CONSENT_KEY = `partner-consent:${PARTNER_NETWORK_URL}`;

const els = {
  page: () => document.querySelector(".page"),
  urlInput: () => document.querySelector("#peer-url-input"),
  diagnoseBtn: () => document.querySelector("#diagnose-btn"),
  retestBtn: () => document.querySelector("#retest-btn"),
  sampleReplayBtn: () => document.querySelector("#sample-replay-btn"),
  exportBtn: () => document.querySelector("#export-report-btn"),
  healthPill: () => document.querySelector("#health-pill"),
  mttrValue: () => document.querySelector("#mttr-value"),
  summaryBox: () => document.querySelector("#summary-box"),
  evidenceSection: () => document.querySelector("#evidence-section"),
  evidenceList: () => document.querySelector("#evidence-list"),
  patchSection: () => document.querySelector("#patch-section"),
  patchMeta: () => document.querySelector("#patch-meta"),
  patchFileChip: () => document.querySelector("#patch-file-chip"),
  patchDiffStat: () => document.querySelector("#patch-diff-stat"),
  patchDiff: () => document.querySelector("#patch-diff"),
  copyDiffBtn: () => document.querySelector("#copy-diff-btn"),
  downloadPatchBtn: () => document.querySelector("#download-patch-btn"),
  timelineList: () => document.querySelector("#timeline-list"),
  pipeline: () => document.querySelector(".pipeline"),
  stageConnect: () => document.querySelector("#stage-connect"),
  stageDiagnose: () => document.querySelector("#stage-diagnose"),
  stagePatch: () => document.querySelector("#stage-patch"),
  stageRetest: () => document.querySelector("#stage-retest"),
  topology: () => document.querySelector(".topology"),
};

function setStageClass(el, state) {
  if (!el) return;
  el.classList.remove("active", "passed", "failed", "ready");
  if (state) el.classList.add(state);
}

function setRailSeg(segNum, state) {
  const seg = document.querySelector(`.rail-seg[data-seg="${segNum}"]`);
  if (seg) seg.dataset.state = state || "idle";
}

function computeMttr(cycleEntries) {
  if (!cycleEntries || cycleEntries.length < 2) return "";
  const firstFail = cycleEntries.find((t) => t.status === "failed");
  const lastPass = [...cycleEntries].reverse().find((t) => t.stage === "Retest" && t.status === "passed");
  if (!firstFail || !lastPass) return "";
  const t0 = Date.parse(firstFail.timestamp);
  const t1 = Date.parse(lastPass.timestamp);
  if (Number.isNaN(t0) || Number.isNaN(t1) || t1 < t0) return "";
  const sec = (t1 - t0) / 1000;
  return sec >= 10 ? `in ${Math.round(sec)}s` : `in ${sec.toFixed(1)}s`;
}

function renderStages(report, timeline) {
  const page = els.page();
  const pipeline = els.pipeline();
  const mttrEl = els.mttrValue();

  if (!report) {
    setStageClass(els.stageConnect(), "");
    setStageClass(els.stageDiagnose(), "");
    setStageClass(els.stagePatch(), "");
    setStageClass(els.stageRetest(), "");
    setRailSeg(1, "idle");
    setRailSeg(2, "idle");
    setRailSeg(3, "idle");
    if (page) page.dataset.phase = "idle";
    if (pipeline) pipeline.dataset.phase = "idle";
    if (mttrEl) mttrEl.textContent = "";
    return;
  }

  if (report.isSampleReplay || report.source === "sample") {
    setStageClass(els.stageConnect(), "passed");
    setStageClass(els.stageDiagnose(), "failed");
    setStageClass(els.stagePatch(), report.patch ? "ready" : "");
    setStageClass(els.stageRetest(), "");
    setRailSeg(1, "failed");
    setRailSeg(2, report.patch ? "ready" : "idle");
    setRailSeg(3, "idle");
    if (page) page.dataset.phase = "fault";
    if (pipeline) pipeline.dataset.phase = "fault";
    if (mttrEl) mttrEl.textContent = "";
    return;
  }

  const targetEntries = timeline.filter(
    (t) => t.source === "live" && t.targetKey === report.peerUrl,
  );
  // Isolate current recovery cycle: only look from the latest passed baseline forward (if any), up to the current runId
  let cycleStartIdx = 0;
  for (let i = targetEntries.length - 1; i >= 0; i--) {
    const entry = targetEntries[i];
    if ((entry.runId ?? 0) < (report.runId ?? 0) && (entry.stage === "Diagnose" || entry.stage === "Retest") && entry.status === "passed") {
      cycleStartIdx = i + 1;
      break;
    }
  }
  const cycleEntries = targetEntries.slice(cycleStartIdx).filter((t) => (t.runId ?? 0) <= (report.runId ?? Infinity));
  const hasRetestPass = cycleEntries.some((t) => t.stage === "Retest" && t.status === "passed");
  const hasAnyFailure = cycleEntries.some((t) => t.status === "failed");

  if (report.status === "broken" || report.status === "cancelled") {
    const connectFailed = report.faultClass === "cors_or_unreachable"
      || report.faultClass === "probe_declined"
      || report.faultClass === "invalid_peer_url";
    setStageClass(els.stageConnect(), connectFailed ? "failed" : "passed");
    setStageClass(els.stageDiagnose(), "failed");
    setStageClass(els.stagePatch(), report.patch ? "ready" : "");
    setStageClass(els.stageRetest(), "");
    setRailSeg(1, "failed");
    setRailSeg(2, report.patch ? "ready" : "idle");
    setRailSeg(3, "idle");
    if (page) page.dataset.phase = "fault";
    if (pipeline) pipeline.dataset.phase = "fault";
    if (mttrEl) mttrEl.textContent = "";
  } else {
    setStageClass(els.stageConnect(), "passed");
    setStageClass(els.stageDiagnose(), "passed");
    setStageClass(els.stagePatch(), hasAnyFailure ? "passed" : "");
    setStageClass(els.stageRetest(), hasRetestPass ? "passed" : "active");
    setRailSeg(1, "passed");
    setRailSeg(2, "passed");
    setRailSeg(3, hasRetestPass ? "passed" : "active");
    const phase = hasRetestPass ? "recovered" : "healthy";
    if (page) page.dataset.phase = phase;
    if (pipeline) pipeline.dataset.phase = phase;
    if (mttrEl) mttrEl.textContent = hasRetestPass ? computeMttr(cycleEntries) : "";
  }
}

function syncRetestButtonState(report) {
  const inputVal = els.urlInput()?.value.trim() || "";
  const isSampleTarget = Boolean(report?.isSampleReplay) || inputVal === SAMPLE_DEMO_URL;
  if (els.retestBtn()) {
    els.retestBtn().disabled = isSampleTarget;
    els.retestBtn().title = isSampleTarget
      ? "Sample Replay cannot be live-retested. Enter a real peer URL first."
      : "";
  }
}

function classifyDiffLine(line) {
  if (line.startsWith("+++ ") || line.startsWith("--- ")) return "diff-file";
  if (line.startsWith("@@")) return "diff-hunk";
  if (line.startsWith("\\")) return "diff-meta";
  if (line.startsWith("+")) return "diff-add";
  if (line.startsWith("-")) return "diff-del";
  return "diff-ctx";
}

function parseHunkHeader(line) {
  const match = /^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@/.exec(line);
  if (!match) return null;
  return { oldStart: Number(match[1]), newStart: Number(match[2]) };
}

/**
 * Splits a single - / + line pair into common prefix, changed middle, common suffix.
 * Only highlights the changed span when prefix + suffix share meaningful structure.
 */
function computeWordDiffPair(delBody, addBody) {
  const minLen = Math.min(delBody.length, addBody.length);
  let prefix = 0;
  while (prefix < minLen && delBody[prefix] === addBody[prefix]) {
    prefix++;
  }
  let suffix = 0;
  while (
    suffix < minLen - prefix
    && delBody[delBody.length - 1 - suffix] === addBody[addBody.length - 1 - suffix]
  ) {
    suffix++;
  }
  // Only apply word-level highlight if there is at least some shared context
  if (prefix + suffix < 3) return null;
  return {
    delParts: [
      delBody.slice(0, prefix),
      delBody.slice(prefix, delBody.length - suffix),
      delBody.slice(delBody.length - suffix),
    ],
    addParts: [
      addBody.slice(0, prefix),
      addBody.slice(prefix, addBody.length - suffix),
      addBody.slice(addBody.length - suffix),
    ],
  };
}

function appendHighlightedCode(container, prefixChar, parts) {
  container.appendChild(document.createTextNode(prefixChar));
  const [pre, mid, suf] = parts;
  if (pre) container.appendChild(document.createTextNode(pre));
  if (mid) {
    const mark = document.createElement("span");
    mark.className = "diff-word";
    mark.textContent = mid;
    container.appendChild(mark);
  }
  if (suf) container.appendChild(document.createTextNode(suf));
}

function renderDiff(pre, diffText, statEl) {
  if (!pre) return;
  pre.replaceChildren();
  if (statEl) {
    statEl.replaceChildren();
    statEl.classList.add("hidden");
  }

  const raw = String(diffText || "");
  if (!raw) {
    pre.dataset.empty = "true";
    return;
  }
  const lines = raw.split(/\r?\n/);
  if (lines.length && lines[lines.length - 1] === "") {
    lines.pop();
  }
  if (!lines.length) {
    pre.dataset.empty = "true";
    return;
  }
  pre.dataset.empty = "false";

  // Pre-compute word-diff highlights for adjacent 1-to-1 or contiguous - / + blocks
  const wordHighlights = new Array(lines.length).fill(null);
  let idx = 0;
  while (idx < lines.length) {
    if (classifyDiffLine(lines[idx]) === "diff-del") {
      const delStart = idx;
      while (idx < lines.length && classifyDiffLine(lines[idx]) === "diff-del") idx++;
      const addStart = idx;
      while (idx < lines.length && classifyDiffLine(lines[idx]) === "diff-add") idx++;
      const delCount = addStart - delStart;
      const addCount = idx - addStart;
      const pairCount = Math.min(delCount, addCount);
      for (let p = 0; p < pairCount; p++) {
        const dLine = lines[delStart + p];
        const aLine = lines[addStart + p];
        const pair = computeWordDiffPair(dLine.slice(1), aLine.slice(1));
        if (pair) {
          wordHighlights[delStart + p] = { prefix: "-", parts: pair.delParts };
          wordHighlights[addStart + p] = { prefix: "+", parts: pair.addParts };
        }
      }
    } else {
      idx++;
    }
  }

  let oldLine = null;
  let newLine = null;
  let addTotal = 0;
  let delTotal = 0;

  const frag = document.createDocumentFragment();
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const kind = classifyDiffLine(line);
    const row = document.createElement("span");
    row.className = `diff-line ${kind}`;

    if (kind === "diff-file" || kind === "diff-hunk" || kind === "diff-meta") {
      if (kind === "diff-hunk") {
        const parsed = parseHunkHeader(line);
        if (parsed) {
          oldLine = parsed.oldStart;
          newLine = parsed.newStart;
        }
      }
      row.textContent = line || " ";
      frag.appendChild(row);
      continue;
    }

    const lnOld = document.createElement("span");
    lnOld.className = "ln";
    lnOld.setAttribute("aria-hidden", "true");
    const lnNew = document.createElement("span");
    lnNew.className = "ln";
    lnNew.setAttribute("aria-hidden", "true");

    if (kind === "diff-del") {
      delTotal++;
      lnOld.textContent = oldLine !== null ? String(oldLine++) : "";
      lnNew.textContent = "";
    } else if (kind === "diff-add") {
      addTotal++;
      lnOld.textContent = "";
      lnNew.textContent = newLine !== null ? String(newLine++) : "";
    } else {
      lnOld.textContent = oldLine !== null ? String(oldLine++) : "";
      lnNew.textContent = newLine !== null ? String(newLine++) : "";
    }

    const code = document.createElement("span");
    code.className = "code";
    const wh = wordHighlights[i];
    if (wh) {
      appendHighlightedCode(code, wh.prefix, wh.parts);
    } else {
      code.textContent = line || " ";
    }

    row.append(lnOld, lnNew, code);
    frag.appendChild(row);
  }
  pre.appendChild(frag);

  if (statEl && (addTotal || delTotal)) {
    const addSpan = document.createElement("span");
    addSpan.className = "stat-add";
    addSpan.textContent = `+${addTotal}`;
    const delSpan = document.createElement("span");
    delSpan.className = "stat-del";
    delSpan.textContent = `−${delTotal}`;
    statEl.append(addSpan, delSpan);
    statEl.classList.remove("hidden");
  }
}

function extractFirstDiffPair(diffText) {
  if (!diffText) return null;
  const lines = String(diffText).split(/\r?\n/);
  for (let i = 0; i < lines.length - 1; i++) {
    const a = lines[i];
    const b = lines[i + 1];
    if (a.startsWith("-") && !a.startsWith("---") && b.startsWith("+") && !b.startsWith("+++")) {
      return { actual: a.slice(1).trim(), expected: b.slice(1).trim() };
    }
  }
  return null;
}

function renderSummary(box, report) {
  if (!box) return;
  box.replaceChildren();
  box.classList.remove("is-empty", "is-fault", "is-healthy");

  const isHealthy = report.status === "healthy" && !report.isSampleReplay;
  box.classList.add(isHealthy ? "is-healthy" : "is-fault");

  const head = document.createElement("div");
  head.className = "rc-head";

  const kicker = document.createElement("span");
  kicker.className = "rc-kicker";
  kicker.textContent = isHealthy ? "Healthy" : (report.status === "cancelled" ? "Declined" : "Fault");

  const code = document.createElement("span");
  code.className = "rc-code";
  code.textContent = isHealthy
    ? (report.peerUrl || "Peer verified")
    : (report.faultClass || "diagnostic_failure");

  head.append(kicker, code);

  if (report.isSampleReplay) {
    const tag = document.createElement("span");
    tag.className = "rc-tag";
    tag.textContent = "Sample replay · non-live";
    head.appendChild(tag);
  }

  const summary = document.createElement("p");
  summary.className = "rc-summary";
  summary.textContent = report.summary || "";

  box.append(head, summary);

  // Build structured expected vs actual table from patch diff + evidence field
  const firstField = (report.evidence || []).find((e) => e.field)?.field || "";
  const pair = !isHealthy ? extractFirstDiffPair(report.patch?.diff) : null;
  if (pair || firstField) {
    const table = document.createElement("dl");
    table.className = "rc-table";
    if (firstField) {
      const dt = document.createElement("dt");
      dt.textContent = "Field";
      const dd = document.createElement("dd");
      dd.className = "rc-field";
      const filePrefix = report.patch?.targetFile ? `${report.patch.targetFile} → ` : "";
      dd.textContent = `${filePrefix}${firstField}`;
      table.append(dt, dd);
    }
    if (pair) {
      const dtA = document.createElement("dt");
      dtA.textContent = "Actual";
      const ddA = document.createElement("dd");
      ddA.className = "rc-actual";
      ddA.textContent = pair.actual;

      const dtE = document.createElement("dt");
      dtE.textContent = "Expected";
      const ddE = document.createElement("dd");
      ddE.className = "rc-expected";
      ddE.textContent = pair.expected;

      table.append(dtA, ddA, dtE, ddE);
    }
    box.appendChild(table);
  }

  const kv = document.createElement("dl");
  kv.className = "rc-kv";
  const entries = [
    ["Owner", report.owner || "unknown", ""],
    ["Artifacts", report.artifactChecks || "unknown", report.artifactChecks === "valid" ? "good" : (report.artifactChecks === "failed" ? "bad" : "")],
    ["Bridge", report.actionBridgeStatus || "unknown", report.actionBridgeStatus === "valid" ? "good" : (report.actionBridgeStatus === "failed" ? "bad" : "")],
    ["Execution", report.executionStatus || "not_run", report.executionStatus === "passed" ? "good" : (report.executionStatus === "failed" ? "bad" : "")],
  ];
  for (const [k, v, tone] of entries) {
    const wrap = document.createElement("div");
    const dt = document.createElement("dt");
    dt.textContent = `${k}:`;
    const dd = document.createElement("dd");
    dd.textContent = v;
    if (tone) dd.dataset.tone = tone;
    wrap.append(dt, dd);
    kv.appendChild(wrap);
  }
  box.appendChild(kv);
}

function renderState(state) {
  const { latestReport: report, timeline, targetUrl } = state;
  if (els.urlInput() && document.activeElement !== els.urlInput() && targetUrl) {
    els.urlInput().value = targetUrl;
  }

  els.exportBtn().disabled = !report;
  syncRetestButtonState(report);
  renderStages(report, timeline);

  if (report) {
    const pill = els.healthPill();
    if (report.isSampleReplay) {
      pill.textContent = `Sample Replay · ${report.faultClass}`;
      pill.className = "pill fail";
    } else if (report.status === "healthy") {
      pill.textContent = `Artifacts Valid · Exec: ${report.executionStatus || "not_run"}`;
      pill.className = "pill ok";
    } else if (report.status === "cancelled") {
      pill.textContent = `Declined · ${report.faultClass}`;
      pill.className = "pill fail";
    } else {
      pill.textContent = `Broken · ${report.faultClass}`;
      pill.className = "pill fail";
    }

    renderSummary(els.summaryBox(), report);

    const evList = els.evidenceList();
    evList.replaceChildren();
    const evidenceItems = report.evidence || [];
    const isBrokenReport = report.isSampleReplay || report.status === "broken" || report.status === "cancelled";
    evidenceItems.forEach((item, idx) => {
      const li = document.createElement("li");
      const isFaultItem = isBrokenReport && (Boolean(item.field) || idx === evidenceItems.length - 1);
      li.dataset.tone = isFaultItem ? "fault" : "ok";

      const head = document.createElement("div");
      head.className = "evidence-head";
      const strong = document.createElement("strong");
      strong.textContent = item.step || "Step";
      head.appendChild(strong);

      if (item.url) {
        const urlSpan = document.createElement("span");
        urlSpan.className = "evidence-field";
        urlSpan.textContent = item.url;
        head.appendChild(urlSpan);
      }
      if (item.field) {
        const fieldSpan = document.createElement("span");
        fieldSpan.className = "evidence-path";
        fieldSpan.textContent = `[${item.field}]`;
        head.appendChild(fieldSpan);
      }

      const detail = document.createElement("div");
      detail.className = "evidence-detail";
      detail.textContent = item.detail || "";
      li.append(head, detail);
      evList.appendChild(li);
    });
    els.evidenceSection().classList.toggle("hidden", !evidenceItems.length);

    const chip = els.patchFileChip();
    if (report.patch) {
      els.patchSection().classList.remove("hidden");
      els.patchMeta().textContent = `Target: ${report.patch.targetFile} — ${report.patch.description}`;
      if (chip) {
        chip.textContent = report.patch.targetFile || "";
        chip.classList.toggle("hidden", !report.patch.targetFile);
      }
      renderDiff(els.patchDiff(), report.patch.diff || "", els.patchDiffStat());
      els.downloadPatchBtn().disabled = !report.patch.patchedContent;
    } else {
      els.patchSection().classList.add("hidden");
      if (chip) {
        chip.textContent = "";
        chip.classList.add("hidden");
      }
      renderDiff(els.patchDiff(), "", els.patchDiffStat());
    }
  }

  // Reflect latest consent status strictly for the configured partner camp_gear_helper@peer
  const topo = els.topology();
  if (topo) {
    const latestConsent = [...timeline]
      .reverse()
      .find((t) => t.stage === "Consent" && t.source !== "sample" && t.targetKey === PARTNER_CONSENT_KEY);
    topo.dataset.link = latestConsent ? latestConsent.status : "idle";
  }

  const tl = els.timelineList();
  tl.replaceChildren();
  if (!timeline.length) {
    const li = document.createElement("li");
    li.className = "muted";
    li.textContent = "Waiting for first probe or agent turn…";
    tl.appendChild(li);
  } else {
    for (const entry of [...timeline].reverse()) {
      const li = document.createElement("li");
      li.dataset.status = entry.status || "info";
      const parsedTime = new Date(entry.timestamp);
      const time = Number.isNaN(parsedTime.getTime())
        ? String(entry.timestamp || "").slice(11, 19)
        : parsedTime.toLocaleTimeString([], { hour12: false });

      const timeSpan = document.createElement("span");
      timeSpan.className = "timeline-time";
      timeSpan.textContent = time;

      const bodySpan = document.createElement("span");
      bodySpan.className = "timeline-body";

      if (entry.source === "sample") {
        const sampleTag = document.createElement("span");
        sampleTag.className = "timeline-sample";
        sampleTag.textContent = "sample";
        bodySpan.appendChild(sampleTag);
      }

      const stageSpan = document.createElement("span");
      stageSpan.className = "timeline-stage";
      stageSpan.textContent = entry.stage || "Event";

      const statusSpan = document.createElement("span");
      statusSpan.className = "timeline-status";
      statusSpan.textContent = ` (${entry.status})`;

      const detailText = document.createTextNode(`: ${entry.detail}`);
      bodySpan.append(stageSpan, statusSpan, detailText);

      li.append(timeSpan, bodySpan);
      tl.appendChild(li);
    }
  }
}

function downloadText(filename, content) {
  const blob = new Blob([content], { type: "application/json;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

function wireControls() {
  peerPatchEngine.onAuthorizeOutbound = async (req) => {
    const actor = req.initiator === "model" ? "PeerPatch AI Agent" : "PeerPatch Browser Probe";
    const lines = [
      `${actor} requests outbound access:`,
      `Origin: ${req.origin}`,
      `URL: ${req.url}`,
      `Purpose: ${req.purpose}`,
      req.crossOriginFromTarget ? "(Cross-origin derived resource referenced by manifest)" : "",
      "",
      "Allow this request?",
    ].filter(Boolean);
    const allowed = window.confirm(lines.join("\n"));
    peerPatchEngine.recordRuntimeEvent(
      "Consent",
      allowed ? "allowed" : "declined",
      `${allowed ? "Approved" : "Declined"} outbound probe to ${req.origin} (${req.initiator}).`,
      req.origin,
      req.url,
    );
    return allowed;
  };

  peerPatchEngine.subscribe(renderState);

  const runProbe = async () => {
    const url = els.urlInput().value.trim();
    els.diagnoseBtn().disabled = true;
    els.retestBtn().disabled = true;
    try {
      await peerPatchEngine.diagnose(url, { initiator: "visitor" });
    } finally {
      els.diagnoseBtn().disabled = false;
      syncRetestButtonState(peerPatchEngine.latestReport);
    }
  };

  els.diagnoseBtn()?.addEventListener("click", runProbe);
  els.retestBtn()?.addEventListener("click", runProbe);
  els.urlInput()?.addEventListener("input", () => {
    syncRetestButtonState(peerPatchEngine.latestReport);
  });

  els.copyDiffBtn()?.addEventListener("click", async () => {
    const diff = peerPatchEngine.latestReport?.patch?.diff || "";
    if (!diff) return;
    await navigator.clipboard.writeText(diff);
    els.copyDiffBtn().textContent = "Copied!";
    setTimeout(() => {
      if (els.copyDiffBtn()) els.copyDiffBtn().textContent = "Copy Diff";
    }, 1400);
  });

  els.downloadPatchBtn()?.addEventListener("click", () => {
    const patch = peerPatchEngine.latestReport?.patch;
    if (!patch?.patchedContent) return;
    downloadText(patch.targetFile || "patched.json", patch.patchedContent);
  });

  els.sampleReplayBtn()?.addEventListener("click", () => {
    peerPatchEngine.loadSampleReplay();
  });

  els.exportBtn()?.addEventListener("click", () => {
    const clean = sanitizeReport(peerPatchEngine.getState());
    downloadText("peerpatch-diagnostic-report.json", `${JSON.stringify(clean, null, 2)}\n`);
  });
}

function syncAssistantStatus(engine, statusEl) {
  if (!statusEl || !engine) return;
  const needsKey = !engine.mockLLM && (!engine.byokKey || engine.byokKey === "demo");
  if (needsKey) {
    statusEl.dataset.state = "warn";
    statusEl.textContent = "BYOK key needed below for live agent delegation. Diagnose and generate patches without an AI key.";
    return;
  }
  const activeModel = engine.byokModel || engine.network?.config?.llm_config?.model_name || "configured model";
  statusEl.dataset.state = "ok";
  statusEl.textContent = `PeerPatch coordinator & patch_advisor connected (${activeModel}).`;
}

function hasPartnerToolDeclared(network) {
  const agents = network?.config?.tools;
  if (!Array.isArray(agents)) return false;
  return agents.some((agent) => Array.isArray(agent?.tools) && agent.tools.includes(PARTNER_NETWORK_URL));
}

async function startAssistant() {
  const status = document.querySelector("#assistant-status");
  const siteBase = new URL("./", import.meta.url).href;
  try {
    const { boot } = await import("./runtime/index.js");
    const booted = await boot("#agent-app", {
      originUrl: siteBase,
      sandboxWorkerUrl: new URL("runtime/sandbox-worker.js", siteBase).href,
    });

    const originalConsent = booted.engine.onConsent;
    booted.engine.onConsent = async (info) => {
      const capturedRunId = peerPatchEngine.latestRunId;
      const decision = await originalConsent(info);
      const label = info?.peerLabel || info?.label || info?.peerOrigin || info?.host || "peer";
      const origin = info?.peerOrigin || info?.host || "";
      const partnerDeclared = hasPartnerToolDeclared(booted.engine.top?.network);
      const matchesUrlIfPresent = !info?.peerUrl || info.peerUrl === PARTNER_NETWORK_URL;
      const isConfiguredPartner = partnerDeclared
        && info?.kind === "network"
        && info?.peerLabel === PARTNER_LABEL
        && origin === PARTNER_HOST
        && matchesUrlIfPresent;
      const consentTargetKey = isConfiguredPartner
        ? PARTNER_CONSENT_KEY
        : `runtime-consent:${info?.kind || "other"}:${origin || "unknown"}`;
      if (decision === "decline") {
        peerPatchEngine.recordRuntimeEvent(
          "Consent",
          "declined",
          `Visitor declined outbound call to ${label} (${origin}). Stopped per consent boundary.`,
          origin,
          consentTargetKey,
          capturedRunId,
        );
      } else {
        peerPatchEngine.recordRuntimeEvent(
          "Consent",
          "allowed",
          `Visitor approved (${decision}) outbound call to ${label} (${origin}).`,
          origin,
          consentTargetKey,
          capturedRunId,
        );
      }
      return decision;
    };

    syncAssistantStatus(booted.engine, status);
    const appRoot = document.querySelector("#agent-app");
    appRoot?.addEventListener("change", () => syncAssistantStatus(booted.engine, status));
    appRoot?.addEventListener("click", () => {
      setTimeout(() => syncAssistantStatus(booted.engine, status), 0);
    });
  } catch (error) {
    if (status) {
      status.dataset.state = "error";
      status.textContent = "Assistant failed to load; deterministic Diagnose & Patch above still works.";
    }
    console.error("PeerPatch assistant startup failed", error);
  }
}

wireControls();
renderState(peerPatchEngine.getState());
startAssistant();
