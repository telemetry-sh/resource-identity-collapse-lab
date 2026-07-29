import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const publicDir = join(root, "public");
const modelPath = join(root, "model", "scenario.cue");
const localCue = join(root, ".tools", "cue");
const cueBin = process.env.CUE_BIN || (existsSync(localCue) ? localCue : "cue");

export const defaults = Object.freeze({
  serviceCount: 8,
  requestsPerService: 5000,
  hotErrorPercent: 40,
  baselinePercent: 1,
  alertThreshold: 10,
});

const limits = Object.freeze({
  serviceCount: [2, 12],
  requestsPerService: [100, 50000],
  hotErrorPercent: [1, 100],
  baselinePercent: [0, 50],
  alertThreshold: [1, 100],
});

function integer(value, fallback, [minimum, maximum], step = 1) {
  const parsed = Number.parseInt(value, 10);
  const candidate = Number.isFinite(parsed) ? parsed : fallback;
  const clamped = Math.max(minimum, Math.min(maximum, candidate));
  return Math.round(clamped / step) * step;
}

export function parseInputs(values = {}) {
  const hotErrorPercent = integer(
    values.hotErrorPercent,
    defaults.hotErrorPercent,
    limits.hotErrorPercent,
  );
  return {
    serviceCount: integer(values.serviceCount, defaults.serviceCount, limits.serviceCount),
    requestsPerService: integer(
      values.requestsPerService,
      defaults.requestsPerService,
      limits.requestsPerService,
      100,
    ),
    hotErrorPercent,
    baselinePercent: integer(
      values.baselinePercent,
      defaults.baselinePercent,
      [limits.baselinePercent[0], Math.min(limits.baselinePercent[1], hotErrorPercent - 1)],
    ),
    alertThreshold: integer(
      values.alertThreshold,
      defaults.alertThreshold,
      limits.alertThreshold,
    ),
  };
}

function cueArgs(inputs) {
  return [
    "export",
    modelPath,
    "-e",
    "output",
    "-t",
    `serviceCount=${inputs.serviceCount}`,
    "-t",
    `requestsPerService=${inputs.requestsPerService}`,
    "-t",
    `hotErrorPercent=${inputs.hotErrorPercent}`,
    "-t",
    `baselinePercent=${inputs.baselinePercent}`,
    "-t",
    `alertThreshold=${inputs.alertThreshold}`,
  ];
}

export function runtimeProof() {
  const source = readFileSync(modelPath);
  const version = spawnSync(cueBin, ["version"], { encoding: "utf8" });
  if (version.status !== 0) {
    throw new Error(version.stderr?.trim() || `Unable to run ${cueBin}`);
  }
  return {
    engine: version.stdout.split("\n")[0].trim(),
    modelSha256: createHash("sha256").update(source).digest("hex"),
    modelPath: "model/scenario.cue",
  };
}

export function simulate(values = {}) {
  const inputs = parseInputs(values);
  const result = spawnSync(cueBin, cueArgs(inputs), {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 4 * 1024 * 1024,
  });
  if (result.status !== 0) {
    throw new Error(result.stderr?.trim() || `CUE exited with status ${result.status}`);
  }
  return {
    ...JSON.parse(result.stdout),
    runtime: runtimeProof(),
  };
}

function attribute(key, value) {
  if (typeof value === "boolean") return { key, value: { boolValue: value } };
  if (Number.isInteger(value)) return { key, value: { intValue: String(value) } };
  if (typeof value === "number") return { key, value: { doubleValue: value } };
  return { key, value: { stringValue: String(value) } };
}

function dataPoint(value, strategy, now) {
  const encoded = Number.isInteger(value)
    ? { asInt: String(value) }
    : { asDouble: value };
  return {
    attributes: [attribute("lab.strategy", strategy)],
    timeUnixNano: now,
    ...encoded,
  };
}

