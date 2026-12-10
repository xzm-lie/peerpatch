import { GEAR_CATALOG, SITE_INFO } from "../site-data.js";

class BridgeActions {
  static registerActions(actions) {
    actions.register({
      name: "get_gear_catalog",
      description: "Read the public camp gear rental catalog (items, daily prices, weights, weather ratings, stock counts) and pickup info.",
      effect: "read",
      availability: "bridge",
      callerOrigins: ["*"],
      inputSchema: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      execute: () => ({
        ok: true,
        site: SITE_INFO,
        catalog: GEAR_CATALOG,
      }),
    });
  }
}

export const registerActions = BridgeActions.registerActions;
