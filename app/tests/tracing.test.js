// Tracing, checked with an in-memory span exporter (no Jaeger, no network
// apart from 127.0.0.1).
//
// Order matters: tracing must start BEFORE express, pino and the app are
// required, the same reason src/tracing.js is preloaded with --require in
// production. node:test runs each test file in its own process, so this
// doesn't affect the other test files (which run with tracing off).
process.env.DB_PATH = ':memory:';
process.env.LOG_LEVEL = 'silent';
delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT; // never export from a test

const { InMemorySpanExporter, SimpleSpanProcessor } = require('@opentelemetry/sdk-trace');
const { SpanKind, SpanStatusCode } = require('@opentelemetry/api');
const { startTracing, shutdownTracing } = require('../src/tracing');

const exporter = new InMemorySpanExporter();
startTracing({ spanProcessors: [new SimpleSpanProcessor({ exporter })] });

const http = require('node:http');
const { test, before, beforeEach, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../src/app');
const { createMetrics } = require('../src/metrics');
const { createPaymentClient } = require('../src/clients/paymentClient');
const { logger } = require('../src/logger');

// A stand-in for the payment service. It runs in this process, so it is
// instrumented too: its SERVER span shows whether the trace continued.
// paymentStatus decides the answer: 201 (approve) or 500 (fail).
let paymentServer;
let paymentStatus;
let receivedTraceparents;

before(async () => {
  paymentServer = http.createServer((req, res) => {
    receivedTraceparents.push(req.headers.traceparent);
    req.resume();
    req.on('end', () => {
      res.writeHead(paymentStatus, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify(paymentStatus === 201 ? { paymentId: 'pay-1', status: 'approved' } : { error: 'simulated failure' })
      );
    });
  });
  await new Promise((resolve) => paymentServer.listen(0, '127.0.0.1', resolve));
});

after(async () => {
  await new Promise((resolve) => paymentServer.close(resolve));
  await shutdownTracing();
});

let app;
let server;
let baseUrl;

beforeEach(async () => {
  paymentStatus = 201;
  receivedTraceparents = [];
  const paymentClient = createPaymentClient({
    baseUrl: `http://127.0.0.1:${paymentServer.address().port}`,
    timeoutMs: 2000,
    metrics: createMetrics(),
    logger,
  });
  app = createApp({ paymentClient });
  server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  exporter.reset();
});

afterEach(async () => {
  await new Promise((resolve) => server.close(resolve));
  app.locals.store.close();
});

function postOrder(body) {
  return fetch(`${baseUrl}/orders`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

// The server span ends when the response has been written, which can be a
// moment after the client got it, so wait for it to show up.
async function waitForSpan(predicate) {
  for (let i = 0; i < 50; i += 1) {
    const span = exporter.getFinishedSpans().find(predicate);
    if (span) return span;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.fail('expected span was not exported');
}

const byName = (name) => (s) => s.name === name;
const parentId = (s) => s.parentSpanContext && s.parentSpanContext.spanId;

// True if `ancestor` is the parent, grandparent, ... of `span`.
function isDescendant(span, ancestor) {
  const spans = new Map(exporter.getFinishedSpans().map((s) => [s.spanContext().spanId, s]));
  for (let id = parentId(span); id; id = parentId(spans.get(id) || {})) {
    if (id === ancestor.spanContext().spanId) return true;
  }
  return false;
}

test('an order: server span with db spans below it, and a payment.charge span with outcome', async () => {
  const res = await postOrder({ bookId: 1, quantity: 1 });
  assert.equal(res.status, 201);

  const serverSpan = await waitForSpan((s) => s.kind === SpanKind.SERVER && s.attributes['http.route'] === '/orders');
  const traceId = serverSpan.spanContext().traceId;
  // This test's own fetch is instrumented too, so it plays the browser: the
  // server span's parent is its CLIENT span. (A real browser sends no
  // traceparent, so in production the server span is the root.)

  for (const name of ['store.findBook', 'store.createOrder']) {
    const dbSpan = exporter.getFinishedSpans().find(byName(name));
    assert.ok(dbSpan, `${name} span exists`);
    assert.equal(dbSpan.spanContext().traceId, traceId);
    assert.ok(isDescendant(dbSpan, serverSpan), `${name} is under the server span`);
    assert.equal(dbSpan.kind, SpanKind.CLIENT);
    assert.equal(dbSpan.attributes['db.system'], 'sqlite');
    assert.equal(dbSpan.attributes['db.operation.name'], name.replace('store.', ''));
  }

  const charge = exporter.getFinishedSpans().find(byName('payment.charge'));
  assert.ok(charge, 'payment.charge span exists');
  assert.equal(charge.attributes['payment.outcome'], 'approved');
  assert.equal(charge.attributes['payment.id'], 'pay-1');
  assert.ok(isDescendant(charge, serverSpan));
  assert.notEqual(charge.status.code, SpanStatusCode.ERROR);
});

test('the trace continues into the payment service (W3C traceparent via fetch)', async () => {
  await postOrder({ bookId: 1, quantity: 1 });
  const serverSpan = await waitForSpan((s) => s.kind === SpanKind.SERVER && s.attributes['http.route'] === '/orders');
  const traceId = serverSpan.spanContext().traceId;

  // The fetch's CLIENT span (undici instrumentation) is a child of payment.charge.
  const charge = exporter.getFinishedSpans().find(byName('payment.charge'));
  const fetchSpan = exporter
    .getFinishedSpans()
    .find((s) => s.kind === SpanKind.CLIENT && parentId(s) === charge.spanContext().spanId);
  assert.ok(fetchSpan, 'fetch CLIENT span under payment.charge');

  // The payment side got a traceparent with the SAME trace id, whose parent is the fetch span...
  assert.equal(receivedTraceparents.length, 1);
  const [, sentTraceId, sentParentId] = receivedTraceparents[0].split('-');
  assert.equal(sentTraceId, traceId);
  assert.equal(sentParentId, fetchSpan.spanContext().spanId);

  // ...and its SERVER span joined that trace.
  const paymentSide = exporter
    .getFinishedSpans()
    .find((s) => s.kind === SpanKind.SERVER && s.spanContext().traceId === traceId && s !== serverSpan);
  assert.ok(paymentSide, 'payment-side SERVER span in the same trace');
  assert.equal(parentId(paymentSide), fetchSpan.spanContext().spanId);
});

test('a failed payment: payment.charge has outcome "error" and ERROR status, the 502 server span is ERROR', async () => {
  paymentStatus = 500;
  const res = await postOrder({ bookId: 1, quantity: 1 });
  assert.equal(res.status, 502);

  const serverSpan = await waitForSpan((s) => s.kind === SpanKind.SERVER && s.attributes['http.route'] === '/orders');
  assert.equal(serverSpan.status.code, SpanStatusCode.ERROR);

  const charge = exporter.getFinishedSpans().find(byName('payment.charge'));
  assert.equal(charge.attributes['payment.outcome'], 'error');
  assert.equal(charge.status.code, SpanStatusCode.ERROR);
  assert.ok(charge.events.some((e) => e.name === 'exception'), 'exception recorded');
  assert.equal(exporter.getFinishedSpans().find(byName('store.createOrder')), undefined, 'no order after a failed payment');
});

test('the store records a failed transaction (409 out of stock) as an ERROR db span', () => {
  const { store } = app.locals;
  const soldOut = store.findBook(5); // "Things Fall Apart", stock 0
  assert.throws(() => store.createOrder(soldOut, 1), (err) => err.status === 409);

  const span = exporter.getFinishedSpans().find(byName('store.createOrder'));
  assert.equal(span.status.code, SpanStatusCode.ERROR);
  assert.match(span.status.message, /Not enough stock/);
  const exception = span.events.find((e) => e.name === 'exception');
  assert.ok(exception, 'exception event recorded');
  assert.match(String(exception.attributes['exception.message']), /Not enough stock/);
});

test('an unexpected 500: the server span is ERROR and carries the exception', async () => {
  const buggy = createApp({ paymentClient: { charge: async () => { throw new TypeError('a real bug'); } } });
  const buggyServer = buggy.listen(0);
  await new Promise((resolve) => buggyServer.once('listening', resolve));
  try {
    const res = await fetch(`http://127.0.0.1:${buggyServer.address().port}/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ bookId: 1, quantity: 1 }),
    });
    assert.equal(res.status, 500);
    const serverSpan = await waitForSpan((s) => s.kind === SpanKind.SERVER && s.attributes['http.route'] === '/orders');
    assert.equal(serverSpan.status.code, SpanStatusCode.ERROR);
    assert.ok(serverSpan.events.some((e) => e.name === 'exception' && e.attributes['exception.message'] === 'a real bug'));
  } finally {
    await new Promise((resolve) => buggyServer.close(resolve));
    buggy.locals.store.close();
  }
});

test('GET /health is not traced (health checks would flood Jaeger)', async () => {
  assert.equal((await fetch(`${baseUrl}/health`)).status, 200);
  assert.equal((await fetch(`${baseUrl}/books/1`)).status, 200); // traced, as a control
  await waitForSpan((s) => s.kind === SpanKind.SERVER && s.attributes['http.route'] === '/books/:id');
  // Only the server side counts: the test's own fetch still makes a CLIENT span.
  const healthServerSpans = exporter
    .getFinishedSpans()
    .filter((s) => s.kind === SpanKind.SERVER && s.attributes['url.path'] === '/health');
  assert.deepEqual(healthServerSpans, []);
});
