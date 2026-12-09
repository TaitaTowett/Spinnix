# Spinnix Sandbox API

The API lets an operator integrate the Spinnix coin and crash demos. It is **sandbox-only**: balances are simulated KES amounts, there are no real deposits or payouts, and all state is held in server memory and reset on restart. Do not use this API for real-money wagering.

## Run locally

Requires Node.js 20 or newer. No third-party packages are needed.

```sh
npm test
npm start
```

By default the service listens only on `127.0.0.1:4173`. The HTTP server applies request, header, and keep-alive timeouts, limits each request body to 16 KB, rejects malformed HTTP, and drains connections on `SIGINT`/`SIGTERM`. Local sandbox credentials:

```text
Operator ID: sandbox-operator
API key: spinnix-sandbox-key-change-me
Owner revenue key: spinnix-local-admin-key-change-me
```

For a deployed sandbox, configure `SPINNIX_API_KEYS` as a JSON object mapping operator IDs to unique API keys and set a separate `SPINNIX_ADMIN_KEY`. Both should contain at least 32 random characters:

```sh
SPINNIX_API_KEYS='{"operator-a":"replace-with-a-long-random-secret"}' \
SPINNIX_ADMIN_KEY='replace-with-a-different-long-random-secret' \
NODE_ENV=production npm start
```

Set `SPINNIX_HOST` only when the service must listen on a network interface; binding outside loopback requires both strong operator and admin keys. Terminate TLS at a trusted reverse proxy before exposing it publicly. Keep API keys server-side; never embed them in a browser app. The API has no browser CORS allow-list because it is intended for operator server-to-server calls.

## Authentication

Every `/api/v1` endpoint requires:

```http
Authorization: Bearer <operator-api-key>
```

Wallets and bets are isolated by operator and `playerId`. `playerId` is the operator's opaque customer identifier; do not send names, phone numbers, passwords, or other personal data.

Every state-changing `POST` requires a unique `Idempotency-Key` header (8–128 letters, digits, `.`, `_`, `:`, or `-`). Replaying the same key and request returns the original response without repeating the balance change. Reusing the key with a different request returns `409 idempotency_conflict`. Idempotency records are in-memory and retained for up to 24 hours; a process restart clears them.

## Endpoints

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/healthz` | Unauthenticated sandbox health check |
| `GET` | `/api/v1/games` | List game rules |
| `GET` | `/api/v1/wallets/{playerId}` | Read or initialize a player's 500 KES demo wallet |
| `POST` | `/api/v1/wallets/{playerId}/top-ups` | Add 10–1,000 KES of fake sandbox credit |
| `POST` | `/api/v1/bets` | Place and settle a coin bet or start a crash bet |
| `GET` | `/api/v1/bets/{betId}` | Read a bet belonging to the authenticated operator |
| `POST` | `/api/v1/bets/{betId}/cashout` | Cash out an open crash bet |
| `GET` | `/admin/v1/revenue` | Read sandbox revenue metrics with the owner admin key |

### Platform edge and coin bet

The coin result remains a fair 50/50 random outcome. A winning coin bet returns 1.90× gross (including stake), which represents a 5% theoretical house edge. Crash bets use a 5% fee on the stake before multiplier payout. These are disclosed sandbox rules, not guarantees of actual earnings.

```sh
curl http://127.0.0.1:4173/api/v1/bets \
  -H 'Authorization: Bearer spinnix-sandbox-key-change-me' \
  -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: demo-coin-0001' \
  -d '{"playerId":"customer-123","game":"coin","stake":100,"choice":"Heads"}'
```

Coin bets settle immediately. A winning bet receives a 1.90× gross payout (including the original stake); a losing bet receives zero.

### Crash bet and cashout

```sh
curl http://127.0.0.1:4173/api/v1/bets \
  -H 'Authorization: Bearer spinnix-sandbox-key-change-me' \
  -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: demo-crash-0001' \
  -d '{"playerId":"customer-123","game":"crash","stake":100}'

curl -X POST http://127.0.0.1:4173/api/v1/bets/{betId}/cashout \
  -H 'Authorization: Bearer spinnix-sandbox-key-change-me' \
  -H 'Idempotency-Key: demo-cashout-0001'
```

Crash bets debit the stake when opened. The server determines the crash point and cashout multiplier; 5% of the stake is deducted before calculating a payout. A bet that reaches its crash point before the cashout request is settled as lost.

Open crash bets are settled as losses when their server-side crash timer expires, even if the operator does not poll or cash out. Reading or cashing out a bet also checks its current state. Keep the bet ID and retry cashout with the same idempotency key after a network timeout so the operator can recover the original result.

### Owner revenue report

The owner-only report uses `SPINNIX_ADMIN_KEY`, not an operator key:

```sh
curl http://127.0.0.1:4173/admin/v1/revenue \
  -H 'Authorization: Bearer spinnix-local-admin-key-change-me'
```

`netRevenue` is calculated as settled stakes minus payouts. It can be negative over a short period when players win; the 5% house edge is a long-run expectation, not guaranteed profit. Fake sandbox top-ups are excluded. The demo UI shows its own local simulated net revenue; it is not included in this API report.

## Response and limits

Successful requests return JSON. Errors use:

```json
{
  "error": {
    "code": "invalid_stake",
    "message": "stake must be an integer from 10 to 1000 KES in increments of 10."
  }
}
```

Stakes and top-ups must be integer KES amounts from 10 to 1,000 in increments of 10. Balances and payouts are reported in KES with up to two decimal places. The sandbox wallet starts at 500 KES and its balance plus reserved maximum crash payouts are capped at 1,000,000 KES. Crash multipliers are capped at 50×.

## Production boundary

This implementation intentionally has no database, durable ledger, payment processor, real account verification, responsible-gambling controls, operator callbacks, or production settlement guarantees. Wallets, bets, idempotency records, and revenue metrics are in memory and reset on restart. Per-process caps prevent unbounded memory growth, but return `503` when reached; they are not a scaling mechanism. A single process, without replicated durable state, health-based traffic routing, and an operator deployment plan, cannot guarantee zero downtime or safe recovery after a host failure. Owner revenue is simulated and cannot be withdrawn. Do not connect real-money balances or use this sandbox for production betting.

## Vercel readiness

This repository is not ready to deploy as a usable betting API on Vercel. `server.js` is a long-running Node server, and its wallets, bets, idempotency records, and revenue totals live only in process memory. Vercel functions can run in separate, short-lived instances, so integrations would see inconsistent balances and lose state. There is no Vercel function adapter or persistent database configured. A static-only preview would not provide a working integration API.

Before deploying the API, move financial state and idempotency into a durable transactional database, adapt each route to the Vercel runtime, configure secrets and TLS, and complete legal/compliance and security reviews. Do not deploy this sandbox as a real-money product.
