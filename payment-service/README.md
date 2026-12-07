# Payment Service

A tiny, **fake** payment processor for the bookstore (`../app`). It never moves
money. It approves payments and returns an id, unless you tell it to be slow or
to fail. That's what it's for: making realistic latency and errors on demand, so
you can test dashboards, alerts and distributed tracing.

Node 22 + Express. No database. The http metrics and the JSON logs have the same
format as the bookstore's. With tracing on, each payment continues the
bookstore's trace (see [Tracing](#tracing)).

## Quick start

```bash
npm install
npm start          # node --require ./src/tracing.js src/server.js → http://localhost:4000, metrics on :9464
npm run dev        # restarts on file changes
npm test           # Node's built-in test runner, no extra test packages
```

Tracing is off unless `OTEL_EXPORTER_OTLP_ENDPOINT` is set, so none of this needs Jaeger.

Dependencies added for tracing (the others are `express`, `pino`, `pino-http`, `prom-client`):

- `@opentelemetry/api`: used to create the manual spans (`payment.process`, `payment.simulated_delay`). It does nothing when tracing is off.
- `@opentelemetry/sdk-node`: the OpenTelemetry Node SDK
- `@opentelemetry/exporter-trace-otlp-http`: sends spans over OTLP/HTTP to `$OTEL_EXPORTER_OTLP_ENDPOINT/v1/traces`
- `@opentelemetry/instrumentation-http`: server spans, and continues the caller's trace from its `traceparent` header
- `@opentelemetry/instrumentation-express`: route names / `http.route` (Express 4 and 5)
- `@opentelemetry/instrumentation-pino`: `trace_id`/`span_id` in every log line
- dev only: `@opentelemetry/sdk-trace`: in-memory span exporter for `tests/tracing.test.js`

There's no fetch/undici instrumentation here, because this service makes no outgoing calls.

To run it together with the bookstore, use `docker compose up -d --build` from
the repo root (see `../docker-compose.yml`). If you run both with `npm start`
on one machine instead, start this one with `METRICS_PORT=9465`: both default
to 9464, and the second one to start would exit.

## Ports

| Port | Served by | Who should be able to reach it |
| ---- | --------- | ------------------------------ |
| `4000` (`PORT`) | The service: `POST /payments`, `/health` | Only the bookstore, over the Docker network. Not published. |
| `9464` (`METRICS_PORT`) | Metrics only: `GET /metrics`, every other path is a JSON 404 | The monitoring server only (security group). docker compose and the EC2 host publish it as **9465**, because the bookstore already uses host port 9464. |

`GET /metrics` on port 4000 is an ordinary 404. Both listeners share one
metrics registry, so the metrics port reports the service's requests.
Requests to the metrics port are not counted in the http metrics and not logged.

**If either port can't be opened** (for example, it's already in use), the
process logs a `fatal` line and exits with code 1. It never runs without its
metrics port, because a health check only looks at `/health` on port 4000 and
wouldn't notice.

## API

