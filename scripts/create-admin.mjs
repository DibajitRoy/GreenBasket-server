import crypto from "node:crypto";
import dotenv from "dotenv";
import { MongoClient } from "mongodb";

dotenv.config();

const email = String(process.env.ADMIN_EMAIL || "").trim().toLowerCase();
const password = String(process.env.ADMIN_PASSWORD || "");
const name = String(process.env.ADMIN_NAME || "Administrator").trim();

if (!email || !password) {
  throw new Error("ADMIN_EMAIL and ADMIN_PASSWORD are required");
}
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
  const result = await db.collection("users").updateOne(
    { email },
    {
      $set: {
        name,
        email,
        password: `${salt}:${hash}`,
        role: "admin",
        active: true,
        updatedAt: now,
      },
      $setOnInsert: {
        photoUrl: "",
        createdAt: now,
      },
    },
    { upsert: true },
  );
  console.log(`Admin ready: ${email} (${result.upsertedCount ? "created" : "updated"})`);
} finally {
  await client.close();
}
