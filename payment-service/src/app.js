// Builds the payment service's Express app. Used by server.js and the tests.
//
// It's a FAKE payment processor: it never moves money, it just approves
// payments (unless fault injection says otherwise) and hands back an id.
// The bookstore calls POST /payments while placing an order.
//
// createApp({ config, random }): tests pass their own config (e.g.
// failureRate: 1) and, if needed, a predictable random function.
//
// Tracing (when on, see tracing.js): the http/express instrumentation makes the
// POST /payments span and marks a 500 as an error. On top of that, the payment
// itself runs in a "payment.process" span, with payment.outcome
// (approved | failed) and payment.id. Why a span of its own: the server span
// ENDS when the caller hangs up (e.g. the bookstore times out after 2 s), but
// the payment carries on and may still be approved at 3 s. payment.process
// ends when the decision is made, so the trace shows "approved after the
// caller left" (payment.caller_disconnected = true) instead of hiding it.
// Inside it:
//   - an injected delay is a "payment.simulated_delay" span, so a slow trace
//     shows the delay was deliberate,
//   - an injected failure adds a "payment.simulated_failure" event and ERROR status.
// All of these are no-ops when tracing is off.

const crypto = require('node:crypto');
const express = require('express');
const { trace, SpanStatusCode } = require('@opentelemetry/api');
const { loadConfig } = require('./config');
const { logger, httpLogger } = require('./logger');
const { createMetrics, requestMetrics } = require('./metrics');
const { createFaults, sleep } = require('./faults');

const tracer = trace.getTracer('payment-service');

// Waits ms milliseconds inside its own span (only when there IS a delay).
async function simulatedDelay(ms) {
  if (ms <= 0) return;
  await tracer.startActiveSpan('payment.simulated_delay', { attributes: { 'payment.delay_ms': ms } }, async (span) => {
    try {
      await sleep(ms);
    } finally {
      span.end();
    }
  });
}

function isPositiveInteger(value) {
  return Number.isInteger(value) && value > 0;
}

function createApp({ config = loadConfig(), random } = {}) {
  const metrics = createMetrics();
  const faults = createFaults(config, random);
  const app = express();
  // There is no /metrics route on this app: server.js serves this registry on
  // a separate metrics-only port (see metricsApp.js), so GET /metrics here is a 404.
  app.locals.metricsRegistry = metrics.registry;

  // Metrics and logs first, so they see every request and its full duration.
  app.use(requestMetrics(metrics));
  app.use(httpLogger());
  app.use(express.json());

  app.get('/health', (req, res) => {
    res.json({ status: 'ok', uptime: Math.round(process.uptime()) });
  });

  // Body: { amount: number > 0, bookId: positive int, quantity: positive int }
  // 201 { paymentId, status: "approved" }, 400 for a bad body,
  // 500 when fault injection decides this payment fails.
  app.post('/payments', async (req, res) => {
    const { amount, bookId, quantity } = req.body || {};
    if (typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0) {
      return res.status(400).json({ error: 'amount must be a positive number' });
    }
    if (!isPositiveInteger(bookId)) {
      return res.status(400).json({ error: 'bookId must be a positive integer' });
    }
    if (!isPositiveInteger(quantity)) {
      return res.status(400).json({ error: 'quantity must be a positive integer' });
    }

    const attributes = { 'payment.amount': amount, 'payment.book_id': bookId, 'payment.quantity': quantity };
    await tracer.startActiveSpan('payment.process', { attributes }, async (span) => {
      try {
        // The delay applies to failures too: real outages are often slow AND failing.
        await simulatedDelay(faults.delay());
        // True when the caller hung up during the delay (e.g. the bookstore's timeout).
        span.setAttribute('payment.caller_disconnected', Boolean(req.socket && req.socket.destroyed));

        if (faults.shouldFail()) {
          span.setAttribute('payment.outcome', 'failed');
          span.addEvent('payment.simulated_failure', { 'payment.failure_rate': config.failureRate });
          span.setStatus({ code: SpanStatusCode.ERROR, message: 'simulated payment failure' });
          // warn, not error: this failure is intentional, there's no bug to trace.
          // The request line that follows is logged at "error" because it's a 500.
          logger.warn({ bookId, quantity, amount }, 'simulated payment failure (PAYMENT_FAILURE_RATE)');
          return res.status(500).json({ error: 'Payment failed (simulated failure)' });
        }

        // Note: if the caller already gave up (e.g. the bookstore timed out during
        // a PAYMENT_DELAY_MS test), this still approves. That's realistic: a
        // timeout tells the caller "I don't know", not "it failed". Real systems
        // handle it with idempotency keys and reconciliation; this fake doesn't.
        const paymentId = crypto.randomUUID();
        span.setAttributes({ 'payment.outcome': 'approved', 'payment.id': paymentId });
        logger.info({ paymentId, bookId, quantity, amount }, 'payment approved');
        res.status(201).json({ paymentId, status: 'approved' });
      } catch (err) {
        span.recordException(err);
        span.setStatus({ code: SpanStatusCode.ERROR, message: err.message });
        throw err; // the error handler below answers 500
      } finally {
        span.end();
      }
    });
  });

  // Unknown routes: JSON 404, like the bookstore.
  app.use((req, res) => {
    res.status(404).json({ error: `Route ${req.method} ${req.path} not found` });
  });

  // Malformed JSON -> 400; anything unexpected -> 500 with the stack in the log.
  // "next" must stay: Express recognises error handlers by their 4 arguments.
  app.use((err, req, res, next) => {
    if (err.type === 'entity.parse.failed') {
      return res.status(400).json({ error: 'Request body must be valid JSON' });
    }
    // Puts the stack on the trace too (the 500 alone only sets ERROR status).
    trace.getActiveSpan()?.recordException(err);
    logger.error({ err, method: req.method, path: req.path }, 'unexpected error');
    res.status(500).json({ error: 'Internal server error' });
  });

  return app;
}

module.exports = { createApp };
