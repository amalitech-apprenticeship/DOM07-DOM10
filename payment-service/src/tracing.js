// OpenTelemetry tracing for the payment service. Sends spans to Jaeger (or any
// OTLP receiver) over OTLP/HTTP. A copy of app/src/tracing.js minus the fetch
// (undici) instrumentation, because this service makes no outgoing calls.
// It's a copy, not a shared package, so the service stays self-contained
// (same reason as metrics.js).
//
// WHY THIS FILE MUST LOAD FIRST
// It is preloaded with `node --require ./src/tracing.js src/server.js` (see
// package.json and the Dockerfile). Instrumentation works by patching modules
// (http, express, pino) as they are require()d. A module loaded BEFORE the
// patches are registered stays unpatched: routes wouldn't be named and pino
// lines wouldn't get trace_id/span_id. server.js also requires this file, but
// only for shutdownTracing(): Node caches modules, so it's the same instance.
//
// ON / OFF
// Tracing is ON only when OTEL_EXPORTER_OTLP_ENDPOINT is set (e.g.
// http://jaeger:4318; the exporter adds /v1/traces). Otherwise this file does
// nothing: no SDK, no patches, no export attempts. Tests and a plain `npm start`
// work without Jaeger. Tests can call startTracing({ spanProcessors }).
//
// HOW THE TRACE CONTINUES FROM THE BOOKSTORE
// The bookstore's fetch sends a W3C "traceparent" header. The http
// instrumentation reads it, so this service's POST /payments span becomes a
// child of the bookstore's call: one trace across both services.
//
// WHAT IS TRACED
//   http     a SERVER span per incoming request, continuing the caller's trace
//   express  names spans by route (POST /payments), sets http.route; supports
//            express >=4 <6. Middleware/router layer spans are skipped (noise).
//   pino     adds trace_id, span_id, trace_flags to every log line (correlation
//            only; logs still go to stdout, log SENDING is off).
// NOT traced: fs, dns, net (only noise here); the metrics port (Prometheus
// scrapes every ~15 s); GET /health (health checks would flood Jaeger).
// metricReaders: [] and logRecordProcessors: [] stop the SDK from also starting
// OTLP metric and log exporters by default (Jaeger only accepts traces).
//
// Environment:
//   OTEL_EXPORTER_OTLP_ENDPOINT  where to send spans; unset = tracing off
//   OTEL_SERVICE_NAME            service.name (default "payment-service")
//   METRICS_PORT                 requests to this local port are not traced (default 9464)

const DEFAULT_SERVICE_NAME = 'payment-service';
const SHUTDOWN_TIMEOUT_MS = 3000;

let sdk = null;

function pathOf(url = '') {
  return url.split('?')[0];
}

function ignoreIncoming(req, metricsPort) {
  if (req.socket && req.socket.localPort === metricsPort) return true; // Prometheus scrapes
  const path = pathOf(req.url);
  if (path === '/metrics') return true;
  return req.method === 'GET' && path === '/health';
}

// Runs just before a SERVER span ends. If the caller hung up before we answered
// (e.g. the bookstore timed out), no status was ever sent and the span would
// show Node's default 200. Record 499 ("client closed request") instead, the
// same value the metrics and logs use (see statusLabel in metrics.js), so all
// three agree. 4xx, so the span is not marked as this service's error.
function markClientClosed(span, request, response) {
  if (response && typeof response.writableFinished === 'boolean' && !response.writableFinished) {
    span.setAttribute('http.response.status_code', 499);
  }
}

// Starts the SDK. Returns it, or null when tracing is off.
function startTracing({ spanProcessors } = {}) {
  if (sdk) return sdk;
  if (!spanProcessors && !process.env.OTEL_EXPORTER_OTLP_ENDPOINT) return null;

  // Loaded here, not at the top, so "tracing off" costs nothing at all.
  const { NodeSDK } = require('@opentelemetry/sdk-node');
  const { OTLPTraceExporter } = require('@opentelemetry/exporter-trace-otlp-http');
  const { HttpInstrumentation } = require('@opentelemetry/instrumentation-http');
  const { ExpressInstrumentation, ExpressLayerType } = require('@opentelemetry/instrumentation-express');
  const { PinoInstrumentation } = require('@opentelemetry/instrumentation-pino');

  const metricsPort = Number(process.env.METRICS_PORT) || 9464;

  sdk = new NodeSDK({
    serviceName: process.env.OTEL_SERVICE_NAME || DEFAULT_SERVICE_NAME,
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
      new PinoInstrumentation({ disableLogSending: true }),
    ],
  });
  sdk.start();
  return sdk;
}

// Flushes buffered spans and stops the SDK (server.js calls it on SIGINT/SIGTERM).
// Gives up after SHUTDOWN_TIMEOUT_MS so an unreachable collector can't stall `docker stop`.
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
