import express from "express";
import cors from "cors";
import dotenv from "dotenv";
import jwt from "jsonwebtoken";
import crypto from "node:crypto";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { MongoClient, ObjectId } from "mongodb";
import Stripe from "stripe";

dotenv.config();

const app = express();
const port = process.env.PORT || 5000;
const allowedOrigins = (process.env.CLIENT_URL || "http://localhost:3000").split(",").map((value) => value.trim());
const stripe = process.env.STRIPE_SECRET_KEY ? new Stripe(process.env.STRIPE_SECRET_KEY) : null;
const stripeCurrency = String(process.env.STRIPE_CURRENCY || "usd").toLowerCase();
if (!process.env.MONGODB_URI) throw new Error("MONGODB_URI is required");
if (!process.env.JWT_SECRET || process.env.JWT_SECRET.length < 32) throw new Error("JWT_SECRET must be set to at least 32 characters");

// ---------- Database (lazy connection, works on Vercel and locally) ----------
let db;
let dbReady;
const mongoClient = new MongoClient(process.env.MONGODB_URI);

async function connectDatabase() {
  await mongoClient.connect();
  db = mongoClient.db(process.env.DB_NAME || "greenbasket");
  await Promise.all([
    db.collection("users").createIndex({ email: 1 }, { unique: true }),
    db.collection("products").createIndex({ name: "text", category: "text", description: "text" }),
    db.collection("stores").createIndex({ name: 1 }, { unique: true }),
  ]);
  console.log("Connected to MongoDB");
}

function ensureDatabase() {
  if (db) return Promise.resolve();
  dbReady ??= connectDatabase().catch((error) => {
    dbReady = undefined;
    throw error;
  });
  return dbReady;
}

app.use(cors({ origin: allowedOrigins, credentials: true }));
app.post("/api/payments/stripe/webhook", express.raw({ type: "application/json" }), async (req, res) => {
  try {
    await ensureDatabase();
  } catch {
    return res.status(500).send("Database unavailable");
  }
  if (!stripe || !process.env.STRIPE_WEBHOOK_SECRET) return res.status(503).send("Stripe is not configured");
  let event;
  try {
    event = stripe.webhooks.constructEvent(req.body, req.headers["stripe-signature"], process.env.STRIPE_WEBHOOK_SECRET);
  } catch (error) {
    return res.status(400).send(`Webhook Error: ${error.message}`);
  }
  if (["checkout.session.completed", "checkout.session.async_payment_succeeded"].includes(event.type)) {
    const session = event.data.object;
    if (session.payment_status !== "paid") return res.json({ received: true });
    const orderId = asObjectId(session.metadata?.orderId);
    if (!orderId) return res.status(400).send("Invalid order metadata");
    const order = await db.collection("orders").findOne({ _id: orderId });
    if (!order || Math.round(Number(session.amount_total)) !== Math.round(Number(order.totalAmount) * 100) || session.currency !== stripeCurrency) {
      return res.status(400).send("Payment does not match the order");
    }
    await db.collection("transactions").updateOne(
      { transactionId: session.id },
      { $set: { paymentStatus: "Paid", stripePaymentIntentId: session.payment_intent, updatedAt: new Date() }, $setOnInsert: { transactionId: session.id, orderId, orderNumber: order.orderNumber, customer: order.customerName, amount: order.totalAmount, currency: stripeCurrency, provider: "Stripe", createdAt: new Date() } },
      { upsert: true },
    );
    await db.collection("orders").updateOne({ _id: orderId, paymentStatus: { $ne: "Paid" } }, { $set: { paymentStatus: "Paid", orderStatus: "Confirmed", updatedAt: new Date() } });
    await db.collection("carts").deleteOne({ userId: order.customerId });
  } else if (["checkout.session.expired", "checkout.session.async_payment_failed"].includes(event.type)) {
    const session = event.data.object;
    const paymentStatus = event.type === "checkout.session.expired" ? "Cancelled" : "Failed";
    await db.collection("transactions").updateOne({ transactionId: session.id, paymentStatus: { $ne: "Paid" } }, { $set: { paymentStatus, updatedAt: new Date() } });
    const orderId = asObjectId(session.metadata?.orderId);
    if (orderId) {
      const failed = await db.collection("orders").updateOne({ _id: orderId, paymentStatus: { $ne: "Paid" } }, { $set: { paymentStatus, orderStatus: "Cancelled", updatedAt: new Date() } });
      if (failed.modifiedCount) await releaseOrderStock(orderId);
    }
  }
  res.json({ received: true });
});
app.use(express.json({ limit: "3mb" }));

// Make sure the database is connected before every normal request
app.use(async (_req, _res, next) => {
  try {
    await ensureDatabase();
    next();
  } catch (error) {
    next(error);
  }
});

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString("hex");
  const hash = crypto.scryptSync(password, salt, 64).toString("hex");
  return `${salt}:${hash}`;
}

function verifyPassword(password, stored) {
  const [salt, hash] = String(stored).split(":");
  if (!salt || !hash) return false;
  const candidate = crypto.scryptSync(password, salt, 64).toString("hex");
  return crypto.timingSafeEqual(Buffer.from(hash, "hex"), Buffer.from(candidate, "hex"));
}

function signToken(user) {
  return jwt.sign(
    { sub: String(user._id), email: user.email, role: user.role, name: user.name, storeId: user.storeId ? String(user.storeId) : "", storeName: user.storeName || "" },
    process.env.JWT_SECRET,
    { expiresIn: "7d" },
  );
}

function auth(requiredRoles) {
  return async (req, res, next) => {
    const header = req.headers.authorization;
    const token = header?.startsWith("Bearer ") ? header.slice(7) : null;
    if (!token) return res.status(401).json({ message: "Authentication required" });
    try {
      const claims = jwt.verify(token, process.env.JWT_SECRET);
      const userId = asObjectId(claims.sub);
      const user = userId ? await db.collection("users").findOne({ _id: userId }, { projection: { password: 0 } }) : null;
      if (!user || !user.active) return res.status(401).json({ message: "Account is unavailable" });
      req.user = { ...claims, role: user.role, name: user.name, storeId: user.storeId ? String(user.storeId) : "", storeName: user.storeName || "" };
      if (requiredRoles?.length && !requiredRoles.includes(req.user.role)) {
        return res.status(403).json({ message: "Insufficient permissions" });
      }
      next();
    } catch {
      res.status(401).json({ message: "Invalid or expired session" });
    }
  };
}

