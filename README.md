# GreenBasket Server

Express and MongoDB API for GreenBasket.

## Environment

Copy `.env.example` to `.env` and set private values. The server requires `MONGODB_URI` and a `JWT_SECRET` of at least 32 characters. Generate one with `node -e "console.log(require('node:crypto').randomBytes(64).toString('hex'))"`.

Manager registrations are created inactive. An admin creates a store, then assigns the manager with `PATCH /api/admin/managers/:id/assign-store` and `{ "storeId": "..." }`. Only active, assigned managers can use manager features.

Product uploads use Cloudinary when its three credentials are configured. Upload a base64 data URL to `POST /api/uploads/product-image` with an authenticated manager or admin token.

Stripe payment status is finalized by the signed webhook at `/api/payments/stripe/webhook`. Configure that URL in Stripe and set `STRIPE_WEBHOOK_SECRET`. Client redirects do not mark orders paid. Set `STRIPE_CURRENCY` to a currency enabled for your Stripe account.

## Run

```bash
npm install
npm run dev
```

Seed the demo stores and products with `npm run products:seed`. The seed script assigns each product a store ID so managers can be assigned to those stores.
