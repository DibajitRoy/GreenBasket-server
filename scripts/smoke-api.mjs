const baseUrl = process.env.API_URL || "http://localhost:5000";

try {
  const health = await fetch(`${baseUrl}/api/health`);
  console.log(`Health HTTP ${health.status}`);
  const products = await fetch(`${baseUrl}/api/products?page=1&limit=8`);
  console.log(`Products HTTP ${products.status}`);
  if (!health.ok || !products.ok) process.exitCode = 1;
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
