// SQLite data store. This is the only module that touches the database.
// Route handlers use: listBooks, findBook, createOrder, listOrders, findOrder.
//
// Tracing: each of those five methods runs inside a span (see dbSpan below),
// so a trace shows how long the database took and which call failed.
// better-sqlite3 has no OpenTelemetry instrumentation, so the spans are made
// by hand here. With tracing off, @opentelemetry/api is a no-op.

const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');
const { trace, SpanKind, SpanStatusCode } = require('@opentelemetry/api');
const { loadConfig } = require('./config');

const tracer = trace.getTracer('bookstore.store');

const SEED_BOOKS = [
  { id: 1, title: 'The Pragmatic Programmer', author: 'Andrew Hunt & David Thomas', price: 42.5, stock: 5 },
  { id: 2, title: 'Clean Code', author: 'Robert C. Martin', price: 37.99, stock: 3 },
  { id: 3, title: 'Eloquent JavaScript', author: 'Marijn Haverbeke', price: 29.0, stock: 8 },
  { id: 4, title: 'Designing Data-Intensive Applications', author: 'Martin Kleppmann', price: 54.0, stock: 2 },
  { id: 5, title: 'Things Fall Apart', author: 'Chinua Achebe', price: 14.25, stock: 0 },
  // Added later, so the shop can take 50-100 orders between restocks.
  // Ids 1-5 above must not change: tests rely on them (id 5 is the sold-out book).
  { id: 6, title: 'Refactoring', author: 'Martin Fowler', price: 47.99, stock: 8 },
  { id: 7, title: 'The Mythical Man-Month', author: 'Frederick P. Brooks Jr.', price: 32.5, stock: 6 },
  { id: 8, title: 'Code Complete', author: 'Steve McConnell', price: 44.95, stock: 7 },
  { id: 9, title: 'Introduction to Algorithms', author: 'Thomas H. Cormen et al.', price: 89.0, stock: 5 },
  { id: 10, title: 'Site Reliability Engineering', author: 'Betsy Beyer et al.', price: 39.99, stock: 6 },
  { id: 11, title: 'Half of a Yellow Sun', author: 'Chimamanda Ngozi Adichie', price: 16.99, stock: 9 },
  { id: 12, title: 'One Hundred Years of Solitude', author: 'Gabriel García Márquez', price: 18.0, stock: 7 },
  { id: 13, title: 'Nineteen Eighty-Four', author: 'George Orwell', price: 12.99, stock: 10 },
  { id: 14, title: 'Pride and Prejudice', author: 'Jane Austen', price: 9.99, stock: 8 },
];

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS books (
    id     INTEGER PRIMARY KEY,
    title  TEXT    NOT NULL,
    author TEXT    NOT NULL,
    price  REAL    NOT NULL CHECK (price >= 0),
    stock  INTEGER NOT NULL CHECK (stock >= 0)
  );

  CREATE TABLE IF NOT EXISTS orders (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    book_id    INTEGER NOT NULL REFERENCES books (id),
    title      TEXT    NOT NULL,
    quantity   INTEGER NOT NULL CHECK (quantity > 0),
    unit_price REAL    NOT NULL,
    total      REAL    NOT NULL,
    created_at TEXT    NOT NULL
  );
