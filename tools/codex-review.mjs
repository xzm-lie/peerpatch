import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "..");
const REVIEWS_DIR = path.join(REPO_ROOT, "docs", "reviews");
const TASK_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const VALID_EFFORTS = new Set(["low", "medium", "high"]);

function parseArgs(argv) {
  const opts = {
    taskId: `review-${Date.now()}`,
    timeoutMs: 420_000,
    effort: "medium",
    prompt: "",
    promptFile: "",
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--task-id" && argv[i + 1]) {
      opts.taskId = argv[++i].trim();
    } else if (arg === "--timeout-ms" && argv[i + 1]) {
      opts.timeoutMs = Math.max(10_000, Number(argv[++i]) || 420_000);
    } else if (arg === "--effort" && argv[i + 1]) {
      opts.effort = argv[++i].trim().toLowerCase();
    } else if (arg === "--prompt-file" && argv[i + 1]) {
      opts.promptFile = argv[++i];
    } else if (arg === "--prompt" && argv[i + 1]) {
      opts.prompt = argv[++i];
    }
  }
  return opts;
}

function resolveCodexBinary() {
  if (process.env.CODEX_BIN) {
    return process.env.CODEX_BIN;
  }
  if (process.platform === "win32") {
    const appDataNpm = process.env.APPDATA
      ? path.join(process.env.APPDATA, "npm", "codex.cmd")
      : "";
    if (appDataNpm && fs.existsSync(appDataNpm)) {
      return appDataNpm;
    }
    return "codex.cmd";
  }
  return "codex";
}

function buildEnvelope(taskId, taskBody) {
  return [
    "--- PEERPATCH COLLABORATION HEADER ---",
    "protocol_version: 1",
    "caller_speaker: 猫猫",
    "target_speaker: Codex",
    "source: agent_collaboration",
    "project: PeerPatch",
    `task_id: ${taskId}`,
    "mode: read-only-review",
    "--- END HEADER ---",
    "",
    taskBody.trim(),
  ].join("\n");
}

