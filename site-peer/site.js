import { GEAR_CATALOG, SITE_INFO } from "./site-data.js";

const SVG_NS = "http://www.w3.org/2000/svg";

const CATEGORY_ICONS = {
  shelter: "i-tent",
  cooking: "i-flame",
  lighting: "i-lantern",
  sleep: "i-pad",
};

function createSpriteIcon(symbolId, className = "icon") {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("class", className);
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  const use = document.createElementNS(SVG_NS, "use");
  use.setAttribute("href", `#${symbolId}`);
  svg.appendChild(use);
  return svg;
}

function updateOriginDisplay() {
  const originEl = document.querySelector("#peer-origin-url");
  if (!originEl) return;
  if (window.location?.protocol?.startsWith("http")) {
    originEl.textContent = `${window.location.origin}/camp_gear_helper`;
  }
}

function renderHeroChips() {
  const container = document.querySelector("#hero-chips");
  if (!container) return;

  container.replaceChildren();

  const chips = [
    { icon: "i-clock", text: SITE_INFO.pickup_window },
    { icon: "i-pin", text: SITE_INFO.location },
  ];

  for (const chip of chips) {
    const el = document.createElement("span");
    el.className = "hero-chip";
    el.append(createSpriteIcon(chip.icon, "icon"));
    const label = document.createElement("span");
    label.textContent = chip.text;
    el.append(label);
    container.appendChild(el);
  }
}

function renderCatalog() {
  const grid = document.querySelector("#catalog-grid");
  const countEl = document.querySelector("#catalog-count");
  if (!grid) return;

  grid.replaceChildren();

  const maxUnits = GEAR_CATALOG.reduce(
    (max, item) => Math.max(max, Number(item.available_units) || 0),
    15,
  );
  const meterScale = Math.max(16, maxUnits);

  if (countEl) {
    const totalUnits = GEAR_CATALOG.reduce(
      (sum, item) => sum + (Number(item.available_units) || 0),
      0,
    );
    countEl.textContent = `${GEAR_CATALOG.length} gear lines · ${totalUnits} units ready`;
  }

  for (const item of GEAR_CATALOG) {
    const categoryKey = String(item.category || "gear").toLowerCase();
    const iconId = CATEGORY_ICONS[categoryKey] || "i-pack";
    const units = Math.max(0, Number(item.available_units) || 0);
    const isLow = units <= 5;
    const fillPct = Math.max(8, Math.min(100, Math.round((units / meterScale) * 100)));

    const card = document.createElement("article");
    card.className = "item";
    card.dataset.category = categoryKey;

    const topRow = document.createElement("div");
    topRow.className = "item-top";

    const ident = document.createElement("div");
    ident.className = "item-ident";

    const iconTile = document.createElement("span");
    iconTile.className = "icon-tile";
    iconTile.dataset.category = categoryKey;
    iconTile.appendChild(createSpriteIcon(iconId, "icon"));

    const categoryBadge = document.createElement("span");
    categoryBadge.className = "category-badge";
    categoryBadge.dataset.category = categoryKey;
    categoryBadge.textContent = item.category;

    ident.append(iconTile, categoryBadge);

    const price = document.createElement("p");
    price.className = "price";
    const priceAmount = document.createElement("span");
    priceAmount.className = "price-amount";
    priceAmount.textContent = `$${item.daily_rent_usd}`;
    const priceUnit = document.createElement("span");
    priceUnit.className = "price-unit";
    priceUnit.textContent = "/day";
    price.append(priceAmount, priceUnit);

    topRow.append(ident, price);

    const title = document.createElement("h3");
    title.textContent = item.name;

    const specRow = document.createElement("div");
    specRow.className = "spec-row";

    const weightEl = document.createElement("span");
    weightEl.className = "spec-weight";
    weightEl.textContent = `${item.weight_kg} kg`;

    const dot = document.createElement("span");
    dot.className = "spec-sep";
    dot.setAttribute("aria-hidden", "true");
    dot.textContent = "·";

    const weatherEl = document.createElement("span");
    weatherEl.className = "spec-weather";
    weatherEl.textContent = item.weather_rating;

    specRow.append(weightEl, dot, weatherEl);

    const meterWrap = document.createElement("div");
    meterWrap.className = "stock-meter";

    const meterHead = document.createElement("div");
    meterHead.className = "stock-meter-head";

    const stockLabel = document.createElement("span");
    stockLabel.className = isLow ? "stock-chip is-low" : "stock-chip";
    stockLabel.textContent = `${units} available`;

    const meterNote = document.createElement("span");
    meterNote.className = "stock-note";
    meterNote.textContent = isLow ? "Low stock" : "In stock";

    meterHead.append(stockLabel, meterNote);

    const track = document.createElement("div");
    track.className = "stock-track";
    track.setAttribute("role", "img");
    track.setAttribute("aria-label", `${units} of ${meterScale} units available`);

    const fill = document.createElement("span");
    fill.className = isLow ? "stock-fill is-low" : "stock-fill";
    fill.style.width = `${fillPct}%`;
    track.appendChild(fill);

    meterWrap.append(meterHead, track);

    card.append(topRow, title, specRow, meterWrap);
    grid.appendChild(card);
  }
}

function renderPickupInfo() {
  const container = document.querySelector("#pickup-details");
  const openStatusEl = document.querySelector("#open-status");

  if (openStatusEl) {
    openStatusEl.dataset.open = "schedule";
    openStatusEl.textContent = SITE_INFO.pickup_window;
  }

  if (!container) return;
  container.replaceChildren();

  const entries = [
    { icon: "i-clock", label: "Pickup Window", value: SITE_INFO.pickup_window },
    { icon: "i-pin", label: "Outpost Address", value: SITE_INFO.location },
    { icon: "i-compass", label: "Rental Policy", value: SITE_INFO.note },
  ];

  for (const entry of entries) {
    const row = document.createElement("div");
    row.className = "pickup-item";

    const icon = document.createElement("span");
    icon.className = "pickup-icon";
    icon.setAttribute("aria-hidden", "true");
    icon.appendChild(createSpriteIcon(entry.icon, "icon"));

    const body = document.createElement("div");
    body.className = "pickup-body";

    const label = document.createElement("p");
    label.className = "pickup-label";
    label.textContent = entry.label;

    const value = document.createElement("p");
    value.className = "pickup-value";
    value.textContent = entry.value;

    body.append(label, value);
    row.append(icon, body);
    container.appendChild(row);
  }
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
    const needsKey = !booted.engine.mockLLM && (!booted.engine.byokKey || booted.engine.byokKey === "demo");
    if (status) {
      status.dataset.state = needsKey ? "needs-key" : "connected";
      status.textContent = needsKey
        ? "Add an AI key below to chat with the gear helper."
        : "Camp Gear Helper assistant connected.";
    }
  } catch (error) {
    if (status) {
      status.dataset.state = "error";
      status.textContent = "Assistant failed to boot.";
    }
    console.error("Camp Gear Helper startup failed", error);
  }
}

updateOriginDisplay();
renderHeroChips();
renderCatalog();
renderPickupInfo();
startAssistant();
