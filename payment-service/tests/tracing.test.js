// Tracing, checked with an in-memory span exporter (no Jaeger needed).
// Tracing starts BEFORE express and pino are required, the same reason
// src/tracing.js is preloaded with --require in production. node:test runs
// each file in its own process, so the other test files keep tracing off.
process.env.LOG_LEVEL = 'silent';
delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT; // never export from a test

const { InMemorySpanExporter, SimpleSpanProcessor } = require('@opentelemetry/sdk-trace');
const { SpanKind, SpanStatusCode } = require('@opentelemetry/api');
const { startTracing, shutdownTracing } = require('../src/tracing');

const exporter = new InMemorySpanExporter();
startTracing({ spanProcessors: [new SimpleSpanProcessor({ exporter })] });

const { test, beforeEach, afterEach, after } = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../src/app');

const NO_FAULTS = { delayMs: 0, delayJitterMs: 0, failureRate: 0 };
// What the bookstore's instrumented fetch sends: version-traceid-parentid-flags.
const TRACE_ID = '4bf92f3577b34da6a3ce929d0e0e4736';
const PARENT_ID = '00f067aa0ba902b7';
const TRACEPARENT = `00-${TRACE_ID}-${PARENT_ID}-01`;

let server;
let baseUrl;

async function start(config = {}) {
  server = createApp({ config: { ...NO_FAULTS, ...config } }).listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
}

beforeEach(() => exporter.reset());

afterEach(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

after(() => shutdownTracing());

function pay(headers = {}) {
  return fetch(`${baseUrl}/payments`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({ amount: 85, bookId: 1, quantity: 2 }),
  });
}

async function waitForServerSpan() {
  for (let i = 0; i < 50; i += 1) {
    const span = exporter.getFinishedSpans().find((s) => s.kind === SpanKind.SERVER);
    if (span) return span;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.fail('no SERVER span exported');
}

async function waitForSpan(name) {
  for (let i = 0; i < 50; i += 1) {
    const span = exporter.getFinishedSpans().find((s) => s.name === name);
    if (span) return span;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.fail(`no ${name} span exported`);
}

// Express's span for the route handler, a child of the server span. (In
// Express 5 a route defined on the app itself, not a Router, is just named
// "request handler", so it's found by parent, not by name.)
function handlerSpan(serverSpan) {
  return exporter
    .getFinishedSpans()
    .find((s) => s.kind === SpanKind.INTERNAL && s.parentSpanContext?.spanId === serverSpan.spanContext().spanId);
}

test('continues the caller\'s trace from the W3C traceparent header', async () => {
  await start();
  const res = await pay({ traceparent: TRACEPARENT });
  assert.equal(res.status, 201);
  const { paymentId } = await res.json();

  const serverSpan = await waitForServerSpan();
  assert.equal(serverSpan.name, 'POST /payments');
  assert.equal(serverSpan.spanContext().traceId, TRACE_ID, 'same trace as the bookstore');
  assert.equal(serverSpan.parentSpanContext.spanId, PARENT_ID, 'child of the bookstore\'s fetch span');
  assert.notEqual(serverSpan.status.code, SpanStatusCode.ERROR);

  const processSpan = await waitForSpan('payment.process');
  assert.equal(processSpan.spanContext().traceId, TRACE_ID);
  assert.equal(processSpan.parentSpanContext.spanId, handlerSpan(serverSpan).spanContext().spanId);
  assert.equal(processSpan.attributes['payment.outcome'], 'approved');
  assert.equal(processSpan.attributes['payment.id'], paymentId);
  assert.equal(processSpan.attributes['payment.caller_disconnected'], false);
});

test('a simulated failure: the 500 span is ERROR, payment.process is ERROR with a payment.simulated_failure event', async () => {
  await start({ failureRate: 1 });
  assert.equal((await pay({ traceparent: TRACEPARENT })).status, 500);

  const serverSpan = await waitForServerSpan();
  assert.equal(serverSpan.status.code, SpanStatusCode.ERROR);
  const processSpan = await waitForSpan('payment.process');
  assert.equal(processSpan.status.code, SpanStatusCode.ERROR);
  assert.equal(processSpan.attributes['payment.outcome'], 'failed');
  assert.ok(processSpan.events.some((e) => e.name === 'payment.simulated_failure'));
});

// The bookstore-timeout case: the caller gives up, the payment is still approved later.
test('caller times out: server span ends early with 499, payment.process ends later as approved', async () => {
  await start({ delayMs: 300 });
  await assert.rejects(
    fetch(`${baseUrl}/payments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', traceparent: TRACEPARENT },
      body: JSON.stringify({ amount: 85, bookId: 1, quantity: 2 }),
      signal: AbortSignal.timeout(50),
    }),
    { name: 'TimeoutError' }
  );

  const serverSpan = await waitForServerSpan();
  assert.equal(serverSpan.attributes['http.response.status_code'], 499, 'not the misleading default 200');
  assert.notEqual(serverSpan.status.code, SpanStatusCode.ERROR, 'the caller gave up: not our error');

  const processSpan = await waitForSpan('payment.process');
  assert.equal(processSpan.spanContext().traceId, TRACE_ID, 'same trace');
  assert.equal(processSpan.attributes['payment.outcome'], 'approved');
  assert.equal(processSpan.attributes['payment.caller_disconnected'], true);
  assert.ok(
    processSpan.endTime[0] * 1e3 + processSpan.endTime[1] / 1e6 > serverSpan.endTime[0] * 1e3 + serverSpan.endTime[1] / 1e6,
    'approved AFTER the server span ended'
  );
});

test('an injected delay shows up as a payment.simulated_delay span', async () => {
  await start({ delayMs: 50 });
  assert.equal((await pay()).status, 201);
  await waitForServerSpan();

  const delay = exporter.getFinishedSpans().find((s) => s.name === 'payment.simulated_delay');
  assert.ok(delay, 'delay span exists');
  assert.equal(delay.attributes['payment.delay_ms'], 50);
});

test('no delay span when there is no delay', async () => {
  await start();
  await pay();
  await waitForServerSpan();
  assert.equal(exporter.getFinishedSpans().find((s) => s.name === 'payment.simulated_delay'), undefined);
});

test('GET /health is not traced', async () => {
  await start();
  assert.equal((await fetch(`${baseUrl}/health`)).status, 200);
  await pay(); // traced, as a control
  await waitForServerSpan();
  assert.equal(
    exporter.getFinishedSpans().filter((s) => s.kind === SpanKind.SERVER && s.attributes['url.path'] === '/health').length,
    0
  );
});