function asObjectId(value) {
  return ObjectId.isValid(value) ? new ObjectId(value) : null;
}

async function releaseOrderStock(orderId, storeId = null) {
  const order = await db.collection("orders").findOne({ _id: orderId });
  if (!order) return false;
  if (storeId) {
    const releaseKey = `storeStockReleased.${storeId}`;
    const released = await db.collection("orders").updateOne({ _id: orderId, [releaseKey]: { $ne: true } }, { $set: { [releaseKey]: true } });
    if (!released.modifiedCount) return false;
    const items = order.items.filter((item) => item.storeId === storeId);
    if (items.length) await db.collection("products").bulkWrite(items.map((item) => ({ updateOne: { filter: { _id: item.productId }, update: { $inc: { stock: item.quantity }, $set: { updatedAt: new Date() } } } })));
    return true;
  }
  const released = await db.collection("orders").updateOne({ _id: orderId, stockReleased: { $ne: true } }, { $set: { stockReleased: true } });
  if (!released.modifiedCount) return false;
  if (order.items.length) await db.collection("products").bulkWrite(order.items.map((item) => ({ updateOne: { filter: { _id: item.productId }, update: { $inc: { stock: item.quantity }, $set: { updatedAt: new Date() } } } })));
  return true;
}

app.get("/", (_req, res) => res.json({ name: "GreenBasket API", status: "ok" }));
app.get("/api/health", (_req, res) => res.json({ status: "ok" }));

app.post("/api/auth/register", async (req, res, next) => {
  try {
    const name = String(req.body.name || "").trim();
    const email = String(req.body.email || "").trim().toLowerCase();
    const password = String(req.body.password || "");
    const photoUrl = String(req.body.photoUrl || "").trim();
    const requestedRole = String(req.body.role || "customer").toLowerCase().replace(/[\s_-]+/g, "");
    const role = requestedRole === "manager" || requestedRole === "storemanager" ? "manager" : requestedRole === "customer" ? "customer" : null;
    if (!name || !email || !password || !role) return res.status(400).json({ message: "Name, valid email, password and a customer or manager role are required" });
    if (name.length > 100 || email.length > 254 || photoUrl.length > 2048 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ message: "Invalid registration details" });
    if (password.length < 6 || !/[A-Z]/.test(password) || !/[a-z]/.test(password)) {
      return res.status(400).json({ message: "Password must contain uppercase and lowercase letters and be at least 6 characters" });
    }
    if (await db.collection("users").findOne({ email: email.toLowerCase() })) {
      return res.status(409).json({ message: "An account with this email already exists" });
    }
    const user = {
      name: name.trim(),
      email: email.trim().toLowerCase(),
      password: hashPassword(password),
      role,
      photoUrl,
      active: role === "customer",
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    const result = await db.collection("users").insertOne(user);
    res.status(201).json({ message: role === "manager" ? "Manager account created and waiting for admin store assignment" : "Registration successful", user: { id: String(result.insertedId), name: user.name, email: user.email, role: user.role, active: user.active } });
  } catch (error) { next(error); }
});

app.post("/api/auth/login", async (req, res, next) => {
  try {
    const { email, password } = req.body;
    const user = await db.collection("users").findOne({ email: String(email || "").toLowerCase() });
    if (!user || !verifyPassword(String(password || ""), user.password)) {
      return res.status(401).json({ message: "Invalid email or password" });
    }
    if (!user.active) return res.status(403).json({ message: "Account is awaiting store assignment or has been deactivated" });
    res.json({
      token: signToken(user),
      user: { id: String(user._id), name: user.name, email: user.email, role: user.role, photoUrl: user.photoUrl || "" },
    });
  } catch (error) { next(error); }
});

app.post("/api/auth/forgot-password", async (req, res, next) => {
  try {
    const email = String(req.body.email || "").trim().toLowerCase();
    const user = await db.collection("users").findOne({ email });
    if (user) {
      const token = crypto.randomBytes(32).toString("hex");
      const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
      await db.collection("passwordResets").deleteMany({ userId: user._id });
      await db.collection("passwordResets").insertOne({ userId: user._id, tokenHash, expiresAt: new Date(Date.now() + 30 * 60 * 1000), createdAt: new Date() });

      const resetUrl = `${allowedOrigins[0]}/reset-password?token=${token}`;
      if (process.env.RESEND_API_KEY && process.env.RESEND_FROM) {
        await fetch("https://api.resend.com/emails", {
          method: "POST",
          headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, "Content-Type": "application/json" },
          body: JSON.stringify({ from: process.env.RESEND_FROM, to: [email], subject: "GreenBasket password reset", html: `<p>Reset your password: <a href="${resetUrl}">${resetUrl}</a></p><p>This link expires in 30 minutes.</p>` }),
        });
      } else if (process.env.NODE_ENV !== "production") {
        return res.json({ message: "If an account exists, reset instructions will be sent.", resetUrl });
      }
    }
    res.json({ message: "If an account exists, reset instructions will be sent." });
  } catch (error) { next(error); }
});

app.post("/api/auth/reset-password", async (req, res, next) => {
  try {
    const token = String(req.body.token || "");
    const password = String(req.body.password || "");
    if (!token || password.length < 6 || !/[A-Z]/.test(password) || !/[a-z]/.test(password)) {
      return res.status(400).json({ message: "A valid reset token and password with uppercase, lowercase and at least 6 characters are required" });
    }
    const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
    const reset = await db.collection("passwordResets").findOne({ tokenHash, expiresAt: { $gt: new Date() } });
    if (!reset) return res.status(400).json({ message: "Reset link is invalid or expired" });
    const salt = crypto.randomBytes(16).toString("hex");
    const hash = crypto.scryptSync(password, salt, 64).toString("hex");
    await db.collection("users").updateOne({ _id: reset.userId }, { $set: { password: `${salt}:${hash}`, updatedAt: new Date() } });
    await db.collection("passwordResets").deleteMany({ userId: reset.userId });
    res.json({ message: "Password updated successfully" });
  } catch (error) { next(error); }
});

