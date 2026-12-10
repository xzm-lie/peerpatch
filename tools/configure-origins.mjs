import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const CALLER_DIR = path.join(ROOT, "site-caller");
const BUILD_SCRIPT = path.join(ROOT, "ref-agentic-web", "skills", "agentify-website", "scripts", "build_network.mjs");
const LOCAL_PEER_ORIGIN = "http://127.0.0.1:8091";
const PEER_NET_URL_RE = /https?:\/\/[^\s"'<>`]+\/camp_gear_helper/g;

function parseArgs(argv) {
  let peerOrigin = "";
  let useLocal = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--local") {
      useLocal = true;
    } else if (arg === "--peer-origin" && argv[i + 1]) {
      peerOrigin = argv[++i].trim();
    }
  }

  if (useLocal && peerOrigin) {
    throw new Error("Pass either --local OR --peer-origin <https://...>, not both.");
  }
  if (!useLocal && !peerOrigin) {
    throw new Error("Usage: node tools/configure-origins.mjs (--local | --peer-origin https://<peer-host>)");
  }

  if (useLocal) {
    return LOCAL_PEER_ORIGIN;
  }

  let parsed;
  try {
    parsed = new URL(peerOrigin);
  } catch {
    throw new Error(`Invalid --peer-origin "${peerOrigin}". Expected https://<host>`);
  }
  if (parsed.protocol !== "https:") {
    throw new Error(`--peer-origin must use https:// (got "${parsed.protocol}"). Use --local for loopback dev.`);
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error("--peer-origin must not contain credentials, query strings, or fragments.");
  }
  if (parsed.pathname !== "/" || peerOrigin.endsWith("/")) {
    throw new Error("--peer-origin must be a bare origin without trailing slash or path (e.g. https://camp-gear.pages.dev).");
  }
  return parsed.origin;
}

function replacePeerUrlInFile(filePath, nextPeerNetUrl) {
  const before = fs.readFileSync(filePath, "utf8");
  const after = before.replace(PEER_NET_URL_RE, nextPeerNetUrl);
  if (after === before && !before.includes(nextPeerNetUrl)) {
    throw new Error(`No peer network URL matched in ${path.relative(ROOT, filePath)}`);
  }
  if (after !== before) {
    fs.writeFileSync(filePath, after, "utf8");
  }
}

function main() {
  const targetOrigin = parseArgs(process.argv.slice(2));
  const nextPeerNetUrl = `${targetOrigin}/camp_gear_helper`;

  // 1-4: Text-replace camp_gear_helper URL across caller source files
  replacePeerUrlInFile(path.join(CALLER_DIR, "peerpatch.hocon"), nextPeerNetUrl);
  replacePeerUrlInFile(path.join(CALLER_DIR, "index.html"), nextPeerNetUrl);
  replacePeerUrlInFile(path.join(CALLER_DIR, "diagnostic-engine.js"), nextPeerNetUrl);
  replacePeerUrlInFile(path.join(CALLER_DIR, "site-actions.js"), nextPeerNetUrl);

  // 5: Update agent-manifest.json structurally
  const manifestPath = path.join(CALLER_DIR, "agent-manifest.json");
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  if (Array.isArray(manifest.networks) && manifest.networks[0] && Array.isArray(manifest.networks[0].sample_queries)) {
    manifest.networks[0].sample_queries = manifest.networks[0].sample_queries.map((q) =>
      String(q).replace(PEER_NET_URL_RE, nextPeerNetUrl),
    );
  }
  manifest.allowed_peers = [targetOrigin];
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");

  // Rebuild and check official site-caller artifacts
  const buildArgs = [
    BUILD_SCRIPT,
    path.join(CALLER_DIR, "peerpatch.hocon"),
    "--manifest",
    manifestPath,
    "--runtime",
    path.join(CALLER_DIR, "runtime"),
  ];
  execFileSync(process.execPath, buildArgs, { cwd: ROOT, stdio: "inherit" });
  execFileSync(process.execPath, [...buildArgs, "--check"], { cwd: ROOT, stdio: "inherit" });

  console.log(`Configured PeerPatch caller -> ${nextPeerNetUrl} (allowed_peers: [${targetOrigin}])`);
}

try {
  main();
} catch (err) {
  console.error("configure-origins failed:", err instanceof Error ? err.message : String(err));
  process.exit(1);
}