export function toOtlp(model) {
  const now = `${BigInt(Date.now()) * 1_000_000n}`;
  const traceBase = BigInt(Date.now()).toString(16).padStart(32, "0").slice(-32);
  const scope = {
    name: "telemetry.sh/resource-identity-collapse-lab",
    version: "1.0.0",
  };
  const resource = {
    attributes: [
      attribute("service.name", "resource-identity-collapse-lab"),
      attribute("telemetry.sdk.language", "cue"),
      attribute("lab.hot_service", model.summary.hotService),
    ],
  };
  const metricDefinitions = [
    ["lab.resource.distinct_service_count", "Distinct service identities visible after processing", "visibleServiceCount"],
    ["lab.resource.recoverable_service_count", "Service identities recoverable by a diagnostic query", "recoverableServiceCount"],
    ["lab.resource.identity_collisions", "Source identities merged by the transform", "identityCollisions"],
    ["lab.slo.max_error_percent", "Maximum service error percentage visible to the SLO query", "observedMaxErrorPercent"],
    ["lab.slo.alert_fires", "One when the visible maximum crosses the alert threshold", "alertFires"],
  ];

  const metrics = metricDefinitions.map(([name, description, field]) => ({
    name,
    description,
    unit: name.endsWith("_percent") ? "%" : "{item}",
    gauge: {
      dataPoints: model.strategies.map((strategy) =>
        dataPoint(
          typeof strategy[field] === "boolean" ? Number(strategy[field]) : strategy[field],
          strategy.id,
          now,
        ),
      ),
    },
  }));

  const serviceResourceMetrics = model.strategies.flatMap((strategy) =>
    model.services.map((service) => {
      const preservesSource = strategy.id === "preserve-then-upsert";
      const collapsesName = strategy.id === "blind-upsert" || preservesSource;
      const resourceAttributes = [
        attribute("service.namespace", "shop"),
        attribute("service.name", collapsesName ? "commerce" : service.name),
        attribute("lab.strategy", strategy.id),
      ];
      if (preservesSource) {
        resourceAttributes.push(attribute("source.service.name", service.name));
      }
      return {
        resource: { attributes: resourceAttributes },
        scopeMetrics: [{
          scope,
          metrics: [
            {
              name: "lab.service.request_count",
              description: "Requests emitted by this source service",
              unit: "{request}",
              gauge: { dataPoints: [dataPoint(service.requestCount, strategy.id, now)] },
            },
            {
              name: "lab.service.error_count",
              description: "Errors emitted by this source service",
              unit: "{error}",
              gauge: { dataPoints: [dataPoint(service.errorCount, strategy.id, now)] },
            },
            {
              name: "lab.service.error_percent",
              description: "Source service error percentage",
              unit: "%",
              gauge: { dataPoints: [dataPoint(service.errorPercent, strategy.id, now)] },
            },
          ],
        }],
      };
    }),
  );

  const logRecords = model.strategies.map((strategy) => ({
    timeUnixNano: now,
    severityNumber: strategy.alertFires ? 13 : strategy.id === "blind-upsert" ? 17 : 9,
    severityText: strategy.alertFires ? "WARN" : strategy.id === "blind-upsert" ? "ERROR" : "INFO",
    body: { stringValue: strategy.verdict },
    attributes: [
      attribute("lab.strategy", strategy.id),
      attribute("lab.transform", strategy.action),
      attribute("lab.identity_collisions", strategy.identityCollisions),
      attribute("lab.alert_fires", strategy.alertFires),
      attribute("lab.can_find_hot_service", strategy.canFindHotService),
    ],
  }));

  const spans = model.strategies.map((strategy, index) => ({
    traceId: traceBase,
    spanId: (index + 1).toString(16).padStart(16, "0"),
    name: `resource-transform ${strategy.id}`,
    kind: 1,
    startTimeUnixNano: now,
    endTimeUnixNano: `${BigInt(now) + BigInt((index + 1) * 1_000_000)}`,
    attributes: [
      attribute("lab.strategy", strategy.id),
      attribute("lab.resource.key", strategy.resourceKey),
      attribute("lab.visible_service_count", strategy.visibleServiceCount),
      attribute("lab.recoverable_service_count", strategy.recoverableServiceCount),
      attribute("lab.observed_max_error_percent", strategy.observedMaxErrorPercent),
      attribute("lab.alert_fires", strategy.alertFires),
    ],
    status: {
      code: strategy.id === "blind-upsert" && model.summary.alertHidden ? 2 : 1,
      message: strategy.id === "blind-upsert" && model.summary.alertHidden
        ? "resource identity collapsed and SLO breach was hidden"
        : "",
    },
  }));

  return {
    schema: "otlp-json",
    generatedAt: new Date().toISOString(),
    finding: model.finding,
    runtime: model.runtime,
    metrics: {
      resourceMetrics: [
        { resource, scopeMetrics: [{ scope, metrics }] },
        ...serviceResourceMetrics,
      ],
    },
    logs: {
      resourceLogs: [{ resource, scopeLogs: [{ scope, logRecords }] }],
    },
    traces: {
      resourceSpans: [{ resource, scopeSpans: [{ scope, spans }] }],
    },
  };
}

