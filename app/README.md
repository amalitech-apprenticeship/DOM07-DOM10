# Bookstore Starter

A small bookstore API built with Express and SQLite, plus a plain HTML/CSS/JS
frontend. One Express app serves both, so the UI and the API run as one service
on one port. Prometheus metrics are served on a second, metrics-only port.

Placing an order calls a second service, the **payment service**
(`../payment-service`), over HTTP. To run both together locally, use
`docker compose up -d --build` from the repo root.

Both services send **OpenTelemetry traces** to Jaeger when
`OTEL_EXPORTER_OTLP_ENDPOINT` is set. One order is one trace across both
services, and every log line carries its `trace_id`. See [Tracing](#tracing).


## Quick start

```bash
npm install
npm start          # node --require ./src/tracing.js src/server.js → http://localhost:3000, metrics on :9464
npm run dev        # same, restarts on file changes
npm test           # runs the test suite with Node's built-in test runner
```

Tracing stays off with a plain `npm start` (no `OTEL_EXPORTER_OTLP_ENDPOINT`),
so you don't need Jaeger to run or test the app.

Requires Node 22 or later. Dependencies:

- `express`: web framework
- `better-sqlite3`: SQLite database
- `prom-client`: Prometheus metrics at `/metrics` on the metrics port
- `pino`: structured JSON logger. With tracing on, each line also gets `trace_id` and `span_id`.
- `pino-http`: Express middleware that writes one pino log line per request
- `@opentelemetry/api`: used to create the manual spans (store, payment client). It does nothing when tracing is off.
- `@opentelemetry/sdk-node`: the OpenTelemetry Node SDK (tracer provider, batching, resource, async context)
- `@opentelemetry/exporter-trace-otlp-http`: sends spans over OTLP/HTTP to `$OTEL_EXPORTER_OTLP_ENDPOINT/v1/traces`
- `@opentelemetry/instrumentation-http`: a server span per incoming request, and reads the incoming `traceparent`
- `@opentelemetry/instrumentation-express`: names spans by route (`POST /orders`) and sets `http.route` (supports Express 4 and 5)
- `@opentelemetry/instrumentation-undici`: traces Node's built-in `fetch` (built on undici) and injects `traceparent`
- `@opentelemetry/instrumentation-pino`: adds `trace_id`/`span_id`/`trace_flags` to every log line
- dev only: `@opentelemetry/sdk-trace`: the in-memory span exporter used by `tests/tracing.test.js`

Without the payment service running, browsing works but placing an order
returns **503** ("Payment service is unavailable"). Start it with
`cd ../payment-service && npm install && METRICS_PORT=9465 npm start`, or use
docker compose. Both services default to metrics port 9464, so on one machine
one of them needs a different `METRICS_PORT`; otherwise the second one exits
at startup (see [Ports](#ports)).

### Running both services with docker compose

From the repo root:

```bash
docker compose up -d --build    # bookstore on :3000, metrics on :9464 and :9465, Jaeger UI on :16686
docker compose logs -f          # both services' JSON logs
docker compose down             # stop (the bookstore_data volume keeps your orders)
```

Compose also starts **Jaeger** (`jaegertracing/jaeger:2.23.0`, in-memory, so
traces are lost on restart). It points both services at it with
`OTEL_EXPORTER_OTLP_ENDPOINT=http://jaeger:4318`. Open http://localhost:16686,
pick the service `bookstore` and find the `POST /orders` traces.

`docker-compose.yml` is for local development only. Jenkins and
`scripts/deploy.sh` don't use it. The payment service's port 4000 is not
published: the bookstore reaches it by name over the compose network.

## Ports

| Port | Served by | Who should be able to reach it |
| ---- | --------- | ------------------------------ |
| `3000` (`PORT`; published as 80 on EC2) | The public app: frontend, API, `/health` | Everyone (shoppers, `deploy.sh`'s smoke test) |
| `9464` (`METRICS_PORT`) | Metrics only: `GET /metrics`, every other path is a JSON 404 | The monitoring server only (security group) |

`GET /metrics` on the public port is an ordinary 404. Both listeners share one
metrics registry, so the metrics port reports the public app's requests.
Requests to the metrics port are not counted in the http metrics and not logged.

**If either port can't be opened** (for example, it's already in use), the
process logs a `fatal` line and exits with code 1. It never runs without its
metrics port, because `deploy.sh`'s smoke test only checks `/health` on the
public port and wouldn't notice.

## Configuration

Settings come from environment variables. Each one has a default.

| Variable  | Default               | Description                                         |
| --------- | --------------------- | --------------------------------------------------- |
| `PORT`    | `3000`                | Port the public app listens on                      |
| `METRICS_PORT` | `9464`           | Metrics-only port (`GET /metrics`), on all interfaces (0.0.0.0) |
| `DB_PATH` | `./data/bookstore.db` | SQLite database file, relative to where you start the server. Use `:memory:` for a throwaway in-memory database. |
| `PAYMENT_URL` | `http://localhost:4000` | Base URL of the payment service. In Docker, use the payment container's name, e.g. `http://payment-service:4000`. |
| `PAYMENT_TIMEOUT_MS` | `2000` | How long an order waits for the payment service before giving up with a 504 |
| `LOG_LEVEL` | `info` | `silent`, `error`, `warn`, `info` or `debug`. The tests use `silent`. |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | (unset) | Where to send traces over OTLP/HTTP, e.g. `http://jaeger:4318` (the SDK adds `/v1/traces`). **Unset = tracing off**: nothing is exported and nothing is logged about it. |
| `OTEL_SERVICE_NAME` | `bookstore` | `service.name` on every span |

Other standard `OTEL_*` variables work too, e.g. `OTEL_TRACES_SAMPLER=parentbased_traceidratio`
with `OTEL_TRACES_SAMPLER_ARG=0.1` to keep 10% of traces, or `OTEL_LOG_LEVEL=debug`
to see the SDK's own diagnostics (export errors, for example).

The folder for `DB_PATH` (`data/` by default) is created automatically if it
doesn't exist. `data/` is in `.gitignore`.

```bash
PORT=8080 DB_PATH=/tmp/books.db npm start               # macOS / Linux / Git Bash
$env:PORT=8080; $env:DB_PATH="C:\temp\books.db"; npm start  # PowerShell
```

## Database

`src/store.js` is the only module that touches the database. It exposes the
functions the routes call (`listBooks`, `findBook`, `createOrder`, `listOrders`,
`findOrder`), so the route handlers don't need to know about SQL.

- **Tables.** `books (id, title, author, price, stock)` and
  `orders (id, book_id, title, quantity, unit_price, total, created_at)`.
  They are created on startup if missing.
- **Seed data.** 14 books (ids 1-14), with **84 copies in total** on a fresh
  database, so the shop can take 50-100 orders before it runs dry. Book 5
  (*Things Fall Apart*) starts with zero stock on purpose.
- **Seeding runs on every start and only adds books whose id is missing**
  (`INSERT OR IGNORE` by id). An existing book is never changed: its stock and
  price stay as they are, even if orders have lowered the stock. Orders are
  never touched. This is how a database on an existing Docker volume, which
  already has books 1-5, gets books 6-14 without losing its sales.
- **Placing an order** decrements stock and inserts the order in a single
  transaction, so either both happen or neither does. The stock update only
  succeeds if enough stock is left, so stock can never go negative.
- To reset to the seed data, stop the server and delete the `data/` folder.

## Project layout

```
src/
  tracing.js           OpenTelemetry setup, preloaded with --require; off unless OTEL_EXPORTER_OTLP_ENDPOINT is set
  server.js            entry point for "npm start": reads config, starts BOTH listeners, flushes traces on stop, logs crashes
  app.js               createApp({ store, paymentClient, config }): ONLY wires the pieces below together
  metricsApp.js        createMetricsApp(registry): the metrics-only app (GET /metrics, else 404)
  config.js            reads env vars (PORT, METRICS_PORT, DB_PATH, PAYMENT_URL, PAYMENT_TIMEOUT_MS, LOG_LEVEL)
  store.js             SQLite access: schema, seeding, queries, the order transaction, db spans
  logger.js            the shared pino logger (JSON lines, service "bookstore")
  metrics.js           Prometheus registry + metric definitions
  requestLabels.js     "/books/:id"-style route label and 499 status, shared by metrics and logs
  clients/
    paymentClient.js   calls POST /payments on the payment service (fetch + timeout), payment.charge span
  middleware/
    requestMetrics.js  records http_requests_total / http_request_duration_seconds
    requestLogger.js   one JSON log line per request (pino-http)
    notFound.js        JSON 404 for unknown routes
    errorHandler.js    JSON errors; logs unexpected ones with their stack (and records them on the trace)
  routes/
    health.js          GET /health
    books.js           GET /books, GET /books/:id
    orders.js          GET /orders, GET /orders/:id, POST /orders (with the payment step)
public/
  index.html  the frontend page, served at "/"
  styles.css
  app.js      frontend logic (vanilla JS + fetch)
tests/
  app.test.js             API and frontend tests (payments always approved via a fake client)
  orders-payment.test.js  POST /orders when payment is approved / fails (fake client, no network)
  paymentClient.test.js   the real payment client against a stand-in server on 127.0.0.1
  store-seed.test.js      seeding: no duplicates, lowered stock kept, old 5-book databases get the new books
  tracing.test.js         spans via an in-memory exporter: span tree, outcome, traceparent, errors
  helpers/fakePaymentClient.js
data/         SQLite database file (created at runtime, git-ignored)
docs/         reserved for documentation
monitoring/   reserved for monitoring config
```

Why it's split up this way: each file does one job, so when you add
OpenTelemetry, a new route or a new metric, you know which file to open, and
`app.js` reads as a table of contents. Everything `createApp` needs (store,
payment client, config) can be passed in, which is how the tests swap in an
in-memory database and a fake payment client.

## API

All responses are JSON. Errors look like `{ "error": "message" }`. These are
on the public port (3000). `/metrics` is on the metrics port; see [Metrics](#metrics).

| Method | Path          | Description                          |
| ------ | ------------- | ------------------------------------ |
| GET    | `/health`     | `{ "status": "ok", "uptime": 12 }`   |
| GET    | `/books`      | List all books                       |
| GET    | `/books/:id`  | One book, or 404                     |
| GET    | `/orders`     | All orders                           |
| GET    | `/orders/:id` | One order, or 404                    |
| POST   | `/orders`     | Place an order (charges the payment service) |

The old test-only `POST /request-books` route (always 500) is gone. To test
the error-rate alert, use the payment service's `PAYMENT_FAILURE_RATE` instead
(see `../payment-service/README.md`).

`/health` only checks the bookstore itself. It doesn't call the payment
service, so a payment outage doesn't fail a bookstore deploy.

A book looks like `{ "id": 1, "title": "...", "author": "...", "price": 42.5, "stock": 5 }`.

### POST /orders

Request body:

```json
{ "bookId": 1, "quantity": 2 }
```

| Status | When                                                        |
| ------ | ----------------------------------------------------------- |
| 201    | Order created. Stock goes down by `quantity`.               |
| 400    | `bookId` or `quantity` missing or not a positive integer, or the body isn't valid JSON |
| 404    | No book with that `bookId`                                  |
| 409    | Not enough stock for the requested quantity                 |
| 502    | The payment service answered with an error (e.g. a 500)     |
| 503    | The payment service can't be reached (down, wrong `PAYMENT_URL`) |
| 504    | The payment service didn't answer within `PAYMENT_TIMEOUT_MS` |

### The order → payment flow

```
POST /orders
  1. validate bookId and quantity ............ 400 if invalid
  2. find the book ........................... 404 if missing
  3. check stock ............................. 409 if not enough
  4. POST {PAYMENT_URL}/payments
       { amount: price × quantity, bookId, quantity }
       ├─ 2xx approved ...................... continue
       ├─ 5xx (or any non-approval) ......... 502 { "error": "Payment service failed to process the payment" }
       ├─ can't connect ..................... 503 { "error": "Payment service is unavailable" }
       └─ no answer in PAYMENT_TIMEOUT_MS ... 504 { "error": "Payment service timed out" }
  5. create the order (stock − quantity + insert, one transaction)
  6. 201 with the order
```

- **Stock is checked before paying**, so a sold-out book never costs a payment call.
- **A failed payment changes nothing:** no order, and stock stays the same.
- **Why 502/503/504 and not 500?** All three are 5xx, so the error-rate alert
  counts them. But they say *a dependency failed*, while 500 says *the bookstore
  itself has a bug*, so a dashboard can tell the two apart.
- **Rare race:** if another order takes the last copies while we wait for the
  payment, the order transaction fails with the usual 409, but the payment was
  approved. A real system would refund it (or reserve stock first). This project
  just logs a `warn` line with the `paymentId` and returns the 409.
- **A timeout doesn't mean the payment failed.** After a 504, the payment
  service may still finish and approve the payment, so the shopper gets charged
  with no order. You can see this in the `PAYMENT_DELAY_MS=3000` test. Real
  systems use idempotency keys and reconciliation; this project only documents it.
- The client (`src/clients/paymentClient.js`) uses Node's built-in `fetch` with
  `AbortSignal.timeout`. One timeout covers connecting, waiting and reading the
  response.

A created order looks like:

```json
{ "id": 1, "bookId": 1, "title": "The Pragmatic Programmer", "quantity": 2,
  "unitPrice": 42.5, "total": 85, "createdAt": "2026-11-14T18:30:00.000Z" }
```

## Metrics

`GET /metrics` on the metrics port, `METRICS_PORT` (default 9464), in
Prometheus format. It is not available on the public port (see [Ports](#ports)).
Dashboards depend on these names, labels and buckets, so don't change them:

| Metric | Type | Labels |
| ------ | ---- | ------ |
| `http_requests_total` | counter | `method`, `route`, `status` |
| `http_request_duration_seconds` | histogram | `method`, `route`, `status` |
| `payment_client_request_duration_seconds` | histogram | `outcome` = `approved` / `error` / `timeout` / `unreachable` |

- **Buckets.** Both histograms use `[0.01, 0.05, 0.1, 0.3, 0.5, 1, 2, 5]` seconds.
- **Route labels.** `route` is the route *pattern* (`/books/:id`, never `/books/1`).
  Requests that match no route are labelled `static` (frontend files),
  `not_found`, or `unmatched` (for example a malformed JSON body).
- **What isn't counted.** Anything sent to the metrics port, including the
  scrapes themselves. A `GET /metrics` on the *public* port is a normal 404 and
  is counted as `route="not_found", status="404"`, so probes show up.
- **Status 499.** If the caller disconnects before the response is sent, the
  request is still counted and logged, with `status="499"` (nginx's "client
  closed request"). Otherwise slow requests whose caller gave up would vanish
  from the latency metrics.
- **Payment timing from both sides.** `payment_client_request_duration_seconds`
  is the payment call as the bookstore experienced it. Compare it with the
  payment service's own `http_request_duration_seconds` to see time lost
  between the two services.

## Logs

Everything is logged as one JSON object per line on stdout (pino), ready for
`docker logs` and CloudWatch. There is no `console.log` anywhere.

```json
{"level":"info","time":"2026-12-07T03:29:40.058Z","service":"bookstore","trace_id":"cf92d3889f2833e7ee7a177d0ddd32f9","span_id":"5704373d2a1b48a1","trace_flags":"01","outcome":"approved","durationMs":119,"paymentId":"42bbaacf-…","amount":89,"bookId":9,"quantity":1,"msg":"payment call"}
{"level":"info","time":"2026-12-07T03:29:40.071Z","service":"bookstore","reqId":1,"trace_id":"cf92d3889f2833e7ee7a177d0ddd32f9","span_id":"a8aa5c1ea34d677a","trace_flags":"01","method":"POST","route":"/orders","status":201,"durationMs":170,"msg":"request completed"}
```

- **With tracing on**, every line written while handling a request has
  `trace_id`, `span_id` and `trace_flags` (added by the pino instrumentation).
  The payment service's lines for the same order have the **same `trace_id`**,
  which is what lets Grafana jump from a trace in Jaeger to its logs in Loki.
  With tracing off, those three fields are simply absent.

- **Every request** gets one line with `method`, `route` (the pattern),
  `status` and `durationMs`. The level is `error` for 5xx, `warn` for 4xx and
  `info` otherwise. Requests to the metrics port (Prometheus scrapes) aren't logged.
- **Startup** logs one line per listener: `app listening on 3000` and
  `metrics listening on 9464`. If either can't start, a `fatal` line is logged
  and the process exits with code 1.
- **Every payment call** gets a `"msg":"payment call"` line with `outcome`
  and `durationMs`. Failures are logged at `warn`, with a `reason`.
- **Unexpected errors** (500s) get an `"msg":"unexpected error"` line at
  `error`, with `err.type`, `err.message` and `err.stack`.
- **Tests** set `LOG_LEVEL=silent`.

## Tracing

OpenTelemetry, set up in `src/tracing.js`. Spans go to Jaeger (or any OTLP
receiver) over **OTLP/HTTP**.

**Why `--require`.** Instrumentation patches `http`, `express` and `pino` as
they are `require()`d. A module loaded before that stays unpatched, so
`tracing.js` is preloaded with `node --require ./src/tracing.js src/server.js`
(in `npm start`, `npm run dev` and the Dockerfile `CMD`). Running
`node src/server.js` directly would give broken traces (no route names, no
`trace_id` in logs).

**On/off.** Tracing is on only when `OTEL_EXPORTER_OTLP_ENDPOINT` is set.
Without it the SDK is never loaded: no export attempts, no error spam. That's
how the tests and a plain local run work without Jaeger. Only traces are
exported: metrics stay with prom-client (same names, labels, buckets and port
as before) and logs stay on stdout.

**One order's trace** (from the docker compose smoke test):

```
[bookstore] POST /orders (SERVER)                 http.response.status_code=201
  [bookstore] request handler - /orders            (express)
    [bookstore] store.findBook (CLIENT)            db.system=sqlite db.operation.name=findBook
    [bookstore] payment.charge                     payment.outcome=approved
      [bookstore] POST (CLIENT)                    fetch, sends traceparent
        [payment-service] POST /payments (SERVER)  same trace id
          [payment-service] request handler
            [payment-service] payment.process      payment.outcome=approved
    [bookstore] store.createOrder (CLIENT)         db.operation.name=createOrder (the whole transaction)
```

The browser sends no `traceparent`, so the bookstore's server span is the
root. The bookstore's `fetch` sends a W3C `traceparent` header, and the payment
service continues the same trace from it.

**What's instrumented, and what isn't:**

| | |
| --- | --- |
| `http` | a SERVER span per incoming request |
| `express` | route names and `http.route`; middleware and router layers are skipped (six spans of `jsonParser`, `serveStatic`, ... per request would be noise) |
| `undici` | Node 22's `fetch`: a CLIENT span plus the `traceparent` header |
| `pino` | `trace_id`/`span_id` in every log line (log *sending* is off) |
| manual: `store.js` | one CLIENT span per store call (`store.listBooks`, `findBook`, `createOrder`, `listOrders`, `findOrder`) with `db.system=sqlite`, `db.operation.name`, `db.collection.name`. A failure, such as the 409 when stock runs out inside the transaction, records the exception and sets ERROR status. |
| manual: `paymentClient.js` | `payment.charge` with `payment.outcome` = `approved` / `error` / `timeout` / `unreachable` (the same values as the metric's label). Anything but approved is ERROR, with the exception recorded. |
| manual: `errorHandler.js` | records an unexpected exception on the request's span (the 500 itself is already marked ERROR) |
| not traced: `fs`, `dns`, `net` | noise. better-sqlite3 is native, so `fs` spans wouldn't show queries, only module loading and static files; `dns`/`net` add 2-3 spans per fetch that the fetch span already covers |
| not traced: the metrics port and `GET /health` | Prometheus scrapes (every ~15 s), deploy smoke tests and health checks would flood Jaeger |

**Errors.** Server spans with a 5xx status are ERROR, so payment failures
(502/503/504) and bugs (500) show up red in Jaeger. 4xx responses are not
errors on the server span.

**If the caller hangs up** before we answer, the server span records
`http.response.status_code=499`, the same as the metrics and logs. Without
this it would show Node's default 200.

**The payment-timeout case** (`PAYMENT_DELAY_MS=3000`, bookstore timeout
2000 ms) in one trace:

```
[bookstore] POST /orders                      0 -> 2016 ms  ERROR  504
  [bookstore] payment.charge                  5 -> 2011 ms  ERROR  payment.outcome=timeout
    [bookstore] POST (fetch)                 10 -> 2008 ms  ERROR  "aborted due to timeout"
      [payment-service] POST /payments       28 -> 2017 ms         499 (bookstore hung up)
        [payment-service] payment.process    79 -> 3089 ms         payment.outcome=approved payment.caller_disconnected=true
```

The payment is approved about 1 s after the bookstore returned 504. The
customer is charged, but no order exists.

**Shutdown.** On SIGINT/SIGTERM, `server.js` closes both listeners, closes the
database, then flushes the remaining spans (`shutdownTracing()`, at most 3 s,
so `docker stop` never hits its 10 s kill). A crash flushes too before exiting.

**Querying Jaeger.** Jaeger v2 (2.23) serves the API at `/api/v3/...` (OTLP
JSON). The old `/api/traces` endpoint returns 404. For example:
`http://localhost:16686/api/v3/traces/<trace_id>`, or
`/api/v3/traces?query.service_name=bookstore&query.start_time_min=<RFC3339>&query.start_time_max=<RFC3339>`.

## Frontend

The frontend lives in `public/` and is served by `express.static`, so opening
`http://localhost:3000/` loads it. It is plain HTML, CSS and vanilla JavaScript:
no framework, no bundler, no build step and no extra npm packages. Because the
page and the API share an origin, there is no CORS setup.

What the page does:

- **API status.** A badge in the header calls `GET /health` and shows "API ok"
  in green, or "API unreachable" in red.
- **Book list.** Calls `GET /books` and shows each book's title, author, price
  and current stock in a grid that wraps to as many rows as needed (the page
  scrolls; the order panel stays in view on wide screens). Low stock (2 or
  fewer) is shown in amber and sold-out books in red, with a disabled
  "Sold out" button instead of "Select".
- **Covers.** Each card tries `public/covers/<id>.jpg`. Only books 1-5 have
  one. For the others the image removes itself on load error and a generated
  cover shows instead (title and author on a color picked from the book id).
  Add `covers/<id>.jpg` to give a book a real cover.
- **Order form.** Pick a book, enter a quantity and submit. The page sends
  `POST /orders` and shows either the created order (order number, book,
  quantity, unit price, total, time) or the API's error message with its
  status code (400, 404, 409, or 502/503/504 when the payment service fails,
  shown as "Something went wrong on our end. Your order was not placed.").
- **Stock refresh.** After a successful order the page fetches `GET /books`
  again, so the list and the dropdown show the new stock. Counts that changed
  briefly pulse. The **Refresh** button reloads health and books by hand.

The page validates nothing itself; the API is the single source of truth. To
demo the error cases, order more copies than are in stock (409), order the
sold-out book (409), or clear the quantity field (400). For 502/504, turn up
the payment service's fault settings (see `../payment-service/README.md`).

Layout: two columns on a laptop (books on the left, order form on the right),
stacked on a phone. It follows the system light or dark mode.

### How the page calls the API

All requests go through one helper in `public/app.js`:

```js
async function api(path, options = {}) {
  const res = await fetch(path, {
    ...options,
    headers: { 'Content-Type': 'application/json', ...options.headers },
  });
  const body = await res.json().catch(() => null);
  if (!res.ok) {
    const err = new Error((body && body.error) || `Request failed (${res.status})`);
    err.status = res.status;
    throw err;
  }
  return body;
}
```

Paths are relative (`/health`, `/books`, `/orders`), so the browser sends them
to whichever host served the page. Any non-2xx response becomes a thrown
`Error` that carries the API's `error` message and the HTTP status, which the
order form displays.

## Tests

`npm test` runs every `tests/**/*.test.js` with Node's built-in test runner
(`node:test`), so there are no test dependencies. Each test file sets
`DB_PATH=:memory:` and `LOG_LEVEL=silent` before it loads `src/app.js`, and
every test gets its own freshly seeded in-memory database. Tests never create
a database file, never start `server.js`, and never need the payment service.

- **app.test.js:** `GET /` serves the HTML page, `/health`, `/books`,
  `/books/:id` (including 404), `/orders/:id` (including 404), `POST /orders`
  for 201, 400, 404 and 409, and the exact seed list. A fake payment
  client that always approves is injected with `createApp({ paymentClient })`.
  Also the metrics split: `GET /metrics` on the main app is a 404, and the
  metrics app (`createMetricsApp(app.locals.metricsRegistry)` on its own random
  port) serves metrics, 404s every other path, shows the main app's requests,
  and doesn't count its own.
- **orders-payment.test.js:** fake clients for approved, 5xx → 502,
  unreachable → 503 and timeout → 504. Checks that a failed payment leaves
  stock and orders unchanged, and that an invalid or out-of-stock order never
  calls the payment service.
- **paymentClient.test.js:** the real client against a tiny stand-in HTTP
  server on `127.0.0.1`. Checks each outcome and the
  `payment_client_request_duration_seconds` metric.
- **store-seed.test.js:** the seed itself (14 books, total stock in range),
  seeding twice (no duplicates, a lowered stock is kept, orders untouched), and
  an old database with only books 1-5 getting books 6-14. Uses a temporary
  database file, since that has to outlive one store.
- **tracing.test.js:** tracing on, with an in-memory span exporter instead of
  Jaeger. An order gives a server span with `store.*` db spans under it. It
  also checks that `payment.charge` has `payment.outcome`, that the stand-in
  payment server receives a `traceparent` with the same trace id, and that
  failures are ERROR spans (payment error → 502, an unexpected 500 with its
  exception, the 409 in the transaction). Finally, `GET /health` isn't traced.

All other test files run with tracing **off** (no `OTEL_EXPORTER_OTLP_ENDPOINT`).

## What the pipeline and deploy will need

The Jenkinsfile and `scripts/deploy.sh` haven't been changed yet. Until they
are, a deployed bookstore has no payment service to call, so **every order
would return 503**. Update them before (or together with) merging this.

1. **A second image.** Build and push `payment-service/` as its own image
   (e.g. `<registry>/payment-service:<git sha>`), alongside the bookstore image.
   Its tests run with `npm ci && npm test` inside `payment-service/`, just like `app/`.
2. **A shared Docker network on the EC2 host.** Create it once, e.g.
   `docker network create bookstore-net`, and start both containers with
   `--network bookstore-net`. On a user-defined network, containers find each
   other by container name.
3. **The payment container.** Name it `payment-service` and publish **only**
   its metrics port: `-p 9465:9464`. Do **not** publish 4000; only the
   bookstore talks to it, over the shared network. Start it *before* the
   bookstore. Fault settings (`PAYMENT_DELAY_MS`, `PAYMENT_DELAY_JITTER_MS`,
   `PAYMENT_FAILURE_RATE`) default to 0, so pass nothing in normal deploys.
4. **The bookstore container.** Same as today (`-p 80:3000`,
   `-v bookstore_data:/app/data`), plus `-p 9464:9464` (metrics),
   `--network bookstore-net` and `-e PAYMENT_URL=http://payment-service:4000`.
   Optionally set `-e PAYMENT_TIMEOUT_MS=2000`.
5. **Ports and security group.** Both containers listen for metrics on 9464
   inside; the host can't bind 9464 twice, so the payment service's metrics
   go on host port 9465.

   | Host port | Container | Serves | Reachable from |
   | --------- | --------- | ------ | -------------- |
   | 80 | bookstore:3000 | public app, `/health` | everyone (as today) |
   | 9464 | bookstore:9464 | bookstore `/metrics` | monitoring server only |
   | 9465 | payment-service:9464 | payment `/metrics` | monitoring server only |
   | (none) | payment-service:4000 | `POST /payments` | not published; Docker network only |

   The app server's security group needs two new **inbound** rules:
   - TCP **9464**, source = the **monitoring server's security group** (not a CIDR, not `0.0.0.0/0`)
   - TCP **9465**, source = the **monitoring server's security group**

   Remove any inbound rule for 4000 if one exists. Prometheus then scrapes
   `<app-server-private-ip>:9464` (job bookstore) and `:9465` (job payment-service).
6. **Health checks.** `deploy.sh` can check `curl http://localhost/health` as
   today. It doesn't need to check the metrics port: if that port can't open,
   the container exits (code 1), so the smoke test fails anyway. For the payment service, run
   `docker exec payment-service node -e "fetch('http://localhost:4000/health').then(r=>process.exit(r.ok?0:1))"`.
   The slim image has no curl.

7. **Tracing (both containers).** The images already start with
   `--require ./src/tracing.js`, so the deploy only has to switch it on:
   - `-e OTEL_EXPORTER_OTLP_ENDPOINT=http://<monitoring-server-private-ip>:4318`
     on **both** the bookstore and the payment-service containers. Leave it
     out and tracing is simply off (the app still runs normally).
   - Optionally `-e OTEL_SERVICE_NAME=...` (defaults: `bookstore`, `payment-service`).
   - **Security group:** the monitoring server's security group needs an
     **inbound** rule for TCP **4318**, source = the **app server's security
     group**. If the app server's security group restricts outbound traffic,
     it also needs **outbound** TCP 4318 to the monitoring server's group.
     This is the opposite direction to metrics: Prometheus pulls metrics from
     the app server, but the apps push traces to the monitoring server.
   - **On the monitoring server**, Jaeger must listen on 4318 (OTLP HTTP)
     and keep its UI on 16686 private. Grafana's Jaeger data source uses
     16686, and its trace-to-logs link matches on `trace_id` in Loki.
   - Don't publish anything new on the app server; trace traffic only goes out.

**Non-root note.** The payment service image already runs as the `node` user.
The bookstore image still runs as root, because the existing `bookstore_data`
volume on the server holds root-owned files. To switch it to `USER node`,
first `chown -R node:node /app/data` in the Dockerfile, *and* fix ownership of
the existing volume once (e.g.
`docker run --rm -v bookstore_data:/data alpine chown -R 1000:1000 /data`).

## Notes

- Book 5 starts with zero stock, which makes it easy to show a 409 in a demo
  (pick it in the order form's book picker). Once you've sold out other books,
  delete `data/` to reset (with docker compose: `docker compose down -v`).
