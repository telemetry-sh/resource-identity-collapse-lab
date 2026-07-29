const fields = [
  "serviceCount",
  "requestsPerService",
  "hotErrorPercent",
  "baselinePercent",
  "alertThreshold",
];

const form = Object.fromEntries(fields.map((field) => [field, document.getElementById(field)]));
const outputs = Object.fromEntries(
  fields.map((field) => [field, document.getElementById(`${field}Value`)]),
);

const strategyGrid = document.getElementById("strategy-grid");
const serviceList = document.getElementById("service-list");
const heroFinding = document.getElementById("hero-finding");
const configCode = document.getElementById("config-code");
const runtimeProof = document.getElementById("runtime-proof");
const otlpLink = document.getElementById("otlp-link");
const tabs = [...document.querySelectorAll(".tab")];

let model;
let activeConfig = "blind";
let requestVersion = 0;

function percent(value) {
  return `${Number(value).toFixed(Number.isInteger(value) ? 0 : 2)}%`;
}

function updateLabels() {
  const maximumBaseline = Math.max(0, Number(form.hotErrorPercent.value) - 1);
  form.baselinePercent.max = String(maximumBaseline);
  if (Number(form.baselinePercent.value) > maximumBaseline) {
    form.baselinePercent.value = String(maximumBaseline);
  }
  outputs.serviceCount.textContent = form.serviceCount.value;
  outputs.requestsPerService.textContent = Number(form.requestsPerService.value).toLocaleString();
  outputs.hotErrorPercent.textContent = `${form.hotErrorPercent.value}%`;
  outputs.baselinePercent.textContent = `${form.baselinePercent.value}%`;
  outputs.alertThreshold.textContent = `${form.alertThreshold.value}%`;
}

function query() {
  return new URLSearchParams(
    Object.fromEntries(fields.map((field) => [field, form[field].value])),
  );
}

function strategyCard(strategy, index, alertHidden) {
  const isDanger = strategy.id === "blind-upsert" && alertHidden;
  const className = isDanger ? "danger" : strategy.alertFires ? "safe" : "";
  const alertCopy = strategy.alertFires ? "alert fires" : isDanger ? "breach hidden" : "below threshold";
  return `
    <article class="strategy-card ${className}">
      <span class="strategy-number">0${index + 1}</span>
      <h3>${strategy.label}</h3>
      <div class="strategy-action">${strategy.action}</div>
      <div class="big-metric">
        <strong>${percent(strategy.observedMaxErrorPercent)}</strong>
        <span>visible max error</span>
      </div>
      <div class="card-stats">
        <div class="card-stat">
          <strong>${strategy.visibleServiceCount}</strong>
          <span>visible IDs</span>
        </div>
        <div class="card-stat">
          <strong>${strategy.recoverableServiceCount}</strong>
          <span>recoverable</span>
        </div>
      </div>
      <p class="card-verdict">${strategy.verdict}</p>
      <div class="alert-badge"><span>●</span> ${alertCopy}</div>
    </article>
  `;
}

function render() {
  const summary = model.summary;
  heroFinding.innerHTML = `
    <span class="finding-kicker">${summary.alertHidden ? "breach hidden" : "breach remains visible"}</span>
    <strong>${percent(summary.trueMaxErrorPercent)} becomes ${percent(summary.collapsedErrorPercent)}.</strong>
    <p>${summary.identityCollisions} identity collisions turn ${model.inputs.serviceCount} services into one SLO population.</p>
  `;

  strategyGrid.innerHTML = model.strategies
    .map((strategy, index) => strategyCard(strategy, index, summary.alertHidden))
    .join("");

  const scaleMax = Math.max(100, model.inputs.hotErrorPercent);
  serviceList.innerHTML = model.services
    .map(
      (service) => `
      <div class="service-row ${service.isHot ? "hot" : ""}">
        <div class="service-name">${service.name}</div>
        <div class="bar-track" style="--threshold: ${(model.inputs.alertThreshold / scaleMax) * 100}%">
          <div class="bar" style="width: ${(service.errorPercent / scaleMax) * 100}%"></div>
        </div>
        <div class="service-rate">${percent(service.errorPercent)}</div>
        <div class="after-name">→ commerce</div>
      </div>
    `,
    )
    .join("");

  configCode.textContent = model.collectorConfigs[activeConfig];
  runtimeProof.textContent = `${model.runtime.engine} · ${model.runtime.modelSha256.slice(0, 12)}`;
  otlpLink.href = `/api/telemetry?${query()}`;
}

async function refresh() {
  const version = ++requestVersion;
  updateLabels();
  try {
    const response = await fetch(`/api/simulate?${query()}`);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const next = await response.json();
    if (version !== requestVersion) return;
    model = next;
    render();
  } catch (error) {
    if (version !== requestVersion) return;
    heroFinding.innerHTML = `
      <span class="finding-kicker">model unavailable</span>
      <strong>Could not evaluate CUE.</strong>
      <p>${error.message}</p>
    `;
  }
}

for (const input of Object.values(form)) {
  input.addEventListener("input", refresh);
}

for (const tab of tabs) {
  tab.addEventListener("click", () => {
    activeConfig = tab.dataset.config;
    for (const candidate of tabs) {
      const selected = candidate === tab;
      candidate.classList.toggle("active", selected);
      candidate.setAttribute("aria-selected", String(selected));
    }
    if (model) configCode.textContent = model.collectorConfigs[activeConfig];
  });
}

document.getElementById("copy-config").addEventListener("click", async (event) => {
  await navigator.clipboard.writeText(configCode.textContent);
  event.currentTarget.textContent = "copied";
  setTimeout(() => {
    event.currentTarget.textContent = "copy";
  }, 1200);
});

refresh();