function queryObject(searchParams) {
  return Object.fromEntries(searchParams.entries());
}

function json(response, body, status = 200) {
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  response.end(JSON.stringify(body, null, 2));
}

function serveStatic(pathname, response) {
  const relative = pathname === "/" ? "index.html" : pathname.slice(1);
  const candidate = normalize(join(publicDir, relative));
  if (!candidate.startsWith(publicDir)) {
    response.writeHead(403);
    response.end("Forbidden");
    return;
  }
  try {
    const content = readFileSync(candidate);
    const mime = {
      ".html": "text/html; charset=utf-8",
      ".css": "text/css; charset=utf-8",
      ".js": "text/javascript; charset=utf-8",
      ".svg": "image/svg+xml",
    }[extname(candidate)] || "application/octet-stream";
    response.writeHead(200, { "content-type": mime });
    response.end(content);
  } catch {
    response.writeHead(404);
    response.end("Not found");
  }
}

export function app(request, response) {
  const url = new URL(request.url, "http://localhost");
  try {
    if (url.pathname === "/healthz") {
      return json(response, { ok: true, lab: "resource-identity-collapse-lab", runtime: runtimeProof() });
    }
    if (url.pathname === "/api/simulate") {
      return json(response, simulate(queryObject(url.searchParams)));
    }
    if (url.pathname === "/api/telemetry") {
      return json(response, toOtlp(simulate(queryObject(url.searchParams))));
    }
    return serveStatic(url.pathname, response);
  } catch (error) {
    return json(response, { error: error.message }, 500);
  }
}

function cliInputs(args) {
  const result = {};
  for (let i = 0; i < args.length; i += 1) {
    if (!args[i].startsWith("--")) continue;
    const key = args[i]
      .slice(2)
      .replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
    result[key] = args[i + 1];
    i += 1;
  }
  return result;
}

const command = process.argv[2];
if (command === "serve") {
  const port = Number.parseInt(process.env.PORT || "8080", 10);
  createServer(app).listen(port, "0.0.0.0", () => {
    process.stdout.write(`resource-identity-collapse-lab listening on http://0.0.0.0:${port}\n`);
  });
} else if (command === "simulate") {
  process.stdout.write(`${JSON.stringify(simulate(cliInputs(process.argv.slice(3))), null, 2)}\n`);
} else if (command === "telemetry") {
  process.stdout.write(`${JSON.stringify(toOtlp(simulate(cliInputs(process.argv.slice(3)))), null, 2)}\n`);
} else if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.stderr.write("Usage: node src/server.mjs <serve|simulate|telemetry> [--service-count 8 ...]\n");
  process.exitCode = 1;
}
