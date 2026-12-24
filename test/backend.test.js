import test, { before, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import jwt from "jsonwebtoken";
import Stripe from "stripe";
import { ObjectId } from "mongodb";

process.env.MONGODB_URI ||= "mongodb://127.0.0.1:27017/greenbasket-tests";
process.env.JWT_SECRET = crypto.randomBytes(64).toString("hex");
process.env.STRIPE_SECRET_KEY = "sk_test_backend_tests";
process.env.STRIPE_WEBHOOK_SECRET = "whsec_backend_tests";
process.env.CLIENT_URL = "http://localhost:3000";

const { app, setDatabaseForTests, releaseOrderStock } = await import("../index.js");

const getPath = (object, path) => path.split(".").reduce((value, key) => value?.[key], object);
const setPath = (object, path, value) => {
  const parts = path.split(".");
  const last = parts.pop();
  const target = parts.reduce((value, key) => (value[key] ??= {}), object);
  target[last] = value;
};
const same = (left, right) => String(left) === String(right);
function matches(document, filter = {}) {
  return Object.entries(filter).every(([key, expected]) => {
    const actual = getPath(document, key);
    if (expected && typeof expected === "object" && !(expected instanceof ObjectId)) {
      if ("$ne" in expected && same(actual, expected.$ne)) return false;
      if ("$in" in expected && !expected.$in.some((item) => same(actual, item))) return false;
      if ("$gte" in expected && !(actual >= expected.$gte)) return false;
      return true;
    }
    return same(actual, expected);
  });
}

class MemoryDatabase {
  constructor(seed = {}) { this.data = structuredClone(seed); this.failReservationIds = new Set(); }
  collection(name) {
    const rows = this.data[name] ??= [];
    return {
      findOne: async (filter) => rows.find((row) => matches(row, filter)) || null,
      insertOne: async (document) => {
        const row = { ...document, _id: document._id || crypto.randomUUID() };
        rows.push(row);
        return { insertedId: row._id };
      },
      updateOne: async (filter, update, options = {}) => {
        if (name === "products" && Number(update.$inc?.stock) < 0 && this.failReservationIds.has(String(filter._id))) {
          this.failReservationIds.delete(String(filter._id));
          return { matchedCount: 0, modifiedCount: 0 };
        }
        let row = rows.find((item) => matches(item, filter));
        if (!row && options.upsert) {
          row = { ...filter };
          for (const [key, value] of Object.entries(update.$setOnInsert || {})) setPath(row, key, value);
          rows.push(row);
        }
        if (!row) return { matchedCount: 0, modifiedCount: 0 };
        let changed = false;
        for (const [key, value] of Object.entries(update.$set || {})) {
          if (!same(getPath(row, key), value)) changed = true;
          setPath(row, key, value);
        }
        for (const [key, value] of Object.entries(update.$inc || {})) {
          setPath(row, key, Number(getPath(row, key) || 0) + value);
          changed = true;
        }
        return { matchedCount: 1, modifiedCount: changed ? 1 : 0 };
      },
      updateMany: async (filter, update) => {
        const found = rows.filter((row) => matches(row, filter));
        for (const row of found) for (const [key, value] of Object.entries(update.$set || {})) setPath(row, key, value);
        return { matchedCount: found.length, modifiedCount: found.length };
      },
      bulkWrite: async (operations) => {
        for (const operation of operations) await this.collection(name).updateOne(operation.updateOne.filter, operation.updateOne.update);
        return { modifiedCount: operations.length };
      },
      deleteOne: async (filter) => {
        const index = rows.findIndex((row) => matches(row, filter));
        if (index < 0) return { deletedCount: 0 };
        rows.splice(index, 1);
        return { deletedCount: 1 };
      },
      find: (filter) => ({ toArray: async () => rows.filter((row) => matches(row, filter)) }),
    };
  }
}

let server;
let baseUrl;
before(async () => {
  server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});
afterEach(() => setDatabaseForTests(new MemoryDatabase()));
after(() => new Promise((resolve) => server.close(resolve)));

function token(user) {
  return jwt.sign({ sub: String(user._id), email: user.email, role: user.role, name: user.name }, process.env.JWT_SECRET);
}
async function request(path, { method = "GET", body, user } = {}) {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: { ...(body ? { "Content-Type": "application/json" } : {}), ...(user ? { Authorization: `Bearer ${token(user)}` } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { response, data: await response.json() };
}

test("public registration rejects admin and leaves managers pending", async () => {
  const database = new MemoryDatabase();
  setDatabaseForTests(database);
  const denied = await request("/api/auth/register", { method: "POST", body: { name: "Root", email: "root@example.test", password: "SecurePass1", role: "admin" } });
  assert.equal(denied.response.status, 400);
  const manager = await request("/api/auth/register", { method: "POST", body: { name: "Manager", email: "manager@example.test", password: "SecurePass1", role: "Store Manager" } });
  assert.equal(manager.response.status, 201);
  assert.equal(manager.data.user.role, "manager");
  assert.equal(manager.data.user.active, false);
});

test("manager cannot edit products outside the assigned store", async () => {
  const manager = { _id: "aaaaaaaaaaaaaaaaaaaaaaaa", role: "manager", active: true, storeId: "111111111111111111111111", email: "manager@example.test", name: "Manager" };
  const product = { _id: "bbbbbbbbbbbbbbbbbbbbbbbb", storeId: "222222222222222222222222", name: "Other store product" };
  setDatabaseForTests(new MemoryDatabase({ users: [manager], products: [product] }));
  const result = await request(`/api/products/${product._id}`, { method: "PATCH", user: manager, body: { name: "Hijacked" } });
  assert.equal(result.response.status, 403);
});

test("order totals use server prices and reserve stock", async () => {
  const customer = { _id: "aaaaaaaaaaaaaaaaaaaaaaaa", role: "customer", active: true, email: "buyer@example.test", name: "Buyer" };
  const product = { _id: "bbbbbbbbbbbbbbbbbbbbbbbb", name: "Apples", price: 10, originalPrice: 12, stock: 5, storeId: "cccccccccccccccccccccccc", storeName: "Demo Store", active: true };
  const database = new MemoryDatabase({ users: [customer], products: [product] });
  setDatabaseForTests(database);
  const result = await request("/api/orders", { method: "POST", user: customer, body: { items: [{ productId: product._id, quantity: 2, price: 0.01 }], deliveryAddress: { name: "Buyer", phone: "12345678", address: "Test address" } } });
  assert.equal(result.response.status, 201);
  assert.equal(result.data.totalAmount, 22.5);
  assert.equal(database.data.products[0].stock, 3);
});

test("order reservation rolls back earlier stock decrements after a race", async () => {
  const customer = { _id: "aaaaaaaaaaaaaaaaaaaaaaaa", role: "customer", active: true, email: "buyer@example.test", name: "Buyer" };
  const firstId = "bbbbbbbbbbbbbbbbbbbbbbbb";
  const secondId = "cccccccccccccccccccccccc";
  const database = new MemoryDatabase({
    users: [customer],
    products: [
      { _id: firstId, name: "Apples", price: 10, stock: 5, active: true },
      { _id: secondId, name: "Bread", price: 5, stock: 5, active: true },
    ],
  });
  database.failReservationIds.add(secondId);
  setDatabaseForTests(database);
  const result = await request("/api/orders", { method: "POST", user: customer, body: { items: [{ productId: firstId, quantity: 2 }, { productId: secondId, quantity: 2 }], deliveryAddress: { name: "Buyer", phone: "12345678", address: "Test address" } } });
  assert.equal(result.response.status, 409);
  assert.deepEqual(database.data.products.map((product) => product.stock), [5, 5]);
  assert.equal(database.data.orders?.length || 0, 0);
});

test("cart data stays scoped to the authenticated customer", async () => {
  const customer = { _id: "aaaaaaaaaaaaaaaaaaaaaaaa", role: "customer", active: true, email: "buyer@example.test", name: "Buyer" };
  setDatabaseForTests(new MemoryDatabase({ users: [customer], carts: [{ userId: customer._id, items: [{ productId: "private-item", quantity: 1 }] }, { userId: "another-customer", items: [{ productId: "other-item", quantity: 4 }] }] }));
  const result = await request("/api/cart", { user: customer });
  assert.equal(result.response.status, 200);
  assert.deepEqual(result.data.items, [{ productId: "private-item", quantity: 1 }]);
});

test("customer cancellation returns reserved stock exactly once", async () => {
  const customer = { _id: "aaaaaaaaaaaaaaaaaaaaaaaa", role: "customer", active: true, email: "buyer@example.test", name: "Buyer" };
  const productId = "bbbbbbbbbbbbbbbbbbbbbbbb";
  const order = { _id: "cccccccccccccccccccccccc", customerId: customer._id, orderStatus: "Pending", paymentStatus: "Unpaid", stockReleased: false, items: [{ productId, quantity: 2 }] };
  const database = new MemoryDatabase({ users: [customer], orders: [order], products: [{ _id: productId, stock: 1 }] });
  setDatabaseForTests(database);
  const first = await request(`/api/orders/${order._id}/status`, { method: "PATCH", user: customer, body: { orderStatus: "Cancelled" } });
  assert.equal(first.response.status, 200);
  assert.equal(database.data.products[0].stock, 3);
  const second = await request(`/api/orders/${order._id}/status`, { method: "PATCH", user: customer, body: { orderStatus: "Cancelled" } });
  assert.equal(second.response.status, 409);
  assert.equal(database.data.products[0].stock, 3);
});

test("Stripe webhook rejects unsigned requests and accepts a valid paid event", async () => {
  const orderId = "aaaaaaaaaaaaaaaaaaaaaaaa";
  const order = { _id: orderId, orderNumber: "GB-1", customerName: "Buyer", customerId: "bbbbbbbbbbbbbbbbbbbbbbbb", totalAmount: 12.5, paymentStatus: "Payment Pending", orderStatus: "Pending", stockReleased: false, items: [{ productId: "cccccccccccccccccccccccc", quantity: 1 }] };
  const database = new MemoryDatabase({ orders: [order], products: [{ _id: order.items[0].productId, stock: 4 }] });
  setDatabaseForTests(database);
  const payload = JSON.stringify({ id: "evt_test", object: "event", type: "checkout.session.completed", data: { object: { id: "cs_test_1", payment_status: "paid", amount_total: 1250, currency: "usd", payment_intent: "pi_test_1", metadata: { orderId } } } });
  const unsigned = await fetch(`${baseUrl}/api/payments/stripe/webhook`, { method: "POST", headers: { "Content-Type": "application/json" }, body: payload });
  assert.equal(unsigned.status, 400);
  const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);
  const signature = stripe.webhooks.generateTestHeaderString({ payload, secret: process.env.STRIPE_WEBHOOK_SECRET });
  const paid = await fetch(`${baseUrl}/api/payments/stripe/webhook`, { method: "POST", headers: { "Content-Type": "application/json", "stripe-signature": signature }, body: payload });
  assert.equal(paid.status, 200);
  assert.equal(database.data.orders[0].paymentStatus, "Paid");
  assert.equal(database.data.transactions[0].paymentStatus, "Paid");
  assert.equal(database.data.products[0].stock, 4);
});

test("stock release helper is idempotent", async () => {
  const orderId = "aaaaaaaaaaaaaaaaaaaaaaaa";
  const productId = "bbbbbbbbbbbbbbbbbbbbbbbb";
  const database = new MemoryDatabase({ orders: [{ _id: orderId, stockReleased: false, items: [{ productId, quantity: 3 }] }], products: [{ _id: productId, stock: 2 }] });
  setDatabaseForTests(database);
  assert.equal(await releaseOrderStock(orderId), true);
  assert.equal(await releaseOrderStock(orderId), false);
  assert.equal(database.data.products[0].stock, 5);
});
