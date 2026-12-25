import dotenv from "dotenv";
import { MongoClient } from "mongodb";
dotenv.config();

// [name, Wikipedia page, category, unit, price]
const list = [
  ["Broccoli", "Broccoli", "Vegetables", "500 g", 2.9],
  ["Romanesco", "Romanesco_broccoli", "Vegetables", "1 pc", 4.5],
  ["Kohlrabi", "Kohlrabi", "Vegetables", "500 g", 3.2],
  ["Purple Cauliflower", "Cauliflower", "Vegetables", "1 pc", 3.8],
  ["Asparagus", "Asparagus", "Vegetables", "250 g", 4.2],
  ["Artichoke", "Artichoke", "Vegetables", "2 pcs", 4.9],
  ["Dragon Fruit", "Pitaya", "Fruit", "1 pc", 3.5],
  ["Rambutan", "Rambutan", "Fruit", "500 g", 5.2],
  ["Kiwano", "Cucumis_metuliferus", "Fruit", "1 pc", 3.9],
];

const client = new MongoClient(process.env.MONGODB_URI);
await client.connect();
const db = client.db(process.env.DB_NAME || "greenbasket");
await db.collection("stores").updateOne({ name: "Exotic Greens" }, { $setOnInsert: { name: "Exotic Greens", address: "Dhaka", active: true, managerId: null, createdAt: new Date() } }, { upsert: true });
const store = await db.collection("stores").findOne({ name: "Exotic Greens" });

for (const [name, page, category, unit, price] of list) {
  const res = await fetch(`https://en.wikipedia.org/api/rest_v1/page/summary/${page}`, { headers: { "User-Agent": "GreenBasket-student-project/1.0" } });
  const imageUrl = res.ok ? (await res.json()).thumbnail?.source : null;
  if (!imageUrl) { console.log("No image, skipped:", name); continue; }
  await db.collection("products").updateOne({ name }, {
    $set: { imageUrl, updatedAt: new Date() },
    $setOnInsert: { name, category, unit, price, originalPrice: price, stock: 25, description: `Fresh ${name.toLowerCase()}.`, storeId: String(store._id), storeName: store.name, createdAt: new Date() },
  }, { upsert: true });
  console.log("Added:", name);
}
await client.close();