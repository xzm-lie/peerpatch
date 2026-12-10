import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PEER_DIR = path.resolve(HERE, "..", "site-peer");
const FIXTURES_DIR = path.join(PEER_DIR, "fixtures");

const VALID_MODES = new Set(["healthy", "fault1", "fault2", "fault3"]);
const mode = (process.argv[2] || "").trim();

if (!VALID_MODES.has(mode)) {
  console.error("Usage: node tools/set-peer-fault.mjs <healthy|fault1|fault2|fault3>");
  process.exit(2);
}

function copyFixture(srcDir) {
  for (const name of ["agent-manifest.json", "camp_gear_helper.network.json"]) {
    const src = path.join(srcDir, name);
    if (fs.existsSync(src)) {
      fs.copyFileSync(src, path.join(PEER_DIR, name));
    }
  }
}

// Always reset both files to healthy baseline first so switching between faults is clean.
copyFixture(path.join(FIXTURES_DIR, "healthy"));

if (mode === "fault1") {
  copyFixture(path.join(FIXTURES_DIR, "fault1_manifest_name"));
  console.log("Peer state set to FAULT 1 (manifest_name_mismatch: networks[0].name = 'camp_gear_v1')");
} else if (mode === "fault2") {
  copyFixture(path.join(FIXTURES_DIR, "fault2_missing_hocon"));
  console.log("Peer state set to FAULT 2 (missing_network_file: networks[0].hocon = './missing_gear.network.json')");
} else if (mode === "fault3") {
  copyFixture(path.join(FIXTURES_DIR, "fault3_broken_ref"));
  console.log("Peer state set to FAULT 3 (broken_internal_ref: gear_specialist.tools includes 'inventory_checker_missing')");
} else {
  console.log("Peer state set to HEALTHY (camp_gear_helper valid and ready)");
}
