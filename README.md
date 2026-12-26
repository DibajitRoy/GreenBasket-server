# GreenBasket API Server

Express API for GreenBasket, a grocery marketplace and delivery system. It uses MongoDB for users, stores, products, carts, orders and transactions.

**Live API:** https://green-basket-server-theta.vercel.app  
**Live site:** https://green-basket-client-pi.vercel.app  

## Key features

- JWT authentication, Google sign-in and password reset
- Role-based access for customers, store managers and admins
- Managers can only access their assigned store
- Product search, filtering, sorting and pagination
- Server-side price calculation and stock reservation
- Stripe Checkout with signed webhooks, and Cash on Delivery
- Dashboard statistics
- Gemini AI grocery assistant

## npm packages used

express, mongodb, jsonwebtoken, stripe, cors, dotenv, nodemon (development)

## Run locally

```bash
npm install
npm run dev
```

The API runs on http://localhost:5000. Run tests with `npm test`.

## Environment variables

Create a `.env` file. Never commit it.

| Variable | Purpose |
|---|---|
| `MONGODB_URI` | MongoDB connection string (required) |
| `JWT_SECRET` | At least 32 characters (required) |
| `DB_NAME` | Defaults to `greenbasket` |
| `CLIENT_URL` | Allowed frontend origins, comma separated |
| `PORT` | Defaults to 5000 |
| `GOOGLE_CLIENT_ID` | Google sign-in verification |
| `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `STRIPE_CURRENCY` | Payments |
| `GEMINI_API_KEY`, `GEMINI_MODEL` | AI assistant |
| `CLOUDINARY_CLOUD_NAME`, `CLOUDINARY_API_KEY`, `CLOUDINARY_API_SECRET` | Product image upload |
| `RESEND_API_KEY`, `RESEND_FROM` | Password reset email |

## Main API routes

| Route | Purpose |
|---|---|
| `/api/auth/*` | Register, login, Google, password reset, profile |
| `/api/products` | Browse and manage products |
| `/api/manager/products` | Products of the manager's store |
| `/api/cart` | Customer cart |
| `/api/orders` | Place, view and update orders |
| `/api/admin/*` | Managers and stores |
| `/api/dashboard/:role` | Dashboard statistics |
| `/api/transactions` | Payment transactions |
| `/api/payments/stripe/*` | Checkout and webhook (`/api/payments/stripe/webhook`) |
| `/api/ai/chat` | AI assistant |

## Admin account

Public registration cannot create an admin. Set `ADMIN_EMAIL`, `ADMIN_PASSWORD` and `ADMIN_NAME` in your local `.env`, then run:

```bash
npm run admin:create
```

## Repositories

- Client: https://github.com/DibajitRoy/GreenBasket-client
- Server: https://github.com/DibajitRoy/GreenBasket-server
