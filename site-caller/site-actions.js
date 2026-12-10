import { peerPatchEngine, sanitizeReport } from "./diagnostic-engine.js";

class SiteActions {
  static registerActions(actions) {
    actions.register({
      name: "probe_peer",
      description: "Deterministically probe an external peer Agentic Website URL in the browser (manifest resolution, network JSON fetch, internal reference validation) and return verified evidence plus a concrete JSON patch if broken.",
      effect: "read",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          peer_url: {
            type: "string",
            description: "Full http(s) peer network URL to probe, e.g. https://peerpatch-peer.pages.dev/camp_gear_helper.",
          },
        },
      },
      execute: async (args) => {
        const report = await peerPatchEngine.diagnose(args?.peer_url, { initiator: "model" });
        return sanitizeReport({
          ok: report.status !== "cancelled",
          ...report,
        });
      },
    });

    actions.register({
      name: "get_diagnostic_report",
      description: "Read the latest deterministic peer diagnostic report, timeline events, and target peer URL without modifying anything.",
      effect: "read",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {},
      },
      execute: () => sanitizeReport({
        ok: true,
        ...peerPatchEngine.getState(),
      }),
    });
  }
}

export const registerActions = SiteActions.registerActions;
