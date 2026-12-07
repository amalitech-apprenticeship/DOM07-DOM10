// OpenTelemetry tracing for the bookstore. Sends spans to Jaeger (or any OTLP
// receiver) over OTLP/HTTP.
//
// WHY THIS FILE MUST LOAD FIRST
// It is preloaded with `node --require ./src/tracing.js src/server.js` (see
// package.json and the Dockerfile). Instrumentation works by patching modules
// (http, express, pino) as they are require()d. A module loaded BEFORE the
// patches are registered stays unpatched: Express routes wouldn't be named,
// and pino lines wouldn't get trace_id/span_id. --require runs this file before
// server.js loads anything, so every later require() gets the patched version.
// server.js also requires this file, but only to get shutdownTracing(): Node
// caches modules, so that's the same instance, not a second SDK.
//
// ON / OFF
// Tracing is ON only when OTEL_EXPORTER_OTLP_ENDPOINT is set (e.g.
// http://jaeger:4318; the exporter adds /v1/traces). When it isn't set, this
// file does nothing: no SDK, no patches, no export attempts, no error spam.
// That keeps the tests and a plain `npm start` working without Jaeger.
// Tests can call startTracing({ spanProcessors }) with an in-memory exporter.
//
// WHAT IS TRACED (instrumentations are picked one by one, on purpose)
//   http     a SERVER span per incoming request; reads the W3C traceparent header
//   express  names spans by route pattern (POST /orders) and sets http.route.
//            Supports express >=4 <6, so Express 5 is covered. Middleware and
//            router layers are skipped: six spans for jsonParser, serveStatic, ...
//            on every request would be noise.
//   undici   Node 22's fetch is built on undici: a CLIENT span per fetch, and it
//            injects traceparent so the payment service continues the same trace.
//   pino     adds trace_id, span_id, trace_flags to every log line, so Grafana can
//            jump from a trace to its logs in Loki. Log SENDING is off: logs reach
//            Loki through stdout, not through OpenTelemetry.
// NOT traced: fs, dns, net. better-sqlite3 is a native module, so fs spans
// wouldn't show our queries, only module loading and static files; dns/net add
// 2-3 spans per fetch with nothing the fetch span doesn't already show. The
// database is traced by hand in store.js.
//
// NOT traced either (ignore hook below):
//   - the metrics port: Prometheus scrapes every ~15 s and each would be a trace;
//   - GET /health: deploy smoke tests and health checks would flood Jaeger.
//
// Only traces: metrics stay with prom-client (metricReaders: []) and logs stay
// on stdout (logRecordProcessors: []). Without these two empty lists the SDK
// would ALSO start OTLP metric and log exporters by default, pointed at Jaeger,
// which only accepts traces.
//
// Environment:
//   OTEL_EXPORTER_OTLP_ENDPOINT  where to send spans; unset = tracing off
//   OTEL_SERVICE_NAME            service.name on every span (default "bookstore")
//   METRICS_PORT                 requests to this local port are not traced (default 9464)
//   Other standard OTEL_* variables (e.g. OTEL_TRACES_SAMPLER) also work.

const DEFAULT_SERVICE_NAME = 'bookstore';
const SHUTDOWN_TIMEOUT_MS = 3000;

let sdk = null;

function pathOf(url = '') {
  return url.split('?')[0];
}

// Requests that should not create a trace at all.
function ignoreIncoming(req, metricsPort) {
  if (req.socket && req.socket.localPort === metricsPort) return true; // Prometheus scrapes
  const path = pathOf(req.url);
  if (path === '/metrics') return true; // a scrape that reached a port we don't know about
  return req.method === 'GET' && path === '/health';
}

// Runs just before a SERVER span ends. If the caller hung up before we answered,
// no status was ever sent and the span would show Node's default 200. Record
// 499 ("client closed request") instead, the same value the metrics and logs
// use (see requestLabels.js), so all three agree. It's 4xx, so the span isn't
// marked as this service's error. (Also called for outgoing requests, whose
// response object has no writableFinished, so the check skips them.)
function markClientClosed(span, request, response) {
  if (response && typeof response.writableFinished === 'boolean' && !response.writableFinished) {
    span.setAttribute('http.response.status_code', 499);
  }
}

// Starts the SDK. Returns it, or null when tracing is off.
// spanProcessors: optional, for tests (e.g. a SimpleSpanProcessor with an
// InMemorySpanExporter). Without it, spans are batched and sent over OTLP/HTTP.
function startTracing({ spanProcessors } = {}) {
  if (sdk) return sdk;
  if (!spanProcessors && !process.env.OTEL_EXPORTER_OTLP_ENDPOINT) return null;

  // Loaded here, not at the top, so "tracing off" costs nothing at all.
  const { NodeSDK } = require('@opentelemetry/sdk-node');
  const { OTLPTraceExporter } = require('@opentelemetry/exporter-trace-otlp-http');
  const { HttpInstrumentation } = require('@opentelemetry/instrumentation-http');
  const { ExpressInstrumentation, ExpressLayerType } = require('@opentelemetry/instrumentation-express');
  const { UndiciInstrumentation } = require('@opentelemetry/instrumentation-undici');
  const { PinoInstrumentation } = require('@opentelemetry/instrumentation-pino');

  const metricsPort = Number(process.env.METRICS_PORT) || 9464;

  sdk = new NodeSDK({
    serviceName: process.env.OTEL_SERVICE_NAME || DEFAULT_SERVICE_NAME,
    // OTLPTraceExporter reads OTEL_EXPORTER_OTLP_ENDPOINT itself and appends /v1/traces.
    ...(spanProcessors ? { spanProcessors } : { traceExporter: new OTLPTraceExporter() }),
    metricReaders: [],
    logRecordProcessors: [],
    instrumentations: [
      new HttpInstrumentation({
        ignoreIncomingRequestHook: (req) => ignoreIncoming(req, metricsPort),
        applyCustomAttributesOnSpan: markClientClosed,
      }),
      new ExpressInstrumentation({
        ignoreLayersType: [ExpressLayerType.MIDDLEWARE, ExpressLayerType.ROUTER],
      }),
      new UndiciInstrumentation(),
      new PinoInstrumentation({ disableLogSending: true }),
    ],
  });
  sdk.start();
  return sdk;
}

// Flushes spans that are still buffered, then stops the SDK. Called by
// server.js on SIGINT/SIGTERM, after the listeners have closed (so the last
// requests' spans have ended). Gives up after SHUTDOWN_TIMEOUT_MS so an
// unreachable collector can't stall `docker stop` (which kills after 10 s).
async function shutdownTracing() {
  if (!sdk) return;
  const current = sdk;
  sdk = null;
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`tracing shutdown took over ${SHUTDOWN_TIMEOUT_MS} ms`)), SHUTDOWN_TIMEOUT_MS);
  });
  try {
    await Promise.race([current.shutdown(), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

startTracing();

module.exports = { startTracing, shutdownTracing };
