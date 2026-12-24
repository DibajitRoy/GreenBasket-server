import crypto from "node:crypto";
import dotenv from "dotenv";
import { MongoClient, ObjectId } from "mongodb";

dotenv.config();

const email = String(process.env.MANAGER_EMAIL || "").trim().toLowerCase();
const password = String(process.env.MANAGER_PASSWORD || "");
const name = String(process.env.MANAGER_NAME || "Store Manager").trim();
const storeId = String(process.env.MANAGER_STORE_ID || "").trim();

if (!email || !password) throw new Error("MANAGER_EMAIL and MANAGER_PASSWORD are required");
if (password.length < 6 || !/[A-Z]/.test(password) || !/[a-z]/.test(password)) {
  throw new Error("Password must contain uppercase and lowercase letters and be at least 6 characters");
}

const salt = crypto.randomBytes(16).toString("hex");
const hash = crypto.scryptSync(password, salt, 64).toString("hex");
const now = new Date();
const client = new MongoClient(process.env.MONGODB_URI);

try {
  await client.connect();
  const db = client.db(process.env.DB_NAME || "greenbasket");
  let assignedStoreId = "";
  let storeName = "";

  if (storeId) {
    if (!ObjectId.isValid(storeId)) throw new Error("MANAGER_STORE_ID is not a valid store ObjectId");
    const store = await db.collection("stores").findOne({ _id: new ObjectId(storeId) });
    if (!store) throw new Error("Assigned store was not found");
    assignedStoreId = String(store._id);
    storeName = store.name;
  }

  const $set = {
    name,
    email,
    password: `${salt}:${hash}`,
    role: "manager",
    active: true,
    updatedAt: now,
  };
  if (assignedStoreId) {
    $set.storeId = assignedStoreId;
    $set.storeName = storeName;
  }

  const result = await db.collection("users").updateOne(
    { email },
    {
      $set,
      $setOnInsert: { photoUrl: "", createdAt: now },
    },
    { upsert: true },
  );
  console.log(`Manager ready: ${email} (${result.upsertedCount ? "created" : "updated"})${assignedStoreId ? ` assigned to ${storeName}` : " (no store assigned)"}`);
} finally {
  await client.close();
}
