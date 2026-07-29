import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";

import { app, defaults, parseInputs, runtimeProof, simulate, toOtlp } from "../src/server.mjs";

test("default scenario proves the hidden breach", () => {
  const model = simulate();
  assert.equal(model.inputs.serviceCount, 8);
  assert.equal(model.summary.trueMaxErrorPercent, 40);
  assert.equal(model.summary.collapsedErrorPercent, 5.875);
  assert.equal(model.summary.identityCollisions, 7);
  assert.equal(model.summary.trueAlertFires, true);
  assert.equal(model.summary.blindAlertFires, false);
  assert.equal(model.summary.alertHidden, true);

  const blind = model.strategies.find((strategy) => strategy.id === "blind-upsert");
  const preserved = model.strategies.find((strategy) => strategy.id === "preserve-then-upsert");
  const safe = model.strategies.find((strategy) => strategy.id === "safe-insert");
  assert.equal(blind.visibleServiceCount, 1);
  assert.equal(blind.recoverableServiceCount, 1);
  assert.equal(preserved.visibleServiceCount, 1);
  assert.equal(preserved.recoverableServiceCount, 8);
  assert.equal(preserved.alertFires, true);
  assert.equal(safe.visibleServiceCount, 8);
});

test("a smaller fan-in can leave the aggregate above threshold", () => {
  const model = simulate({
    serviceCount: 2,
    hotErrorPercent: 40,
    baselinePercent: 1,
    alertThreshold: 10,
  });
  assert.equal(model.summary.collapsedErrorPercent, 20.5);
  assert.equal(model.summary.blindAlertFires, true);
  assert.equal(model.summary.alertHidden, false);
});

test("inputs are clamped and request volume stays divisible by 100", () => {
  assert.deepEqual(
    parseInputs({
      serviceCount: 99,
      requestsPerService: 555,
      hotErrorPercent: -4,
      baselinePercent: 999,
      alertThreshold: "nope",
    }),
    {
      serviceCount: 12,
      requestsPerService: 600,
      hotErrorPercent: 1,
      baselinePercent: 0,
      alertThreshold: defaults.alertThreshold,
    },
  );
});

test("OTLP payload carries correlated metrics, logs, and traces", () => {
  const payload = toOtlp(simulate());
  const resourceMetrics = payload.metrics.resourceMetrics;
  const metrics = resourceMetrics[0].scopeMetrics[0].metrics;
  const logs = payload.logs.resourceLogs[0].scopeLogs[0].logRecords;
  const spans = payload.traces.resourceSpans[0].scopeSpans[0].spans;
  assert.equal(metrics.length, 5);
  assert.equal(metrics[0].gauge.dataPoints.length, 4);
  assert.equal(resourceMetrics.length, 33);
  assert.equal(logs.length, 4);
  assert.equal(spans.length, 4);
  assert.match(payload.finding, /8 logical services become one/);

  const value = (resource, key) =>
    resource.attributes.find((candidate) => candidate.key === key)?.value.stringValue;
  const blind = resourceMetrics
    .slice(1)
    .filter((group) => value(group.resource, "lab.strategy") === "blind-upsert");
  const preserved = resourceMetrics
    .slice(1)
    .filter((group) => value(group.resource, "lab.strategy") === "preserve-then-upsert");
  assert.equal(new Set(blind.map((group) => value(group.resource, "service.name"))).size, 1);
  assert.equal(
    new Set(preserved.map((group) => value(group.resource, "source.service.name"))).size,
    8,
  );
});

test("runtime proof hashes the model evaluated by CUE", () => {
  const proof = runtimeProof();
  assert.match(proof.engine, /^cue version v0\.17\.1$/);
  assert.match(proof.modelSha256, /^[a-f0-9]{64}$/);
  assert.equal(proof.modelPath, "model/scenario.cue");
});

test("HTTP endpoints expose the UI, model, health, and OTLP", async (t) => {
  const server = createServer(app).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  const [page, health, model, telemetry] = await Promise.all([
    fetch(`${base}/`),
    fetch(`${base}/healthz`).then((response) => response.json()),
    fetch(`${base}/api/simulate?serviceCount=4`).then((response) => response.json()),
    fetch(`${base}/api/telemetry?serviceCount=4`).then((response) => response.json()),
  ]);

  assert.equal(page.status, 200);
  assert.match(await page.text(), /One label\./);
  assert.equal(health.ok, true);
  assert.equal(model.inputs.serviceCount, 4);
  assert.equal(telemetry.schema, "otlp-json");
});