`;

function openDatabase(dbPath) {
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
  }
  const db = new Database(dbPath);
  db.pragma('foreign_keys = ON');
  if (dbPath !== ':memory:') db.pragma('journal_mode = WAL');
  db.exec(SCHEMA);
  return db;
}

// Runs on every start. Inserts each seed book whose id is MISSING, and nothing else.
// Why not "only seed an empty database" (as before): a database on an existing
// Docker volume already has books 1-5, so new seed books would never appear.
// Why INSERT OR IGNORE: an existing book is left exactly as it is. Its stock
// and price may have changed since seeding (orders lower the stock), and
// re-seeding must never undo that. Orders are never touched.
function seedMissingBooks(db) {
  const insert = db.prepare(
    'INSERT OR IGNORE INTO books (id, title, author, price, stock) VALUES (@id, @title, @author, @price, @stock)'
  );
  db.transaction(() => SEED_BOOKS.forEach((book) => insert.run(book)))();
}

// Runs fn(span) inside a span named after the store method, e.g. "store.findBook".
// CLIENT kind and the db.* attributes follow OpenTelemetry's database
// conventions, so Jaeger and Grafana show these as database calls.
// On an exception (e.g. the 409 when stock runs out in createOrder) the span
// records it and gets ERROR status; the error is then re-thrown unchanged.
function dbSpan(operation, collection, fn) {
  const span = tracer.startSpan(`store.${operation}`, {
    kind: SpanKind.CLIENT,
    attributes: {
      'db.system': 'sqlite', // older convention name, still used by many tools
      'db.system.name': 'sqlite', // current convention name
      'db.operation.name': operation,
      'db.collection.name': collection,
    },
  });
  try {
    const result = fn(span);
    if (Array.isArray(result)) span.setAttribute('db.response.returned_rows', result.length);
    return result;
  } catch (err) {
    span.recordException(err);
    span.setStatus({ code: SpanStatusCode.ERROR, message: err.message });
    throw err;
  } finally {
    span.end();
  }
}

// Map an orders row (snake_case) to the API shape (camelCase).
function toOrder(row) {
  return row && {
    id: row.id,
    bookId: row.book_id,
    title: row.title,
    quantity: row.quantity,
    unitPrice: row.unit_price,
    total: row.total,
    createdAt: row.created_at,
  };
}

function isId(value) {
  return Number.isInteger(value) && value > 0;
}

function createStore({ dbPath = loadConfig().dbPath } = {}) {
  const db = openDatabase(dbPath);
  seedMissingBooks(db);

  const stmt = {
    listBooks: db.prepare('SELECT id, title, author, price, stock FROM books ORDER BY id'),
    findBook: db.prepare('SELECT id, title, author, price, stock FROM books WHERE id = ?'),
    decrementStock: db.prepare('UPDATE books SET stock = stock - ? WHERE id = ? AND stock >= ?'),
    insertOrder: db.prepare(`
      INSERT INTO orders (book_id, title, quantity, unit_price, total, created_at)
      VALUES (@bookId, @title, @quantity, @unitPrice, @total, @createdAt)
    `),
    listOrders: db.prepare('SELECT * FROM orders ORDER BY id'),
    findOrder: db.prepare('SELECT * FROM orders WHERE id = ?'),
  };

  // Decrement stock and insert the order atomically: both happen or neither.
  // The "stock >= ?" guard means stock can never go negative, even if another
  // process changed it after the route checked availability.
  const placeOrder = db.transaction((book, quantity) => {
    const { changes } = stmt.decrementStock.run(quantity, book.id, quantity);
    if (changes === 0) {
      const err = new Error(`Not enough stock for "${book.title}"`);
      err.status = 409;
      throw err; // rolls back the transaction
    }
    const order = {
      bookId: book.id,
      title: book.title,
      quantity,
      unitPrice: book.price,
      total: Math.round(book.price * quantity * 100) / 100,
      createdAt: new Date().toISOString(),
    };
    const { lastInsertRowid } = stmt.insertOrder.run(order);
    return { id: Number(lastInsertRowid), ...order };
  });

  return {
    listBooks() {
      return dbSpan('listBooks', 'books', () => stmt.listBooks.all());
    },

    findBook(id) {
      return dbSpan('findBook', 'books', () => (isId(id) ? stmt.findBook.get(id) : undefined));
    },

    // Assumes input is already validated by the route.
    // One span for the whole transaction (stock update + order insert).
    createOrder(book, quantity) {
      return dbSpan('createOrder', 'orders', (span) => {
        span.setAttributes({ 'bookstore.book_id': book.id, 'bookstore.quantity': quantity });
        const order = placeOrder(book, quantity);
        span.setAttribute('bookstore.order_id', order.id);
        return order;
      });
    },

    listOrders() {
      return dbSpan('listOrders', 'orders', () => stmt.listOrders.all().map(toOrder));
    },

    findOrder(id) {
      return dbSpan('findOrder', 'orders', () => (isId(id) ? toOrder(stmt.findOrder.get(id)) : undefined));
    },

    close() {
      db.close();
    },
  };
}

module.exports = { createStore, SEED_BOOKS };
