import { GEAR_CATALOG } from "./site-data.js";

function renderCatalog() {
  const grid = document.querySelector("#catalog-grid");
  if (!grid) return;
  grid.innerHTML = "";
  for (const item of GEAR_CATALOG) {
    const card = document.createElement("article");
    card.className = "item";
    card.innerHTML = `
      <h3>${item.name}</h3>
      <p class="price">$${item.daily_rent_usd}/day · ${item.available_units} available</p>
      <p>${item.category} · ${item.weight_kg} kg</p>
      <p>${item.weather_rating}</p>
    `;
    grid.appendChild(card);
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
      status.textContent = needsKey
        ? "Configure your AI provider key in settings below to chat directly with this peer."
        : "Camp Gear Helper assistant connected.";
    }
  } catch (error) {
    if (status) status.textContent = "Assistant failed to boot.";
    console.error("Camp Gear Helper startup failed", error);
  }
}

renderCatalog();
startAssistant();