function summarizeJsonEvent(evt) {
  if (!evt || typeof evt !== "object") return null;
  if (evt.type === "item.completed" && evt.item) {
    const item = evt.item;
    if (item.type === "agent_message" && item.text) {
      return { kind: "message", text: item.text };
    }
    if (item.type === "command_execution") {
      return { kind: "command", text: `$ ${item.command || ""} -> exit ${item.exit_code ?? "?"}` };
    }
  }
  if (evt.type === "turn.completed" && evt.usage) {
    return {
      kind: "usage",
      text: `tokens(in=${evt.usage.input_tokens ?? "?"}, out=${evt.usage.output_tokens ?? "?"})`,
    };
  }
  return null;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!TASK_ID_RE.test(opts.taskId)) {
    console.error("Invalid --task-id: must be 1-128 ASCII chars [A-Za-z0-9._-] starting with alphanumeric.");
    process.exit(2);
  }
  if (!VALID_EFFORTS.has(opts.effort)) {
    console.error("Invalid --effort: must be one of low, medium, high.");
    process.exit(2);
  }

  const rawBody = opts.promptFile
    ? fs.readFileSync(path.resolve(REPO_ROOT, opts.promptFile), "utf8")
    : opts.prompt;

  if (!rawBody.trim()) {
    console.error("Usage: node tools/codex-review.mjs --task-id <id> [--effort medium] --prompt \"...\" | --prompt-file <path>");
    process.exit(2);
  }

  const envelope = buildEnvelope(opts.taskId, rawBody);
  fs.mkdirSync(REVIEWS_DIR, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const mdPath = path.join(REVIEWS_DIR, `${stamp}-${opts.taskId}.md`);
  const jsonlPath = path.join(REVIEWS_DIR, `${stamp}-${opts.taskId}.jsonl`);

  const codexBin = resolveCodexBinary();
  const codexArgs = [
    "exec",
    "--sandbox",
    "read-only",
    "--skip-git-repo-check",
    "--json",
    "-c",
    `model_reasoning_effort="${opts.effort}"`,
    "-C",
    REPO_ROOT,
    "-",
  ];
  const isWinBatch = process.platform === "win32" && /\.(cmd|bat)$/i.test(codexBin);
  const spawnCmd = isWinBatch ? (process.env.ComSpec || "cmd.exe") : codexBin;
  const spawnArgs = isWinBatch ? ["/d", "/c", codexBin, ...codexArgs] : codexArgs;

  const events = [];
  const messages = [];
  let stderrText = "";
  let runStatus = "completed";
  let runError = null;

  const handleJsonLine = (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    try {
      const parsed = JSON.parse(trimmed);
      const summary = summarizeJsonEvent(parsed);
      if (summary) {
        events.push(summary);
        if (summary.kind === "message") {
          messages.push(summary.text);
        } else {
          console.log(`[${summary.kind}] ${summary.text}`);
        }
      }
    } catch {
      events.push({ kind: "raw", text: trimmed });
    }
  };

  try {
    await new Promise((resolve, reject) => {
      const child = spawn(spawnCmd, spawnArgs, {
        cwd: REPO_ROOT,
        env: {
          ...process.env,
          PEERPATCH_CALLER_SPEAKER: "猫猫",
          PEERPATCH_TASK_SOURCE: "agent_collaboration",
          PEERPATCH_TASK_ID: opts.taskId,
        },
        stdio: ["pipe", "pipe", "pipe"],
      });

      const timer = setTimeout(() => {
        runStatus = "timeout";
        child.kill();
        reject(new Error(`codex exec timed out after ${opts.timeoutMs}ms`));
      }, opts.timeoutMs);

      let buffer = "";
      child.stdout.on("data", (chunk) => {
        buffer += chunk.toString("utf8");
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() || "";
        for (const line of lines) {
          handleJsonLine(line);
        }
      });

      child.stderr.on("data", (chunk) => {
        stderrText += chunk.toString("utf8");
      });

      child.on("error", (err) => {
        clearTimeout(timer);
        if (runStatus === "completed") runStatus = "failed";
        reject(err);
      });

      child.on("close", (code) => {
        clearTimeout(timer);
        if (buffer.trim()) {
          handleJsonLine(buffer);
        }
        if (code === 0) {
          resolve();
        } else {
          if (runStatus === "completed") runStatus = "failed";
          reject(new Error(`codex exec exited with code ${code}: ${stderrText.slice(0, 400)}`));
        }
      });

      child.stdin.write(envelope);
      child.stdin.end();
    });
  } catch (err) {
    runError = err instanceof Error ? err : new Error(String(err));
  } finally {
    const finishedAt = new Date().toISOString();
    const finalReply = messages.join("\n\n---\n\n");

    const jsonlLines = [
      JSON.stringify({
        role: "user",
        speaker: "猫猫",
        source: "agent_collaboration",
        project: "PeerPatch",
        task_id: opts.taskId,
        protocol_version: 1,
        recorded_at: finishedAt,
        text: envelope,
      }),
      ...events.filter((e) => e.kind !== "message").map((e) => JSON.stringify({
        type: "event",
        source: "agent_collaboration",
        project: "PeerPatch",
        task_id: opts.taskId,
        recorded_at: finishedAt,
        ...e,
      })),
      JSON.stringify({
        role: "assistant",
        speaker: "Codex",
        source: "agent_collaboration",
        project: "PeerPatch",
        task_id: opts.taskId,
        protocol_version: 1,
        status: runStatus,
        recorded_at: finishedAt,
        text: finalReply,
      }),
    ];
    fs.writeFileSync(jsonlPath, `${jsonlLines.join("\n")}\n`, "utf8");

    const md = [
      `# Codex Read-Only Review Log (${opts.taskId})`,
      "",
      `- **Recorded At**: ${finishedAt}`,
      `- **Status**: ${runStatus}`,
      `- **Reasoning Effort**: ${opts.effort}`,
      `- **Caller Speaker**: 猫猫`,
      `- **Source**: agent_collaboration`,
      `- **Codex Binary**: ${codexBin}`,
      "",
      "## Task Dispatched",
      "",
      "```text",
      envelope,
      "```",
      "",
      "## Execution Events",
      "",
      ...events.filter((e) => e.kind !== "message").map((e) => `- [${e.kind}] ${e.text}`),
      ...(runError ? ["", `> **Error**: ${runError.message}`] : []),
      "",
      "## Codex Final Review",
      "",
      finalReply || "(No agent_message captured)",
      "",
    ].join("\n");

    fs.writeFileSync(mdPath, md, "utf8");
    console.log(`Saved review log (MD): ${mdPath}`);
    console.log(`Saved review log (JSONL): ${jsonlPath}`);
  }

  if (runError) {
    throw runError;
  }

  if (messages.length) {
    console.log(messages[messages.length - 1]);
  }
}

main().catch((err) => {
  console.error("codex-review failed:", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
