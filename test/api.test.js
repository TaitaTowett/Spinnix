"use strict";

const assert = require("node:assert/strict");
const { after, before, test } = require("node:test");
const { createServer, validateBindHost } = require("../server");

const operatorKey = "test-operator-key-for-api-tests-long-secret";
const adminKey = "test-admin-key-for-api-tests-long-secret";
let clock = 1000000;
let server;
let baseUrl;

before(async () => {
  server = createServer({
    apiKeys: {
      "test-operator": operatorKey,
      "other-operator": "other-operator-key-for-tests-long-secret"
    },
    adminKey,
    now: () => clock,
    randomInt: (min, max) => {
      if (max === 2) return 0;
      return 950000000;
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
});

async function api(path, options = {}) {
  const headers = { ...options.headers };
  if (options.key !== null) {
    headers.Authorization = `Bearer ${options.key || operatorKey}`;
  }
  if (options.body !== undefined) {
    headers["Content-Type"] = "application/json";
  }
  if (options.idempotencyKey) {
    headers["Idempotency-Key"] = options.idempotencyKey;
  }
  const response = await fetch(`${options.baseUrl || baseUrl}${path}`, {
    method: options.method || "GET",
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body)
  });
  return { status: response.status, body: await response.json() };
}

test("health and game catalog identify the API as sandbox-only", async () => {
  const health = await api("/healthz", { key: null });
  assert.equal(health.status, 200);
  assert.equal(health.body.realMoney, false);

  const games = await api("/api/v1/games");
  assert.equal(games.status, 200);
  assert.deepEqual(games.body.games.map((game) => game.id), ["coin", "crash"]);
  assert.equal(games.body.games[0].winningPayoutMultiplier, 1.9);
  assert.equal(games.body.games[0].houseEdgePercent, 5);
  assert.equal(games.body.games[1].feePercent, 5);
});

test("binding outside loopback requires explicit operator API keys", () => {
  assert.doesNotThrow(() => validateBindHost("127.0.0.1", {}));
  assert.throws(() => validateBindHost("0.0.0.0", {}), /SPINNIX_API_KEYS/);
  assert.throws(() => validateBindHost("0.0.0.0", { SPINNIX_API_KEYS: "{}" }), /contain operators/);
  assert.throws(() => validateBindHost("0.0.0.0", {
    SPINNIX_API_KEYS: '{"operator-a":"this-is-a-long-test-key-with-over-thirty-two-characters"}'
  }), /SPINNIX_ADMIN_KEY/);
  assert.throws(() => validateBindHost("0.0.0.0", {
    SPINNIX_API_KEYS: '{"operator-a":"short"}'
  }), /at least 32 characters/);
  assert.doesNotThrow(() => validateBindHost("0.0.0.0", {
    SPINNIX_API_KEYS: '{"operator-a":"this-is-a-long-test-key-with-over-thirty-two-characters"}',
    SPINNIX_ADMIN_KEY: adminKey
  }));
});

test("owner admin key cannot be reused as an operator key", () => {
  assert.throws(() => createServer({
    apiKeys: { "test-operator": operatorKey },
    adminKey: operatorKey
  }), /different from every operator API key/);
});

test("operators cannot share an API key", () => {
  assert.throws(() => createServer({
    apiKeys: { "test-operator": operatorKey, "other-operator": operatorKey },
    adminKey
  }), /unique API key/);
});

test("API keys are required and wallets are isolated per operator", async () => {
  const unauthorized = await api("/api/v1/wallets/player-1", { key: null });
  assert.equal(unauthorized.status, 401);

  const wallet = await api("/api/v1/wallets/player-1");
  assert.equal(wallet.body.balance, 500);

  const otherOperator = await api("/api/v1/wallets/player-1", {
    key: "other-operator-key-for-tests-long-secret"
  });
  assert.equal(otherOperator.body.balance, 500);

  const toppedUp = await api("/api/v1/wallets/player-1/top-ups", {
    method: "POST",
    idempotencyKey: "topup-001",
    body: { amount: 100 }
  });
  assert.equal(toppedUp.body.balance, 600);
  assert.equal(otherOperator.body.balance, 500);
});

test("coin bets settle server-side and idempotent retries do not debit twice", async () => {
  const request = {
    playerId: "coin-player",
    game: "coin",
    stake: 100,
    choice: "Heads"
  };
  const first = await api("/api/v1/bets", {
    method: "POST",
    idempotencyKey: "coin-bet-001",
    body: request
  });
  assert.equal(first.status, 201);
  assert.equal(first.body.status, "settled");
  assert.equal(first.body.result, "Heads");
  assert.equal(first.body.payout, 190);
  assert.equal(first.body.wallet.balance, 590);

  const retry = await api("/api/v1/bets", {
    method: "POST",
    idempotencyKey: "coin-bet-001",
    body: request
  });
  assert.deepEqual(retry, first);

  const wallet = await api("/api/v1/wallets/coin-player");
  assert.equal(wallet.body.balance, 590);

  const conflict = await api("/api/v1/bets", {
    method: "POST",
    idempotencyKey: "coin-bet-001",
    body: { ...request, stake: 200 }
  });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.body.error.code, "idempotency_conflict");
});

test("owner revenue endpoint reports net sandbox margin and is admin-only", async () => {
  const operatorAccess = await api("/admin/v1/revenue");
  assert.equal(operatorAccess.status, 401);

  const report = await api("/admin/v1/revenue", { key: adminKey });
  assert.equal(report.status, 200);
  assert.equal(report.body.realMoney, false);
  assert.equal(report.body.settledBets, 1);
  assert.equal(report.body.totalWagered, 100);
  assert.equal(report.body.totalPayout, 190);
  assert.equal(report.body.netRevenue, -90);
  assert.equal(report.body.targetHouseEdgePercent, 5);
});

test("crash cashout uses server time and cannot settle twice", async () => {
  const started = await api("/api/v1/bets", {
    method: "POST",
    idempotencyKey: "crash-bet-001",
    body: { playerId: "crash-player", game: "crash", stake: 100 }
  });
  assert.equal(started.status, 201);
  assert.equal(started.body.status, "open");
  assert.equal(started.body.wallet.balance, 400);

  clock += 1000;
  const cashedOut = await api(`/api/v1/bets/${started.body.id}/cashout`, {
    method: "POST",
    idempotencyKey: "crash-cashout-001"
  });
  assert.equal(cashedOut.status, 200);
  assert.equal(cashedOut.body.status, "cashed_out");
  assert.equal(cashedOut.body.payout, 113.05);
  assert.equal(cashedOut.body.wallet.balance, 513.05);

  const revenue = await api("/admin/v1/revenue", { key: adminKey });
  assert.equal(revenue.body.settledBets, 2);
  assert.equal(revenue.body.totalWagered, 200);
  assert.equal(revenue.body.totalPayout, 303.05);
  assert.equal(revenue.body.netRevenue, -103.05);

  const retry = await api(`/api/v1/bets/${started.body.id}/cashout`, {
    method: "POST",
    idempotencyKey: "crash-cashout-001"
  });
  assert.deepEqual(retry, cashedOut);

  const secondCashout = await api(`/api/v1/bets/${started.body.id}/cashout`, {
    method: "POST",
    idempotencyKey: "crash-cashout-002"
  });
  assert.equal(secondCashout.status, 409);
  assert.equal(secondCashout.body.error.code, "invalid_bet_state");
});

test("crash bets release reserved payouts after the server-side crash timer", async () => {
  const timerServer = createServer({
    apiKeys: { "timer-operator": operatorKey },
    adminKey,
    randomInt: (_min, max) => max === 2 ? 0 : 10000000
  });
  await new Promise((resolve) => timerServer.listen(0, "127.0.0.1", resolve));
  try {
    const timerBaseUrl = `http://127.0.0.1:${timerServer.address().port}`;
    const bet = await api("/api/v1/bets", {
      baseUrl: timerBaseUrl,
      method: "POST",
      idempotencyKey: "timer-crash-001",
      body: { playerId: "timer-player", game: "crash", stake: 100 }
    });
    assert.equal(bet.body.status, "open");
    await new Promise((resolve) => setTimeout(resolve, 100));
    const settled = await api(`/api/v1/bets/${bet.body.id}`, { baseUrl: timerBaseUrl });
    assert.equal(settled.body.status, "lost");
    assert.equal(settled.body.wallet.balance, 400);
  } finally {
    await new Promise((resolve, reject) =>
      timerServer.close((error) => error ? reject(error) : resolve())
    );
  }
});

test("invalid stakes and insufficient funds do not create bets", async () => {
  const invalid = await api("/api/v1/bets", {
    method: "POST",
    idempotencyKey: "invalid-bet-001",
    body: { playerId: "validation-player", game: "coin", stake: 11, choice: "Heads" }
  });
  assert.equal(invalid.status, 400);
  assert.equal(invalid.body.error.code, "invalid_stake");

  const insufficient = await api("/api/v1/bets", {
    method: "POST",
    idempotencyKey: "large-bet-001",
    body: { playerId: "validation-player", game: "coin", stake: 1000, choice: "Heads" }
  });
  assert.equal(insufficient.status, 409);
  assert.equal(insufficient.body.error.code, "insufficient_funds");

  const wallet = await api("/api/v1/wallets/validation-player");
  assert.equal(wallet.body.balance, 500);
});

test("operators cannot inspect or cash out another operator's bets", async () => {
  const bet = await api("/api/v1/bets", {
    method: "POST",
    idempotencyKey: "owned-bet-001",
    body: { playerId: "owned-player", game: "crash", stake: 100 }
  });
  const otherKey = "other-operator-key-for-tests-long-secret";
  const read = await api(`/api/v1/bets/${bet.body.id}`, { key: otherKey });
  assert.equal(read.status, 404);

  const cashout = await api(`/api/v1/bets/${bet.body.id}/cashout`, {
    key: otherKey,
    method: "POST",
    idempotencyKey: "foreign-cashout-001"
  });
  assert.equal(cashout.status, 404);
});

test("wallet balance and reserved crash payouts cannot exceed the sandbox cap", async () => {
  const limitedServer = createServer({
    apiKeys: { "limited-operator": operatorKey },
    adminKey,
    startingBalance: 999990,
    randomInt: () => 0
  });
  await new Promise((resolve) => limitedServer.listen(0, "127.0.0.1", resolve));
  try {
    const limitedBaseUrl = `http://127.0.0.1:${limitedServer.address().port}`;
    const bet = await api("/api/v1/bets", {
      baseUrl: limitedBaseUrl,
      method: "POST",
      idempotencyKey: "cap-bet-0001",
      body: { playerId: "cap-player", game: "coin", stake: 20, choice: "Heads" }
    });
    assert.equal(bet.status, 409);
    assert.equal(bet.body.error.code, "balance_limit");

    const wallet = await api("/api/v1/wallets/cap-player", { baseUrl: limitedBaseUrl });
    assert.equal(wallet.body.balance, 999990);
  } finally {
    await new Promise((resolve, reject) =>
      limitedServer.close((error) => error ? reject(error) : resolve())
    );
  }
});