app.post("/api/auth/google", async (req, res, next) => {
  try {
    const credential = String(req.body.credential || "");
    if (!credential) return res.status(400).json({ message: "Google credential is required" });

    const googleResponse = await fetch(`https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(credential)}`);
    if (!googleResponse.ok) return res.status(401).json({ message: "Invalid Google credential" });
    const profile = await googleResponse.json();
    const googleClientId = process.env.GOOGLE_CLIENT_ID || process.env.CLIENT_ID;
    const validIssuer = ["accounts.google.com", "https://accounts.google.com"].includes(profile.iss);
    const emailVerified = profile.email_verified === "true" || profile.email_verified === true;
    if (!googleClientId || profile.aud !== googleClientId || !validIssuer || !emailVerified || !profile.email) {
      return res.status(401).json({ message: "Google account could not be verified" });
    }

    const email = String(profile.email).toLowerCase();
    let user = await db.collection("users").findOne({ email });
    if (!user) {
      const result = await db.collection("users").insertOne({
        name: String(profile.name || email.split("@")[0]),
        email,
        password: hashPassword(crypto.randomBytes(24).toString("hex")),
        role: "customer",
        photoUrl: profile.picture || "",
        googleId: profile.sub,
        active: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      user = await db.collection("users").findOne({ _id: result.insertedId });
    } else {
      await db.collection("users").updateOne(
        { _id: user._id },
        { $set: { googleId: profile.sub, photoUrl: user.photoUrl || profile.picture || "", updatedAt: new Date() } },
      );
    }
    if (!user.active) return res.status(403).json({ message: "This account is inactive" });

    res.json({
      token: signToken(user),
      user: { id: String(user._id), name: user.name, email: user.email, role: user.role, photoUrl: user.photoUrl || profile.picture || "" },
    });
  } catch (error) { next(error); }
});

app.get("/api/auth/me", auth(), async (req, res, next) => {
  try {
    const id = asObjectId(req.user.sub);
    if (!id) return res.status(400).json({ message: "Invalid user" });
    const user = await db.collection("users").findOne({ _id: id }, { projection: { password: 0 } });
    if (!user) return res.status(404).json({ message: "User not found" });
    res.json({ id: String(user._id), name: user.name, email: user.email, role: user.role, photoUrl: user.photoUrl || "", phone: user.phone || "", address: user.address || "" });
  } catch (error) { next(error); }
});

app.patch("/api/auth/profile", auth(), async (req, res, next) => {
  try {
    const id = asObjectId(req.user.sub);
    if (!id) return res.status(400).json({ message: "Invalid user" });
    const update = {};
    for (const key of ["name", "photoUrl", "phone", "address"]) {
      if (req.body[key] !== undefined) {
        if (typeof req.body[key] !== "string" || req.body[key].length > 2048) return res.status(400).json({ message: `Invalid ${key}` });
        update[key] = req.body[key].trim();
      }
    }
    if (update.name !== undefined && !update.name) return res.status(400).json({ message: "Name cannot be empty" });
    update.updatedAt = new Date();
    const user = await db.collection("users").findOneAndUpdate(
      { _id: id },
      { $set: update },
      { returnDocument: "after", projection: { password: 0 } },
    );
    if (!user) return res.status(404).json({ message: "User not found" });
    res.json({
      message: "Profile updated",
      user: { id: String(user._id), name: user.name, email: user.email, role: user.role, photoUrl: user.photoUrl || "", phone: user.phone || "", address: user.address || "" },
    });
  } catch (error) { next(error); }
});

app.get("/api/products", async (req, res, next) => {
  try {
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(50, Math.max(1, Number(req.query.limit) || 12));
    const filter = {};
    if (req.query.category && req.query.category !== "All") filter.category = req.query.category;
    if (req.query.search) {
      const search = String(req.query.search).trim().slice(0, 100).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      filter.$or = [
        { name: { $regex: search, $options: "i" } },
        { storeName: { $regex: search, $options: "i" } },
        { category: { $regex: search, $options: "i" } },
      ];
    }
    if (req.query.featured === "true") filter.featured = true;
    if (req.query.discounted === "true") filter.$expr = { $gt: ["$originalPrice", "$price"] };
    const price = {};
    if (req.query.minPrice) price.$gte = Number(req.query.minPrice) || 0;
    if (req.query.maxPrice) price.$lte = Number(req.query.maxPrice) || 0;
    if (Object.keys(price).length) filter.price = price;
    if (req.query.inStock === "true") filter.stock = { $gt: 0 };
    const sort = { price_asc: { price: 1 }, price_desc: { price: -1 } }[req.query.sort] || { createdAt: -1 };
    const [items, total] = await Promise.all([
      db.collection("products").find(filter).sort(sort).skip((page - 1) * limit).limit(limit).toArray(),
      db.collection("products").countDocuments(filter),
    ]);
    res.json({ items, total, page, pages: Math.ceil(total / limit) });
  } catch (error) { next(error); }
});

app.get("/api/products/:id", async (req, res, next) => {
  try {
    const id = asObjectId(req.params.id);
    const product = id ? await db.collection("products").findOne({ _id: id }) : null;
    if (!product) return res.status(404).json({ message: "Product not found" });
    res.json(product);
  } catch (error) { next(error); }
});

app.post("/api/uploads/product-image", auth(["manager", "admin"]), async (req, res, next) => {
  try {
    const cloudName = process.env.CLOUDINARY_CLOUD_NAME;
    const apiKey = process.env.CLOUDINARY_API_KEY;
    const apiSecret = process.env.CLOUDINARY_API_SECRET;
    if (!cloudName || !apiKey || !apiSecret) return res.status(503).json({ message: "Product image uploads are not configured" });
    const match = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/.exec(String(req.body.imageData || ""));
    if (!match) return res.status(400).json({ message: "Provide a PNG, JPEG or WebP image" });
    const image = Buffer.from(match[2], "base64");
    if (!image.length || image.length > 1_500_000) return res.status(413).json({ message: "Image must be 1.5 MB or smaller" });
    const timestamp = Math.floor(Date.now() / 1000);
    const signature = crypto.createHash("sha1").update(`folder=greenbasket-products&timestamp=${timestamp}${apiSecret}`).digest("hex");
    const form = new FormData();
    form.set("file", new Blob([image], { type: match[1] }), "product-image");
    form.set("api_key", apiKey);
    form.set("timestamp", String(timestamp));
    form.set("folder", "greenbasket-products");
    form.set("signature", signature);
    const response = await fetch(`https://api.cloudinary.com/v1_1/${encodeURIComponent(cloudName)}/image/upload`, { method: "POST", body: form, signal: AbortSignal.timeout(20000) });
    if (!response.ok) return res.status(502).json({ message: "Image upload provider rejected the upload" });
    const uploaded = await response.json();
    res.status(201).json({ imageUrl: uploaded.secure_url, publicId: uploaded.public_id });
  } catch (error) { next(error); }
});

app.get("/api/manager/products", auth(["manager"]), async (req, res, next) => {
  try {
    if (!req.user.storeId) return res.status(403).json({ message: "This manager has no assigned store" });
    const items = await db.collection("products").find({ storeId: req.user.storeId }).sort({ createdAt: -1 }).toArray();
    res.json({ items });
  } catch (error) { next(error); }
});

app.post("/api/products", auth(["manager", "admin"]), async (req, res, next) => {
  try {
    const body = req.body;
    if (req.user.role === "manager" && !req.user.storeId) return res.status(403).json({ message: "This manager has no assigned store" });
    const name = String(body.name || "").trim();
    const category = String(body.category || "").trim();
    const price = Number(body.price);
    const originalPrice = Number(body.originalPrice ?? body.price);
    const stock = Number(body.stock ?? 0);
    if (!name || !category || !Number.isFinite(price) || price <= 0 || !Number.isFinite(originalPrice) || originalPrice < price || !Number.isInteger(stock) || stock < 0) return res.status(400).json({ message: "Valid name, category, price, regular price and non-negative stock are required" });
    const storeId = req.user.role === "manager" ? asObjectId(req.user.storeId) : asObjectId(body.storeId);
    const store = storeId ? await db.collection("stores").findOne({ _id: storeId, active: { $ne: false } }) : null;
    if (!store) return res.status(400).json({ message: "Select an active store" });
    const product = {
      name, category, description: String(body.description || "").trim(), unit: String(body.unit || "unit").trim(),
      price,
      originalPrice,
      stock,
      storeId: String(store._id),
      managerId: req.user.sub,
      storeName: store.name,
      imageUrl: body.imageUrl || body.image || "",
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    const result = await db.collection("products").insertOne(product);
    res.status(201).json({ ...product, _id: result.insertedId });
  } catch (error) { next(error); }
});

app.patch("/api/products/:id", auth(["manager", "admin"]), async (req, res, next) => {
  try {
    const id = asObjectId(req.params.id);
    if (!id) return res.status(400).json({ message: "Invalid product id" });
    const product = await db.collection("products").findOne({ _id: id });
    if (!product) return res.status(404).json({ message: "Product not found" });
    if (req.user.role === "manager" && product.storeId !== req.user.storeId) return res.status(403).json({ message: "This product belongs to another store" });
    const update = {};
    for (const key of ["name", "category", "description", "unit", "imageUrl", "featured", "active"]) if (req.body[key] !== undefined) update[key] = req.body[key];
    for (const key of ["price", "originalPrice", "stock"]) {
      if (req.body[key] !== undefined) {
        const value = Number(req.body[key]);
        if (!Number.isFinite(value) || value < 0 || (key === "stock" && !Number.isInteger(value))) return res.status(400).json({ message: `Invalid ${key}` });
        update[key] = value;
      }
    }
    if ((update.price ?? product.price) > (update.originalPrice ?? product.originalPrice ?? update.price ?? product.price)) return res.status(400).json({ message: "Regular price must be at least the selling price" });
    if (req.user.role === "admin" && req.body.storeId !== undefined) {
      const storeId = asObjectId(req.body.storeId);
      const store = storeId ? await db.collection("stores").findOne({ _id: storeId }) : null;
      if (!store) return res.status(400).json({ message: "Invalid store" });
      update.storeId = String(store._id);
      update.storeName = store.name;
    }
    update.updatedAt = new Date();
    await db.collection("products").updateOne({ _id: id }, { $set: update });
    res.json({ message: "Product updated" });
  } catch (error) { next(error); }
});

app.delete("/api/products/:id", auth(["manager", "admin"]), async (req, res, next) => {
  try {
    const id = asObjectId(req.params.id);
    if (!id) return res.status(400).json({ message: "Invalid product id" });
    const product = await db.collection("products").findOne({ _id: id });
    if (!product) return res.status(404).json({ message: "Product not found" });
    if (req.user.role === "manager" && product.storeId !== req.user.storeId) return res.status(403).json({ message: "This product belongs to another store" });
    await db.collection("products").deleteOne({ _id: id });
    res.json({ message: "Product deleted" });
  } catch (error) { next(error); }
});

app.get("/api/cart", auth(["customer", "admin", "manager"]), async (req, res, next) => {
  try {
    const cart = await db.collection("carts").findOne({ userId: req.user.sub });
    res.json({ items: cart?.items || [] });
  } catch (error) { next(error); }
});

app.put("/api/cart", auth(["customer", "admin", "manager"]), async (req, res, next) => {
  try {
    await db.collection("carts").updateOne(
      { userId: req.user.sub },
      { $set: { items: Array.isArray(req.body.items) ? req.body.items : [], updatedAt: new Date() } },
      { upsert: true },
    );
    res.json({ message: "Cart updated" });
  } catch (error) { next(error); }
});

app.post("/api/orders", auth(["customer", "admin"]), async (req, res, next) => {
  try {
    const { items, deliveryAddress, paymentMethod = "Cash on Delivery" } = req.body;
    if (!Array.isArray(items) || items.length === 0) return res.status(400).json({ message: "Cart is empty" });
    if (!deliveryAddress || typeof deliveryAddress !== "object" || !String(deliveryAddress.name || "").trim() || !String(deliveryAddress.phone || "").trim() || !String(deliveryAddress.address || "").trim()) return res.status(400).json({ message: "Customer name, contact number and delivery address are required" });
    if (!["Cash on Delivery", "Stripe"].includes(paymentMethod)) return res.status(400).json({ message: "Unsupported payment method" });
    const quantities = new Map();
    for (const item of items) {
      const id = asObjectId(item?.productId);
      const quantity = Number(item?.quantity);
      if (!id || !Number.isInteger(quantity) || quantity < 1 || quantity > 100) return res.status(400).json({ message: "Each cart item needs a valid product and quantity from 1 to 100" });
      quantities.set(String(id), (quantities.get(String(id)) || 0) + quantity);
    }
    if (quantities.size > 50) return res.status(400).json({ message: "Orders may contain up to 50 different products" });
    const productIds = [...quantities.keys()].map((id) => new ObjectId(id));
    const products = await db.collection("products").find({ _id: { $in: productIds } }).toArray();
    if (products.length !== productIds.length) return res.status(400).json({ message: "One or more products are unavailable" });
    const productMap = new Map(products.map((product) => [String(product._id), product]));
    const orderItems = [...quantities.entries()].map(([productId, quantity]) => {
      const product = productMap.get(productId);
      if (product.active === false || Number(product.stock) < quantity) throw Object.assign(new Error(`Insufficient stock for ${product.name}`), { status: 409 });
      return { productId: product._id, storeId: product.storeId || "", name: product.name, storeName: product.storeName, unit: product.unit, price: product.price, quantity, lineTotal: product.price * quantity };
    });
    const subtotal = orderItems.reduce((sum, item) => sum + item.lineTotal, 0);
    const order = {
      orderNumber: `GB-${Date.now().toString().slice(-8)}`,
      customerId: req.user.sub,
      customerName: req.user.name,
      items: orderItems,
      deliveryAddress: { name: String(deliveryAddress.name).trim(), phone: String(deliveryAddress.phone).trim(), address: String(deliveryAddress.address).trim(), city: String(deliveryAddress.city || "").trim() },
      subtotal,
      deliveryCharge: 2.5,
      totalAmount: subtotal + 2.5,
      paymentMethod,
      paymentStatus: "Unpaid",
      orderStatus: "Pending",
      stockReleased: false,
      storeStatuses: Object.fromEntries([...new Set(orderItems.map((item) => item.storeId).filter(Boolean))].map((storeId) => [storeId, "Pending"])),
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    const reserved = [];
    try {
      for (const item of orderItems) {
        const updated = await db.collection("products").updateOne({ _id: item.productId, stock: { $gte: item.quantity }, active: { $ne: false } }, { $inc: { stock: -item.quantity }, $set: { updatedAt: new Date() } });
        if (!updated.modifiedCount) throw Object.assign(new Error(`Insufficient stock for ${item.name}`), { status: 409 });
        reserved.push(item);
      }
      const result = await db.collection("orders").insertOne(order);
      order._id = result.insertedId;
      if (paymentMethod === "Cash on Delivery") {
        const now = new Date();
        await db.collection("transactions").insertOne({ transactionId: `COD-${order.orderNumber}`, orderId: result.insertedId, orderNumber: order.orderNumber, customer: req.user.name, amount: order.totalAmount, currency: stripeCurrency, paymentStatus: "Unpaid", provider: "Cash on Delivery", createdAt: now, updatedAt: now });
      }
    } catch (error) {
      if (order._id) await db.collection("orders").deleteOne({ _id: order._id });
      if (reserved.length) await db.collection("products").bulkWrite(reserved.map((item) => ({ updateOne: { filter: { _id: item.productId }, update: { $inc: { stock: item.quantity } } } })));
      throw error;
    }
    if (paymentMethod === "Cash on Delivery") {
      await db.collection("carts").deleteOne({ userId: req.user.sub });
    }
    res.status(201).json(order);
  } catch (error) { next(error); }
});

app.get("/api/orders", auth(["customer", "manager", "admin"]), async (req, res, next) => {
  try {
    const filter = {};
    if (req.user.role === "customer") filter.customerId = req.user.sub;
    if (req.user.role === "manager") filter["items.storeId"] = req.user.storeId || "";
    let orders = await db.collection("orders").find(filter).sort({ createdAt: -1 }).toArray();
    if (req.user.role === "manager") orders = orders.map((order) => ({ ...order, orderStatus: order.storeStatuses?.[req.user.storeId] || order.orderStatus, items: order.items.filter((item) => item.storeId === req.user.storeId) }));
    res.json({ items: orders });
  } catch (error) { next(error); }
});

app.patch("/api/orders/:id/status", auth(["manager", "admin", "customer"]), async (req, res, next) => {
  try {
    const id = asObjectId(req.params.id);
    if (!id) return res.status(400).json({ message: "Invalid order id" });
    const allowed = ["Pending", "Confirmed", "Processing", "Ready for Delivery", "Out for Delivery", "Delivered", "Cancelled"];
    if (!allowed.includes(req.body.orderStatus)) return res.status(400).json({ message: "Invalid order status" });
    const order = await db.collection("orders").findOne({ _id: id });
    if (!order) return res.status(404).json({ message: "Order not found" });
    if (req.body.orderStatus === "Cancelled" && order.paymentStatus === "Paid") return res.status(409).json({ message: "Paid orders require a refund workflow before cancellation" });
    if (req.user.role === "customer" && (order.customerId !== req.user.sub || req.body.orderStatus !== "Cancelled")) {
      return res.status(403).json({ message: "Customers may only cancel their own orders" });
    }
    if (req.user.role === "manager") {
      if (!req.user.storeId || !order.items.some((item) => item.storeId === req.user.storeId)) return res.status(403).json({ message: "This order does not belong to your store" });
      if (!["Confirmed", "Processing", "Ready for Delivery", "Out for Delivery", "Delivered", "Cancelled"].includes(req.body.orderStatus)) return res.status(400).json({ message: "Invalid manager order status" });
      const statusKey = `storeStatuses.${req.user.storeId}`;
      if (order.storeStatuses?.[req.user.storeId] === "Cancelled") return res.status(409).json({ message: "Cancelled store orders cannot be reopened" });
      const updated = await db.collection("orders").updateOne({ _id: id, [statusKey]: { $ne: "Cancelled" } }, { $set: { [statusKey]: req.body.orderStatus, orderStatus: req.body.orderStatus, updatedAt: new Date() } });
      if (!updated.modifiedCount) return res.status(409).json({ message: "Store order status changed; refresh and try again" });
      if (req.body.orderStatus === "Cancelled") await releaseOrderStock(id, req.user.storeId);
      return res.json({ message: "Store order status updated", orderStatus: req.body.orderStatus });
    }
    if (req.user.role === "customer") {
      if (order.orderStatus !== "Pending" || !["Unpaid", "Failed", "Cancelled", "Payment Pending"].includes(order.paymentStatus)) return res.status(409).json({ message: "This order cannot be cancelled" });
      if (order.paymentStatus === "Payment Pending") {
        const payment = await db.collection("transactions").findOne({ orderId: id, provider: "Stripe" });
        if (!stripe || !payment) return res.status(409).json({ message: "Payment is still processing" });
        try {
          await stripe.checkout.sessions.expire(payment.transactionId);
        } catch {
          return res.status(409).json({ message: "Payment session can no longer be cancelled" });
        }
      }
      // The Stripe "expired" webhook may already have cancelled the order, so "Cancelled" is accepted too.
      const updated = await db.collection("orders").updateOne({ _id: id, customerId: req.user.sub, orderStatus: { $in: ["Pending", "Cancelled"] }, paymentStatus: { $in: ["Unpaid", "Failed", "Cancelled", "Payment Pending"] } }, { $set: { orderStatus: "Cancelled", paymentStatus: "Cancelled", updatedAt: new Date() } });
      if (!updated.matchedCount && !updated.modifiedCount) return res.status(409).json({ message: "Order status changed; refresh and try again" });
      await releaseOrderStock(id);
      await db.collection("transactions").updateMany({ orderId: id, paymentStatus: "Unpaid" }, { $set: { paymentStatus: "Cancelled", updatedAt: new Date() } });
      return res.json({ message: "Order cancelled" });
    }
    if (req.user.role === "admin" && req.body.orderStatus === "Cancelled") {
      if (order.orderStatus === "Cancelled") return res.status(409).json({ message: "Order is already cancelled" });
      const updated = await db.collection("orders").updateOne({ _id: id, orderStatus: { $ne: "Cancelled" }, paymentStatus: { $in: ["Unpaid", "Failed", "Cancelled"] } }, { $set: { orderStatus: "Cancelled", updatedAt: new Date() } });
      if (!updated.modifiedCount) return res.status(409).json({ message: "Order changed; refresh and try again" });
      await releaseOrderStock(id);
      await db.collection("transactions").updateMany({ orderId: id, paymentStatus: "Unpaid" }, { $set: { paymentStatus: "Cancelled", updatedAt: new Date() } });
      return res.json({ message: "Order cancelled" });
    }
    await db.collection("orders").updateOne({ _id: id }, { $set: { orderStatus: req.body.orderStatus, updatedAt: new Date() } });
    res.json({ message: "Order status updated" });
  } catch (error) { next(error); }
});

app.get("/api/admin/managers", auth(["admin"]), async (req, res, next) => {
  try {
    const managers = await db.collection("users").find({ role: "manager" }, { projection: { password: 0 } }).sort({ createdAt: -1 }).toArray();
    res.json({ items: managers });
  } catch (error) { next(error); }
});

app.get("/api/admin/stores", auth(["admin"]), async (req, res, next) => {
  try {
    const stores = await db.collection("stores").find({}).sort({ name: 1 }).toArray();
    res.json({ items: stores });
  } catch (error) { next(error); }
});

app.post("/api/admin/stores", auth(["admin"]), async (req, res, next) => {
  try {
    const name = String(req.body.name || "").trim();
    if (!name) return res.status(400).json({ message: "Store name is required" });
    const store = { name, address: String(req.body.address || "").trim(), active: req.body.active !== false, managerId: null, createdAt: new Date(), updatedAt: new Date() };
    const result = await db.collection("stores").insertOne(store);
    res.status(201).json({ ...store, _id: result.insertedId });
  } catch (error) { next(error); }
});

app.patch("/api/admin/managers/:id/assign-store", auth(["admin"]), async (req, res, next) => {
  try {
    const managerId = asObjectId(req.params.id);
    const storeId = asObjectId(req.body.storeId);
    if (!managerId || !storeId) return res.status(400).json({ message: "Valid manager and store IDs are required" });
    const [manager, store] = await Promise.all([
      db.collection("users").findOne({ _id: managerId, role: "manager" }),
      db.collection("stores").findOne({ _id: storeId, active: { $ne: false } }),
    ]);
    if (!manager) return res.status(404).json({ message: "Manager not found" });
    if (!store) return res.status(404).json({ message: "Active store not found" });
    if (store.managerId && store.managerId !== String(manager._id)) return res.status(409).json({ message: "This store already has an assigned manager" });
    if (manager.storeId && manager.storeId !== String(store._id)) await db.collection("stores").updateOne({ _id: asObjectId(manager.storeId), managerId: String(manager._id) }, { $set: { managerId: null, updatedAt: new Date() } });
    await db.collection("users").updateOne({ _id: managerId }, { $set: { storeId: String(store._id), storeName: store.name, active: true, updatedAt: new Date() } });
    await db.collection("stores").updateOne({ _id: store._id }, { $set: { managerId: String(manager._id), updatedAt: new Date() } });
    res.json({ message: "Manager assigned to store", managerId: String(manager._id), storeId: String(store._id), storeName: store.name });
  } catch (error) { next(error); }
});

app.patch("/api/admin/managers/:id/status", auth(["admin"]), async (req, res, next) => {
  try {
    const id = asObjectId(req.params.id);
    if (!id || typeof req.body.active !== "boolean") return res.status(400).json({ message: "Valid manager ID and boolean active value are required" });
    if (req.body.active) {
      const manager = await db.collection("users").findOne({ _id: id, role: "manager", storeId: { $exists: true, $ne: "" } });
      if (!manager) return res.status(409).json({ message: "Assign this manager to a store before activating the account" });
    }
    const result = await db.collection("users").updateOne({ _id: id, role: "manager" }, { $set: { active: req.body.active, updatedAt: new Date() } });
    if (!result.matchedCount) return res.status(404).json({ message: "Manager not found" });
    res.json({ message: "Manager status updated" });
  } catch (error) { next(error); }
});

app.get("/api/dashboard/:role", auth(["customer", "manager", "admin"]), async (req, res, next) => {
  try {
    if (req.params.role !== req.user.role) return res.status(403).json({ message: "Dashboard role mismatch" });
    if (req.user.role === "admin") {
      const [customers, managers, stores, products, orders, paidTransactions] = await Promise.all([
        db.collection("users").countDocuments({ role: "customer" }),
        db.collection("users").countDocuments({ role: "manager" }),
        db.collection("stores").countDocuments(),
        db.collection("products").countDocuments(),
        db.collection("orders").countDocuments(),
        db.collection("transactions").aggregate([{ $match: { paymentStatus: "Paid" } }, { $group: { _id: null, total: { $sum: "$amount" } } }]).toArray(),
      ]);
      const [pending, delivered] = await Promise.all([
        db.collection("orders").countDocuments({ orderStatus: "Pending" }),
        db.collection("orders").countDocuments({ orderStatus: "Delivered" }),
      ]);
      const orderStatusTotals = await db.collection("orders").aggregate([
        { $group: { _id: "$orderStatus", count: { $sum: 1 } } },
        { $sort: { count: -1 } },
      ]).toArray();
      res.json({ totalCustomers: customers, totalManagers: managers, totalStores: stores, totalProducts: products, totalOrders: orders, pendingOrders: pending, deliveredOrders: delivered, totalRevenue: paidTransactions[0]?.total || 0, orderStatusTotals });
      return;
    }
    if (req.user.role === "manager") {
      const products = await db.collection("products").find({ storeId: req.user.storeId || "" }).toArray();
      const managerOrders = await db.collection("orders").aggregate([
        { $match: req.user.storeId ? { "items.storeId": req.user.storeId } : { _id: null } },
        { $project: { managerStatus: { $ifNull: [{ $getField: { field: req.user.storeId, input: "$storeStatuses" } }, "$orderStatus"] }, items: { $filter: { input: "$items", as: "item", cond: { $eq: ["$$item.storeId", req.user.storeId] } } } } },
        { $addFields: { storeSales: { $sum: { $map: { input: "$items", as: "item", in: "$$item.lineTotal" } } } } },
        { $group: { _id: "$managerStatus", count: { $sum: 1 }, sales: { $sum: "$storeSales" } } },
      ]).toArray();
      res.json({
        totalProducts: products.length,
        availableProducts: products.filter((product) => product.stock > 0).length,
        lowStockProducts: products.filter((product) => product.stock > 0 && product.stock <= 5).length,
        outOfStockProducts: products.filter((product) => product.stock <= 0).length,
        totalOrders: managerOrders.reduce((sum, entry) => sum + entry.count, 0),
        pendingOrders: managerOrders.find((entry) => entry._id === "Pending")?.count || 0,
        completedOrders: managerOrders.find((entry) => entry._id === "Delivered")?.count || 0,
        totalSales: managerOrders.reduce((sum, entry) => sum + (entry.sales || 0), 0),
      });
      return;
    }
    const orders = await db.collection("orders").find({ customerId: req.user.sub }).sort({ createdAt: -1 }).toArray();
    res.json({
      totalOrders: orders.length,
      pendingOrders: orders.filter((order) => order.orderStatus === "Pending").length,
      completedOrders: orders.filter((order) => order.orderStatus === "Delivered").length,
      cancelledOrders: orders.filter((order) => order.orderStatus === "Cancelled").length,
      recentOrders: orders.slice(0, 5),
    });
  } catch (error) { next(error); }
});

app.get("/api/transactions", auth(["admin"]), async (req, res, next) => {
  try {
    const allowed = ["Paid", "Unpaid", "Payment Pending", "Failed", "Cancelled"];
    if (req.query.paymentStatus && !allowed.includes(req.query.paymentStatus)) return res.status(400).json({ message: "Invalid payment status filter" });
    const filter = req.query.paymentStatus ? { paymentStatus: req.query.paymentStatus } : {};
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 25));
    const [items, total] = await Promise.all([
      db.collection("transactions").find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).toArray(),
      db.collection("transactions").countDocuments(filter),
    ]);
    res.json({ items, total, page, pages: Math.ceil(total / limit) });
  } catch (error) { next(error); }
});

app.post("/api/payments/stripe/create", auth(["customer", "admin"]), async (req, res, next) => {
  try {
    if (!stripe) return res.status(503).json({ message: "Stripe is not configured on the server" });
    const orderId = asObjectId(req.body.orderId);
    if (!orderId) return res.status(400).json({ message: "Invalid order" });
    const order = await db.collection("orders").findOne({ _id: orderId });
    if (!order) return res.status(404).json({ message: "Order not found" });
    if (String(order.customerId) !== req.user.sub && req.user.role !== "admin") return res.status(403).json({ message: "Forbidden" });
    if (order.paymentStatus !== "Unpaid") return res.status(409).json({ message: "A payment has already been started for this order" });
    if (order.orderStatus === "Cancelled") return res.status(409).json({ message: "Cancelled orders cannot be paid" });
    if (order.paymentMethod !== "Stripe") return res.status(400).json({ message: "This order was not created for Stripe payment" });

    const session = await stripe.checkout.sessions.create({
      mode: "payment",
      line_items: [...order.items.map((item) => ({
        quantity: item.quantity,
        price_data: {
          currency: stripeCurrency,
          unit_amount: Math.round(Number(item.price) * 100),
          product_data: { name: item.name },
        },
      })), ...(order.deliveryCharge > 0 ? [{ quantity: 1, price_data: { currency: stripeCurrency, unit_amount: Math.round(Number(order.deliveryCharge) * 100), product_data: { name: "Delivery charge" } } }] : [])],
      metadata: { orderId: String(order._id) },
      client_reference_id: String(order._id),
      success_url: `${allowedOrigins[0]}/payment/success?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${allowedOrigins[0]}/payment/cancel?order_id=${encodeURIComponent(String(order._id))}`,
    });

    const pending = await db.collection("orders").updateOne({ _id: order._id, orderStatus: "Pending", paymentStatus: "Unpaid" }, { $set: { paymentStatus: "Payment Pending", updatedAt: new Date() } });
    if (!pending.modifiedCount) {
      const latest = await db.collection("orders").findOne({ _id: order._id });
      if (latest?.paymentStatus !== "Paid") {
        await stripe.checkout.sessions.expire(session.id);
        return res.status(409).json({ message: "Order changed before payment started" });
      }
    }

    await db.collection("transactions").updateOne({ transactionId: session.id }, { $setOnInsert: {
      transactionId: session.id,
      orderId: order._id,
      orderNumber: order.orderNumber,
      customer: req.user.name,
      amount: order.totalAmount,
      currency: stripeCurrency,
      paymentStatus: "Unpaid",
      provider: "Stripe",
      createdAt: new Date(),
      updatedAt: new Date(),
    } }, { upsert: true });
    res.json({ sessionId: session.id, paymentUrl: session.url });
  } catch (error) { next(error); }
});

app.get("/api/payments/stripe/session/:sessionId", auth(["customer", "admin"]), async (req, res, next) => {
  try {
    if (!stripe) return res.status(503).json({ message: "Stripe is not configured" });
    const session = await stripe.checkout.sessions.retrieve(req.params.sessionId);
    const orderId = asObjectId(session.metadata?.orderId);
    const order = orderId ? await db.collection("orders").findOne({ _id: orderId }) : null;
    if (!order) return res.status(404).json({ message: "Order not found" });
    if (String(order.customerId) !== req.user.sub && req.user.role !== "admin") return res.status(403).json({ message: "Forbidden" });
    if (Number(session.amount_total) !== Math.round(Number(order.totalAmount) * 100) || session.currency !== stripeCurrency) return res.status(409).json({ message: "Stripe session does not match this order" });
    if (session.payment_status === "paid") {
      await db.collection("transactions").updateOne({ transactionId: session.id }, { $set: { paymentStatus: "Paid", stripePaymentIntentId: session.payment_intent, updatedAt: new Date() } });
      await db.collection("orders").updateOne({ _id: order._id }, { $set: { paymentStatus: "Paid", orderStatus: "Confirmed", updatedAt: new Date() } });
      await db.collection("carts").deleteOne({ userId: req.user.sub });
    }
    res.json({ orderId: String(order._id), paymentStatus: session.payment_status === "paid" ? "Paid" : order.paymentStatus, orderStatus: order.orderStatus, sessionStatus: session.status });
  } catch (error) { next(error); }
});

app.all("/api/payments/create", (_req, res) => res.status(410).json({ message: "Direct payment creation is disabled. Create an order with paymentMethod=Stripe and use /api/payments/stripe/create." }));
app.all(/^\/api\/payments\/(success|fail|cancel)$/, (_req, res) => res.status(410).json({ message: "Payment callbacks cannot set payment status. Stripe's signed webhook is authoritative." }));

app.post("/api/ai/chat", auth(["customer", "admin", "manager"]), async (req, res, next) => {
  try {
    const message = String(req.body.message || "").trim();
    if (!message) return res.status(400).json({ message: "Message is required" });
    const history = Array.isArray(req.body.history)
      ? req.body.history
          .slice(-8)
          .filter((item) => item && ["user", "assistant"].includes(item.role) && typeof item.text === "string")
          .map((item) => `${item.role === "user" ? "Customer" : "Assistant"}: ${item.text.slice(0, 500)}`)
          .join("\n")
      : "";
    const catalogue = await db.collection("products").find({ stock: { $gt: 0 } }).limit(30).toArray();
    const catalogueText = catalogue.map((product) => `${product.name} (${product.category}, ${product.unit || "unit"}, $${product.price})`).join("\n");
    if (!process.env.GEMINI_API_KEY) {
      return res.json({ reply: "I can help with grocery planning. Tell me your meals or weekly budget, and I’ll suggest a practical list.", suggestions: catalogue.slice(0, 4).map((product) => product.name) });
    }
    const prompt = `You are GreenBasket's grocery shopping assistant.
Answer the customer's request directly and do not repeat a welcome or introduction.
Only describe ordering steps if the request is clearly about how to place or complete an order.
If the request is ambiguous or incomplete (for example "most item here"), ask one brief clarifying question instead of guessing or falling back to ordering instructions.
If the request asks about products, answer using the catalogue below when relevant. If it asks for the "most" popular or expensive item, do not invent rankings unless the catalogue explicitly supports them.
GreenBasket flow, for ordering questions only: browse /shop, open a product, add items to cart, open /cart, proceed to /checkout, then choose delivery and payment.
Catalogue:
${catalogueText}

Customer request: ${message}
${history ? `Recent conversation:\n${history}\n\n` : ""}Keep the answer concise and relevant to this request. Do not add generic promotional text.`;
    const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${process.env.GEMINI_MODEL || "gemini-2.5-flash"}:generateContent`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": process.env.GEMINI_API_KEY },
      body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: prompt }] }] }),
      signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) {
      return res.status(response.status === 429 ? 429 : 502).json({ message: "AI service is temporarily unavailable" });
    }
    const data = await response.json();
    res.json({
      reply: data.candidates?.[0]?.content?.parts?.map((part) => part.text).join("") || "I could not generate a recommendation.",
      suggestions: catalogue.slice(0, 4).map((product) => product.name),
    });
  } catch (error) { next(error); }
});

app.use((req, res) => res.status(404).json({ message: `Route not found: ${req.method} ${req.originalUrl}` }));
app.use((error, _req, res, _next) => {
  if ((error.status || 500) >= 500) console.error(error);
  res.status(error.status || 500).json({ message: error.message || "Unexpected server error" });
});

export { app };
export function setDatabaseForTests(database) { db = database; }
export { releaseOrderStock };

// Local development: start a normal server. On Vercel this block is skipped
// and Vercel uses the default export below.
const isDirectRun = process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1]);

if (isDirectRun) {
  ensureDatabase()
    .then(() => app.listen(port, () => console.log(`GreenBasket API running on port ${port}`)))
    .catch((error) => {
      console.error("Failed to start GreenBasket API:", error.message);
      process.exit(1);
    });
}

export default app;