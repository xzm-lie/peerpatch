import { peerPatchEngine, sanitizeReport } from "./diagnostic-engine.js";

const SAMPLE_DEMO_URL = "https://camp-gear-demo.example/camp_gear_helper";

const els = {
  urlInput: () => document.querySelector("#peer-url-input"),
  diagnoseBtn: () => document.querySelector("#diagnose-btn"),
  retestBtn: () => document.querySelector("#retest-btn"),
  sampleReplayBtn: () => document.querySelector("#sample-replay-btn"),
  exportBtn: () => document.querySelector("#export-report-btn"),
  healthPill: () => document.querySelector("#health-pill"),
  summaryBox: () => document.querySelector("#summary-box"),
  evidenceSection: () => document.querySelector("#evidence-section"),
  evidenceList: () => document.querySelector("#evidence-list"),
  patchSection: () => document.querySelector("#patch-section"),
  patchMeta: () => document.querySelector("#patch-meta"),
  patchDiff: () => document.querySelector("#patch-diff"),
  copyDiffBtn: () => document.querySelector("#copy-diff-btn"),
  downloadPatchBtn: () => document.querySelector("#download-patch-btn"),
  timelineList: () => document.querySelector("#timeline-list"),
  stageConnect: () => document.querySelector("#stage-connect"),
  stageDiagnose: () => document.querySelector("#stage-diagnose"),
  stagePatch: () => document.querySelector("#stage-patch"),
  stageRetest: () => document.querySelector("#stage-retest"),
};

function setStageClass(el, state) {
  if (!el) return;
  el.classList.remove("active", "passed", "failed", "ready");
  if (state) el.classList.add(state);
}

function renderStages(report, timeline) {
  if (!report) {
    setStageClass(els.stageConnect(), "");
    setStageClass(els.stageDiagnose(), "");
    setStageClass(els.stagePatch(), "");
    setStageClass(els.stageRetest(), "");
    return;
  }

  if (report.isSampleReplay || report.source === "sample") {
    setStageClass(els.stageConnect(), "passed");
    setStageClass(els.stageDiagnose(), "failed");
    setStageClass(els.stagePatch(), report.patch ? "ready" : "");
    setStageClass(els.stageRetest(), "");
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
  } else {
    setStageClass(els.stageConnect(), "passed");
    setStageClass(els.stageDiagnose(), "passed");
    setStageClass(els.stagePatch(), hasAnyFailure ? "passed" : "");
    setStageClass(els.stageRetest(), hasRetestPass ? "passed" : "active");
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

    const statusLine = `Artifacts: ${report.artifactChecks || "unknown"} | Bridge: ${report.actionBridgeStatus || "unknown"} | Execution: ${report.executionStatus || "not_run"}`;
    els.summaryBox().textContent = `${report.summary}  (Owner: ${report.owner}) — ${statusLine}`;

    const evList = els.evidenceList();
    evList.innerHTML = "";
    for (const item of report.evidence || []) {
      const li = document.createElement("li");
      const strong = document.createElement("strong");
      strong.textContent = item.step || "Step";
      const span = document.createElement("span");
      span.className = "evidence-field";
      const fieldText = item.field ? ` [${item.field}]` : "";
      span.textContent = ` ${item.url || ""}${fieldText}`;
      const br = document.createElement("br");
      const detail = document.createTextNode(item.detail || "");
      li.append(strong, span, br, detail);
      evList.appendChild(li);
    }
    els.evidenceSection().classList.toggle("hidden", !(report.evidence || []).length);

    if (report.patch) {
      els.patchSection().classList.remove("hidden");
      els.patchMeta().textContent = `Target: ${report.patch.targetFile} — ${report.patch.description}`;
      els.patchDiff().textContent = report.patch.diff || "";
      els.downloadPatchBtn().disabled = !report.patch.patchedContent;
    } else {
      els.patchSection().classList.add("hidden");
    }
  }

  const tl = els.timelineList();
  tl.innerHTML = "";
  if (!timeline.length) {
    const li = document.createElement("li");
    li.className = "muted";
    li.textContent = "Waiting for first probe or agent turn…";
    tl.appendChild(li);
  } else {
    for (const entry of [...timeline].reverse()) {
      const li = document.createElement("li");
      const parsedTime = new Date(entry.timestamp);
      const time = Number.isNaN(parsedTime.getTime())
        ? String(entry.timestamp || "").slice(11, 19)
        : parsedTime.toLocaleTimeString([], { hour12: false });
      const tag = entry.source === "sample" ? "[sample] " : "";
      li.textContent = `[${time}] ${tag}${entry.stage} (${entry.status}): ${entry.detail}`;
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
    statusEl.textContent = "Add your AI provider key below (BYOK, or connect OpenRouter / Otari) to run the live PeerPatch coordinator and Camp Gear Helper loop.";
    return;
  }
  const activeModel = engine.byokModel || engine.network?.config?.llm_config?.model_name || "configured model";
  statusEl.textContent = `PeerPatch coordinator & patch_advisor connected (${activeModel}).`;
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
      const capturedTarget = peerPatchEngine.targetUrl;
      const capturedRunId = peerPatchEngine.latestRunId;
      const decision = await originalConsent(info);
      const label = info?.peerLabel || info?.label || info?.peerOrigin || info?.host || "peer";
      const origin = info?.peerOrigin || info?.host || "";
      if (decision === "decline") {
        peerPatchEngine.recordRuntimeEvent(
          "Consent",
          "declined",
          `Visitor declined outbound call to ${label} (${origin}). Stopped per consent boundary.`,
          origin,
          capturedTarget,
          capturedRunId,
        );
      } else {
        peerPatchEngine.recordRuntimeEvent(
          "Consent",
          "allowed",
          `Visitor approved (${decision}) outbound call to ${label} (${origin}).`,
          origin,
          capturedTarget,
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
    if (status) status.textContent = "Assistant failed to load; deterministic Diagnose & Patch above still works.";
    console.error("PeerPatch assistant startup failed", error);
  }
}

wireControls();
renderState(peerPatchEngine.getState());
startAssistant();
