// Seeding (store.js seedMissingBooks): every start inserts the seed books whose
// id is missing, and never changes existing books or orders.
// These tests need a database FILE that outlives one store, so each one gets a
// temporary directory (an in-memory database disappears when the store closes).
process.env.LOG_LEVEL = 'silent';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const { createStore, SEED_BOOKS } = require('../src/store');

let dir;
let dbPath;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bookstore-seed-'));
  dbPath = path.join(dir, 'bookstore.db');
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

test('the seed has 14 books, ids 1-14, and enough stock for 50-100 orders', () => {
  assert.deepEqual(SEED_BOOKS.map((b) => b.id), Array.from({ length: 14 }, (_, i) => i + 1));
  const total = SEED_BOOKS.reduce((sum, b) => sum + b.stock, 0);
  assert.ok(total >= 60 && total <= 100, `total stock ${total}`);
  for (const book of SEED_BOOKS.slice(5)) assert.ok(book.stock >= 5 && book.stock <= 15, book.title);
});

test('seeding twice adds no duplicates and keeps a lowered stock and the orders as they are', () => {
  const first = createStore({ dbPath });
  const order = first.createOrder(first.findBook(1), 2); // stock 5 -> 3
  first.close();

  const second = createStore({ dbPath }); // seeds again on start
  try {
    const books = second.listBooks();
    assert.equal(books.length, SEED_BOOKS.length);
    assert.equal(new Set(books.map((b) => b.id)).size, books.length, 'no duplicate ids');
    assert.equal(second.findBook(1).stock, 3, 'the lowered stock is kept, not reset to 5');
    assert.deepEqual(second.listOrders(), [order]);
  } finally {
    second.close();
  }
});

test('a database from before the new books (only ids 1-5) gets ids 6-14, and its own rows stay untouched', () => {
  // Build the "old Docker volume": books 1-5 only, with a stock and a price
  // that differ from the seed. Raw SQL here is test setup only; the app
  // itself still only touches the database through store.js.
  createStore({ dbPath }).close();
  const raw = new Database(dbPath);
  raw.exec('DELETE FROM books WHERE id > 5; UPDATE books SET stock = 1, price = 40 WHERE id = 1;');
  raw.close();

  const store = createStore({ dbPath });
  try {
    const books = store.listBooks();
    assert.deepEqual(books.map((b) => b.id), SEED_BOOKS.map((b) => b.id));
    assert.deepEqual(
      [store.findBook(1).stock, store.findBook(1).price],
      [1, 40],
      'existing book keeps its stock and price'
    );
    assert.deepEqual(books.slice(5), SEED_BOOKS.slice(5), 'new books arrive with their seed values');
  } finally {
    store.close();
  }
});
