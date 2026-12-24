# GreenBasket API

## Health

- `GET /api/health`

## Authentication

- `POST /api/auth/register`
- `POST /api/auth/login`
- `POST /api/auth/forgot-password`
- `POST /api/auth/reset-password`
- `POST /api/auth/google`
- `GET /api/auth/me`
- `PATCH /api/auth/profile`

## Catalogue and Orders

- `GET /api/products`
- `GET /api/products/:id`
- `POST /api/products`
- `PATCH /api/products/:id`
- `DELETE /api/products/:id`
- `GET /api/cart`
- `PUT /api/cart`
- `POST /api/orders`
- `GET /api/orders`
- `PATCH /api/orders/:id/status`

## Roles and Payments

- `GET /api/dashboard/:role`
- `GET /api/admin/managers`
- `GET /api/admin/stores`
- `POST /api/admin/stores`
- `PATCH /api/admin/managers/:id/status`
- `PATCH /api/admin/managers/:id/assign-store`
- `GET /api/transactions`
- `POST /api/payments/stripe/create`
- `POST /api/payments/stripe/webhook`

Protected endpoints require `Authorization: Bearer <JWT>`.
