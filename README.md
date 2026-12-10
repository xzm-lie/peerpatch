# PeerPatch

**Browser-Native Cross-Site Diagnostic & Repair Workbench for the Open Agentic Web (Profile 0.3)**

PeerPatch focuses on a strict, verifiable closed loop for Open Agentic Web developers:

1. **Connect** — Probe an external peer Agentic Website URL directly from your browser (`cache: "no-store"`, `credentials: "omit"`, bounded timeouts/sizes, and per-hop redirect authorization).
2. **Diagnose** — Pinpoint root-cause failures across Profile 0.3 artifacts: CORS/unreachable endpoints, invalid schemas, `manifest_name_mismatch`, `missing_network_file`, `missing_front_man`, `broken_internal_ref` (using the locked runtime `AgentNetwork.classifyTool()` classifier), and `action_bridge_unreachable`.
3. **Patch** — Generate a `git apply`-compatible unified diff plus downloadable patched JSON, with clear ownership attribution (`Peer Site Owner` vs `Caller Site Developer`).
4. **Retest & Recover** — Verify artifact fixes live via **Retest Peer**, then confirm real cross-site task execution via the consent-gated partner bridge.

---

## Architecture (Dual-Origin Setup)

- **`site-caller/` (`PeerPatch Workbench`)**: 2-agent assistant network (`peerpatch_coordinator` + `patch_advisor`), browser diagnostic engine (`diagnostic-engine.js`), UI (`index.html`, `site.js`), and Profile 0.3 discovery files.
- **`site-peer/` (`Camp Gear Helper`)**: Independent static peer site (`gear_specialist` + `bridge/bridge-actions.js` exposing `get_gear_catalog`), plus reproducible fault fixtures (`fixtures/healthy`, `fault1_manifest_name`, `fault2_missing_hocon`, `fault3_broken_ref`).

---

## Evaluation Modes & BYOK Scope

| Mode | Live Network Requests? | API Key Required? | What It Demonstrates |
| --- | --- | --- | --- |
| **Live Diagnostics (`Diagnose Peer` / `Retest Peer`)** | Yes | **No** | Real browser fetch, URL policy checks, Profile 0.3 schema/reference validation, and `git apply`-ready patch generation. |
| **Sample Replay (`Load Sample Replay`)** | No (offline preview) | **No** | Clearly labeled non-live UI walkthrough (`[Sample Replay]`); live `Retest Peer` is disabled for sample entries. |
| **Live Agent Recovery (Chat Assistant)** | Yes | **Yes (BYOK / OpenRouter / Otari)** | `peerpatch_coordinator` + `patch_advisor` + visitor consent card + live cross-origin call to `Camp Gear Helper`. |

---

## Running Locally

1. Clone this repository and place the pinned reference runtime in `ref-agentic-web/` (or use the self-contained `site-caller/runtime/` and `site-peer/runtime/` already included).
2. Switch `site-caller` to the local loopback peer before starting local servers (`main` defaults to the deployed HTTPS peer at `https://peerpatch-peer.pages.dev/camp_gear_helper`; this step requires the pinned `ref-agentic-web/` checkout to rebuild caller discovery artifacts):
   ```powershell
   node tools/configure-origins.mjs --local
   ```
3. Serve both sites on **two separate loopback origins** (PowerShell / Node):
   ```powershell
   node ref-agentic-web/skills/agentify-website/scripts/serve_site.mjs site-peer --host 127.0.0.1 --port 8091 --open-as 127.0.0.1
   node ref-agentic-web/skills/agentify-website/scripts/serve_site.mjs site-caller --host localhost --port 8090 --open-as localhost
   ```
4. Optional: switch `site-peer` between reproducible fault scenarios:
   ```powershell
   node tools/set-peer-fault.mjs fault1   # manifest_name_mismatch
   node tools/set-peer-fault.mjs fault2   # missing_network_file
   node tools/set-peer-fault.mjs fault3   # broken_internal_ref
   node tools/set-peer-fault.mjs healthy  # reset to healthy baseline
   ```
5. Open `http://localhost:8090` in your browser. (Switch back with `node tools/configure-origins.mjs --peer-origin https://peerpatch-peer.pages.dev` before pushing caller updates.)

---

## Verification & Automated Tests

Run the zero-dependency Node test suite (28 regression tests covering all fault classes, recovery cycles, per-hop redirect authorization, opaque-redirect fail-closed & extensionless `.html` bridge checks, schema validation, canary redaction, and `git apply --check`):

```powershell
node --test tests/diagnostic-engine.test.mjs
```

Run the official Profile 0.3 build checks on both sites:

```powershell
node ref-agentic-web/skills/agentify-website/scripts/build_network.mjs site-caller/peerpatch.hocon --manifest site-caller/agent-manifest.json --runtime site-caller/runtime --check
node ref-agentic-web/skills/agentify-website/scripts/build_network.mjs site-peer/camp_gear_helper.hocon --manifest site-peer/agent-manifest.json --runtime site-peer/runtime --check
```

---

## Dual-Origin HTTPS Deployment (Cloudflare Pages)

Static CORS headers for public agent discovery files are preconfigured in `site-peer/_headers` and `site-caller/_headers` (without exposing `Access-Control-Allow-Credentials` or blocking `bridge/action-bridge.html` iframe embedding).

1. Create **two separate Cloudflare Pages projects** from this GitHub repository (no build command needed):
   - Peer project publish directory: `site-peer` -> yields `https://<peer-project>.pages.dev`
   - Caller project publish directory: `site-caller` -> yields `https://<caller-project>.pages.dev`
2. Point `site-caller` at the live HTTPS peer origin and rebuild official discovery files automatically:
   ```powershell
   node tools/configure-origins.mjs --peer-origin https://<peer-project>.pages.dev
   ```
   *(To switch back to local loopback development, run `node tools/configure-origins.mjs --local`.)*
3. Push the updated caller artifacts so Cloudflare Pages redeploys, then verify cross-origin compliance:
   ```powershell
   node ref-agentic-web/skills/agentify-website/scripts/check_partner.mjs https://<peer-project>.pages.dev/camp_gear_helper --origin https://<caller-project>.pages.dev
   ```

---

## Security & Local Dev Tools Note

- `tools/vertex-local-bridge.mjs` is a **local-only development helper** bound strictly to `127.0.0.1` with per-session random bearer auth and loopback origin allowlisting. Never deploy it to public hosting or embed provider keys in client code.
- Local review transcripts under `docs/reviews/` are excluded via `.gitignore`.