These are on the service port (4000). `/metrics` is on the metrics port; see [Metrics](#metrics).

| Method | Path        | Response |
| ------ | ----------- | -------- |
| POST   | `/payments` | `201 { "paymentId": "3f2c…", "status": "approved" }` |
| GET    | `/health`   | `{ "status": "ok", "uptime": 12 }` |

`POST /payments` body:

```json
{ "amount": 85, "bookId": 1, "quantity": 2 }
```

| Status | When |
| ------ | ---- |
| 201 | Approved. `paymentId` is a random UUID. |
| 400 | `amount` isn't a positive number, `bookId`/`quantity` aren't positive integers, or the body isn't JSON |
| 500 | Simulated failure (see `PAYMENT_FAILURE_RATE`): `{ "error": "Payment failed (simulated failure)" }` |

## Configuration and fault injection

| Variable | Default | What it does |
| -------- | ------- | ------------ |
| `PORT` | `4000` | Port the service listens on |
| `METRICS_PORT` | `9464` | Metrics-only port (`GET /metrics`), on all interfaces (0.0.0.0) |
| `PAYMENT_DELAY_MS` | `0` | Extra delay added to **every** payment, in ms |
| `PAYMENT_DELAY_JITTER_MS` | `0` | Extra **random** delay between 0 and this value, in ms, on top of the fixed delay |
| `PAYMENT_FAILURE_RATE` | `0` | Fraction of payments (0 to 1) that fail with a 500. `0.1` ≈ 1 in 10, `1` = all |
| `LOG_LEVEL` | `info` | `silent`, `error`, `warn`, `info`, `debug` |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | (unset) | Where to send traces over OTLP/HTTP, e.g. `http://jaeger:4318`. **Unset = tracing off.** |
| `OTEL_SERVICE_NAME` | `payment-service` | `service.name` on every span |

All fault settings default to "off". The delay also applies to payments that
fail, since real outages are often slow *and* failing. The settings are logged
at startup, so the logs show when a bad period was caused on purpose.

Example scenarios (from the repo root, with docker compose):

```bash
# ~10% of orders fail -> bookstore 502s, pushes the error rate above 5%
PAYMENT_FAILURE_RATE=0.1 docker compose up -d payment-service

# Payments take 300-500 ms -> trips a "latency > 300 ms" alert
PAYMENT_DELAY_MS=300 PAYMENT_DELAY_JITTER_MS=200 docker compose up -d payment-service

# Slower than the bookstore's 2 s timeout -> bookstore 504s
PAYMENT_DELAY_MS=3000 docker compose up -d payment-service

# Back to normal
docker compose up -d payment-service
```

PowerShell: `$env:PAYMENT_FAILURE_RATE=1; docker compose up -d payment-service`,
then `Remove-Item Env:PAYMENT_FAILURE_RATE` and run `up -d` again to go back.

### Changing a setting restarts the container, which resets its metrics

The settings are environment variables read once at startup, so changing one
means Docker **recreates the container**. A new process starts with every
counter at zero: `http_requests_total` and the histogram's `_count`, `_sum` and
`_bucket` series all drop back to 0.

That's fine as long as dashboards and alerts use `rate()` / `increase()`, which
they should anyway. Prometheus recognises a counter that goes down as a
**counter reset** and treats it as a restart, not as negative traffic. For
example:

```promql
sum(rate(http_requests_total{status=~"5.."}[5m])) / sum(rate(http_requests_total[5m]))
```

What you'll see: a short gap around the restart (no scrape while the container
is down), then the graph continues normally. Never graph or alert on the raw
counter value: it really does jump back to 0 after every restart.

## Metrics

`GET /metrics` on the metrics port (`METRICS_PORT`, default 9464; host port
9465 in docker compose) exposes exactly the same http metrics as the bookstore, so one
dashboard panel or alert rule works for both (tell them apart by Prometheus's
`job` / `instance` labels):

- `http_requests_total{method, route, status}`: counter
- `http_request_duration_seconds{method, route, status}`: histogram, buckets
  `[0.01, 0.05, 0.1, 0.3, 0.5, 1, 2, 5]`
- Node.js process metrics (`process_*`, `nodejs_*`)

`route` is the pattern (`/payments`), not the raw URL. Nothing sent to the
metrics port is counted, scrapes included. A `GET /metrics` on port 4000 is a
normal 404, counted as `route="not_found", status="404"`.

**Status 499.** With `PAYMENT_DELAY_MS` above the bookstore's 2 s timeout, the
bookstore hangs up before this service answers. Those requests are still
counted (and logged) with `status="499"`, nginx's "client closed request", so
the slow requests you're testing don't vanish from the latency histogram. 499
is 4xx, so it doesn't count toward this service's error rate. The bookstore
counts the failure on its side as a 504.

Note that the payment is still **approved** after the bookstore gave up, so the
shopper is charged with no order. That's realistic: a timeout means "unknown",
not "failed". Real systems handle it with idempotency keys and reconciliation.

## Logs

One JSON line per request on stdout, plus one line per approved or simulated-failed
payment:

