import dotenv from "dotenv";
import { MongoClient } from "mongodb";

dotenv.config();

const products = [
  ["Organic Avocados", "Fruit", "4 pcs", 7.49, 9.99, "Green Valley", 18, "https://images.unsplash.com/photo-1523049673857-eb18f1d7b578?auto=format&fit=crop&w=700&q=85"],
  ["Cherry Tomatoes", "Vegetables", "500 g", 3.29, 4.49, "Urban Farms", 24, "https://images.unsplash.com/photo-1561136594-7f68413baa99?auto=format&fit=crop&w=700&q=85"],
  ["Organic Baby Spinach", "Vegetables", "200 g", 2.89, 2.89, "Leaf & Love", 12, "https://images.unsplash.com/photo-1576045057995-568f588f82fb?auto=format&fit=crop&w=700&q=85"],
  ["Golden Sweet Corn", "Vegetables", "2 pcs", 2.19, 2.99, "Green Valley", 30, "https://images.unsplash.com/photo-1551754655-cd27e38d2076?auto=format&fit=crop&w=700&q=85"],
  ["Fresh Strawberries", "Fruit", "400 g", 5.49, 5.49, "Berry Best", 15, "https://images.unsplash.com/photo-1464965911861-746a04b4bca6?auto=format&fit=crop&w=700&q=85"],
  ["Farm Eggs", "Dairy & Eggs", "12 pcs", 4.79, 5.49, "Happy Hen Farm", 20, "https://images.unsplash.com/photo-1506976785307-8732e854ad03?auto=format&fit=crop&w=700&q=85"],
  ["Wholegrain Bread", "Bakery", "1 loaf", 3.99, 3.99, "Daily Bake", 9, "https://images.unsplash.com/photo-1509440159596-0249088772ff?auto=format&fit=crop&w=700&q=85"],
  ["Greek Yogurt", "Dairy & Eggs", "500 g", 4.29, 4.29, "Dairy Pure", 0, "https://images.unsplash.com/photo-1571212515416-fca77afa3b6d?auto=format&fit=crop&w=700&q=85"],
].map(([name, category, unit, price, originalPrice, storeName, stock, imageUrl]) => ({
  name, category, unit, price, originalPrice, storeName, stock, imageUrl,
  description: `Fresh ${name} from ${storeName}.`,
  active: true,
  createdAt: new Date(),
  updatedAt: new Date(),
}));

const client = new MongoClient(process.env.MONGODB_URI);
try {
  await client.connect();
  const db = client.db(process.env.DB_NAME || "greenbasket");
  for (const product of products) {
    const store = await db.collection("stores").findOneAndUpdate(
      { name: product.storeName },
      { $setOnInsert: { name: product.storeName, address: "", active: true, managerId: null, createdAt: new Date() }, $set: { updatedAt: new Date() } },
      { upsert: true, returnDocument: "after" },
    );
    product.storeId = String(store._id);
    await db.collection("products").updateOne(
      { name: product.name },
      { $set: product },
      { upsert: true },
    );
  }
  console.log(`Seeded ${products.length} products`);
} finally {
  await client.close();
}
