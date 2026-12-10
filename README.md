# Spinnix

Spinnix is a demo interface and sandbox API for integrating coin and crash games. The API supports operator-scoped wallets, bets, cashouts, and simulated revenue reporting.

**Live demo:** <https://taitatowett.github.io/Spinnix/>

> **Sandbox only:** balances and payouts are simulated. There are no real deposits, payments, or withdrawals. Do not connect real-money balances or use this service for production betting.

## Requirements

- Node.js 20 or newer
- No third-party packages

## Run locally

```sh
npm start
```

Open the local demo at <http://127.0.0.1:4173>. The API listens on the same address. GitHub Pages hosts only the static demo; it does not run the API. Run the test suite with:

```sh
npm test
```

The local sandbox credentials are defined in [`API.md`](API.md):

- Operator ID: `sandbox-operator`
- Operator API key: `spinnix-sandbox-key-change-me`
- Admin key: `spinnix-local-admin-key-change-me`

These local credentials are for development only. Do not use them outside a local sandbox.

## Operator API

All operator endpoints require `Authorization: Bearer <operator-api-key>`. Every state-changing `POST` also requires a unique `Idempotency-Key` header. Wallets and bets are isolated by operator and opaque `playerId`.

| Method | Endpoint | Description |
| --- | --- | --- |
| `GET` | `/healthz` | Sandbox health check |
| `GET` | `/api/v1/games` | Available games and rules |
| `GET` | `/api/v1/wallets/{playerId}` | Read or initialize a sandbox wallet |
| `POST` | `/api/v1/wallets/{playerId}/top-ups` | Add fake sandbox credit |
| `POST` | `/api/v1/bets` | Place a coin bet or start a crash bet |
| `GET` | `/api/v1/bets/{betId}` | Read an operator-owned bet |
| `POST` | `/api/v1/bets/{betId}/cashout` | Cash out an open crash bet |
| `GET` | `/admin/v1/revenue` | Read simulated revenue with the admin key |

Example coin bet:

```sh
curl http://127.0.0.1:4173/api/v1/bets \
  -H 'Authorization: Bearer spinnix-sandbox-key-change-me' \
  -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: demo-coin-0001' \
  -d '{"playerId":"customer-123","game":"coin","stake":100,"choice":"Heads"}'
```

See [`API.md`](API.md) for request and response details, deployment configuration, limits, and the production boundary. The OpenAPI specification is in [`openapi.yaml`](openapi.yaml).

## State and availability

This sandbox stores wallets, bets, idempotency records, and revenue totals in process memory. A restart clears them. It is a single-process service and does not provide durable settlement or zero-downtime guarantees. A production integration would need durable transactional storage, deployment and recovery design, TLS, monitoring, and appropriate legal and security reviews.