```json
{"level":"info","time":"2026-12-07T03:29:40.042Z","service":"payment-service","trace_id":"cf92d3889f2833e7ee7a177d0ddd32f9","span_id":"f8438c2167aae176","trace_flags":"01","paymentId":"42bbaacf-…","bookId":9,"quantity":1,"amount":89,"msg":"payment approved"}
{"level":"info","time":"2026-12-07T03:29:40.052Z","service":"payment-service","reqId":1,"trace_id":"cf92d3889f2833e7ee7a177d0ddd32f9","span_id":"6f89d86095517f6b","trace_flags":"01","method":"POST","route":"/payments","status":201,"durationMs":40,"msg":"request completed"}
```

5xx request lines are logged at `error`, 4xx at `warn`. Requests to the metrics
port (Prometheus scrapes) aren't logged. With tracing on, `trace_id` is the
**bookstore's** trace id for that order, so one search in Loki finds both
services' lines for one order.

## Tracing

Set up in `src/tracing.js`, preloaded with `node --require ./src/tracing.js`
(npm scripts and Dockerfile). Instrumentation patches modules as they're
`require()`d, so it has to load before the app. On only when
`OTEL_EXPORTER_OTLP_ENDPOINT` is set; otherwise nothing is loaded or exported.

- **The trace continues from the bookstore.** The bookstore's `fetch` sends a
  W3C `traceparent` header. The http instrumentation reads it, so
  `POST /payments` is a child of the bookstore's call, in the same trace.
- **`payment.process`** wraps the payment itself: the injected delay, then the
  decision. It carries `payment.outcome` (`approved` / `failed`), `payment.id`,
  and `payment.caller_disconnected`. A simulated failure sets ERROR status and
  adds a `payment.simulated_failure` event. The 500 also makes the server span ERROR.
- **`payment.simulated_delay`** shows an injected delay, so a slow trace is
  clearly marked as deliberate.
- **When the caller gives up** (bookstore timeout), the server span ends at
  that moment with `http.response.status_code=499`, matching the metrics and
  logs. But `payment.process` keeps going and ends when the payment is
  actually approved. With `PAYMENT_DELAY_MS=3000` you see the server span end
  at ~2 s and `payment.process` end at ~3 s with `payment.outcome=approved`
  and `payment.caller_disconnected=true`: charged after the bookstore already
  returned 504.
- **Not traced:** the metrics port and `GET /health` (scrapes and health
  checks would flood Jaeger), and `fs`/`dns`/`net` (noise).
- **Shutdown:** on SIGTERM/SIGINT the last spans are flushed (max 3 s) before exit.

For deploy, set `OTEL_EXPORTER_OTLP_ENDPOINT=http://<monitoring-server-private-ip>:4318`
on this container too. The network and security group needs are in
[`../app/README.md`](../app/README.md#what-the-pipeline-and-deploy-will-need)
(item 7: monitoring server inbound TCP 4318 from the app server's security group).

At startup it logs one line per listener (`app listening on 4000` with the
fault settings, and `metrics listening on 9464`). If either can't start, it
logs a `fatal` line and exits with code 1.

## Layout

```
src/
  tracing.js  OpenTelemetry setup, preloaded with --require; off unless OTEL_EXPORTER_OTLP_ENDPOINT is set
  server.js   entry point: reads config, starts BOTH listeners, graceful shutdown (flushes traces)
  app.js      createApp({ config, random }): routes, 404 and error handling, payment.process span
  metricsApp.js  createMetricsApp(registry): the metrics-only app (GET /metrics, else 404)
  config.js   env vars -> config (PORT, METRICS_PORT, PAYMENT_*, LOG_LEVEL)
  faults.js   the delay / failure decisions (fault injection)
  metrics.js  Prometheus registry, http metrics, request-metrics middleware
  logger.js   pino logger + per-request JSON logging (pino-http)
tests/
  payments.test.js
  tracing.test.js   in-memory span exporter: traceparent continued, failure/timeout spans, /health not traced
```

## Docker

```bash
docker build -t payment-service .
docker run --rm -p 4000:4000 -p 9465:9464 -e PAYMENT_FAILURE_RATE=0.2 payment-service
```

Runs as the unprivileged `node` user. It has no volume, because it stores nothing.
