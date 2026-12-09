"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");

const API_PREFIX = "/api/v1";
const STARTING_BALANCE = 500;
const MAX_STAKE = 1000;
const PLATFORM_EDGE_BPS = 500;
const KES_MINOR_UNITS = 100;
const MAX_BALANCE_MINOR = 1000000 * KES_MINOR_UNITS;
const MAX_BODY_BYTES = 16 * 1024;
const MAX_IDEMPOTENCY_ENTRIES = 10000;
const MAX_WALLETS = 100000;
const MAX_BETS = 250000;
const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;
const CRASH_GROWTH_PER_SECOND = 0.18;
const PUBLIC_DIR = path.join(__dirname, "Spinnix");
const LOCAL_SANDBOX_KEY = "spinnix-sandbox-key-change-me";
const LOCAL_ADMIN_KEY = "spinnix-local-admin-key-change-me";

class ApiError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function loadApiKeys(env = process.env) {
  if (env.SPINNIX_API_KEYS) {
    let parsed;
    try {
      parsed = JSON.parse(env.SPINNIX_API_KEYS);
    } catch {
      throw new Error("SPINNIX_API_KEYS must be a JSON object of operator IDs to API keys.");
    }

    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("SPINNIX_API_KEYS must be a JSON object of operator IDs to API keys.");
    }
    return parsed;
  }

  if (env.NODE_ENV === "production") {
    throw new Error("Configure SPINNIX_API_KEYS before running in production mode.");
  }

  return { "sandbox-operator": LOCAL_SANDBOX_KEY };
}

function loadAdminKey(env = process.env) {
  const adminKey = env.SPINNIX_ADMIN_KEY || (
    env.NODE_ENV === "production" ? "" : LOCAL_ADMIN_KEY
  );
  if (adminKey.length < 16 || (env.NODE_ENV === "production" && adminKey.length < 32)) {
    throw new Error("Configure SPINNIX_ADMIN_KEY with at least 32 characters in production.");
  }
  return adminKey;
}

function toMinor(amount) {
  return Math.round(amount * KES_MINOR_UNITS);
}

function fromMinor(amount) {
  return amount / KES_MINOR_UNITS;
}

function stableStringify(value) {
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(",")}]`;
  }
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) =>
      `${JSON.stringify(key)}:${stableStringify(value[key])}`
    ).join(",")}}`;
  }
  return JSON.stringify(value);
}

function jsonResponse(res, status, value) {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff"
  });
  res.end(body);
}

function errorResponse(res, status, code, message) {
  jsonResponse(res, status, { error: { code, message } });
}

function requireObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new ApiError(400, "invalid_body", "Request body must be a JSON object.");
  }
  return value;
}

async function readJson(req, optional = false) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) {
      throw new ApiError(413, "body_too_large", "Request body exceeds 16 KB.");
    }
    chunks.push(chunk);
  }

  if (size === 0 && optional) {
    return {};
  }
  if (size === 0) {
    throw new ApiError(400, "invalid_body", "A JSON request body is required.");
  }
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers["content-type"] || "")) {
    throw new ApiError(415, "unsupported_media_type", "Use Content-Type: application/json.");
  }

  let parsed;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new ApiError(400, "invalid_json", "Request body must contain valid JSON.");
  }
  return requireObject(parsed);
}

function validatePlayerId(value) {
  if (typeof value !== "string" || !/^[A-Za-z0-9._:-]{1,64}$/.test(value)) {
    throw new ApiError(400, "invalid_player_id", "playerId must be 1–64 letters, digits, dots, underscores, colons, or hyphens.");
  }
  return value;
}

function validateStake(value) {
  if (!Number.isSafeInteger(value) || value < 10 || value > MAX_STAKE || value % 10 !== 0) {
    throw new ApiError(400, "invalid_stake", "stake must be an integer from 10 to 1000 KES in increments of 10.");
  }
}

function validateIdempotencyKey(value) {
  if (typeof value !== "string" || !/^[A-Za-z0-9._:-]{8,128}$/.test(value)) {
    throw new ApiError(400, "invalid_idempotency_key", "Provide an Idempotency-Key header with 8–128 safe characters.");
  }
  return value;
}

function validateBindHost(host, env = process.env) {
  const loopbackHosts = new Set(["127.0.0.1", "localhost", "::1"]);
  if (loopbackHosts.has(host)) {
    return;
  }
  if (!env.SPINNIX_API_KEYS) {
    throw new Error("Configure SPINNIX_API_KEYS before binding the sandbox API to a network interface.");
  }

  let apiKeys;
  try {
    apiKeys = JSON.parse(env.SPINNIX_API_KEYS);
  } catch {
    throw new Error("SPINNIX_API_KEYS must be a JSON object before binding to a network interface.");
  }
  if (!apiKeys || typeof apiKeys !== "object" || Array.isArray(apiKeys) || Object.keys(apiKeys).length === 0) {
    throw new Error("SPINNIX_API_KEYS must contain operators before binding to a network interface.");
  }
  for (const [operatorId, apiKey] of Object.entries(apiKeys)) {
    if (!/^[A-Za-z0-9._-]{1,64}$/.test(operatorId) || typeof apiKey !== "string" || apiKey.length < 32) {
      throw new Error("Network-bound API keys must be at least 32 characters and have valid operator IDs.");
    }
  }
  if (typeof env.SPINNIX_ADMIN_KEY !== "string" || env.SPINNIX_ADMIN_KEY.length < 32) {
    throw new Error("Configure SPINNIX_ADMIN_KEY with at least 32 characters before binding to a network interface.");
  }
}

function decodePathSegment(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new ApiError(400, "invalid_path", "Request path is invalid.");
  }
}

function createServer(options = {}) {
  const now = options.now || Date.now;
  const randomInt = options.randomInt || crypto.randomInt;
  const startingBalance = options.startingBalance === undefined ? STARTING_BALANCE : options.startingBalance;
  const apiKeys = options.apiKeys || loadApiKeys();
  const operators = new Map();
  const wallets = new Map();
  const bets = new Map();
  const idempotency = new Map();

  if (!Number.isSafeInteger(startingBalance) || startingBalance < 0 || startingBalance > MAX_BALANCE_MINOR / KES_MINOR_UNITS) {
    throw new Error(`startingBalance must be an integer from 0 to ${MAX_BALANCE_MINOR / KES_MINOR_UNITS}.`);
  }

  const seenOperatorKeys = new Set();
  for (const [operatorId, apiKey] of Object.entries(apiKeys)) {
    if (!/^[A-Za-z0-9._-]{1,64}$/.test(operatorId) || typeof apiKey !== "string" || apiKey.length < 16) {
      throw new Error("Each operator must have a valid ID and an API key of at least 16 characters.");
    }
    if (process.env.NODE_ENV === "production" && apiKey.length < 32) {
      throw new Error("Production API keys must contain at least 32 characters.");
    }
    if (seenOperatorKeys.has(apiKey)) {
      throw new Error("Each operator must have a unique API key.");
    }
    seenOperatorKeys.add(apiKey);
    operators.set(operatorId, Buffer.from(apiKey, "utf8"));
  }
  if (operators.size === 0) {
    throw new Error("Configure at least one API key.");
  }
  const adminKey = Buffer.from(options.adminKey || loadAdminKey(), "utf8");
  if (adminKey.length < 16 || (process.env.NODE_ENV === "production" && adminKey.length < 32)) {
    throw new Error("The admin key must contain at least 32 characters in production.");
  }
  for (const operatorKey of operators.values()) {
    if (adminKey.length === operatorKey.length && crypto.timingSafeEqual(adminKey, operatorKey)) {
      throw new Error("The owner admin key must be different from every operator API key.");
    }
  }

  function authenticate(req) {
    const header = req.headers.authorization || "";
    const match = /^Bearer ([^\s]+)$/.exec(header);
    if (!match) {
      throw new ApiError(401, "unauthorized", "Provide a valid Bearer API key.");
    }

    const supplied = Buffer.from(match[1], "utf8");
    for (const [operatorId, expected] of operators) {
      if (supplied.length === expected.length && crypto.timingSafeEqual(supplied, expected)) {
        return operatorId;
      }
    }
    throw new ApiError(401, "unauthorized", "Provide a valid Bearer API key.");
  }

  function authenticateAdmin(req) {
    const header = req.headers.authorization || "";
    const match = /^Bearer ([^\s]+)$/.exec(header);
    if (!match) {
      throw new ApiError(401, "unauthorized", "Provide a valid admin Bearer key.");
    }

    const supplied = Buffer.from(match[1], "utf8");
    if (supplied.length !== adminKey.length || !crypto.timingSafeEqual(supplied, adminKey)) {
      throw new ApiError(401, "unauthorized", "Provide a valid admin Bearer key.");
    }
  }

  function getWallet(operatorId, playerId) {
    const key = `${operatorId}:${playerId}`;
    let wallet = wallets.get(key);
    if (!wallet) {
      if (wallets.size >= MAX_WALLETS) {
        throw new ApiError(503, "wallet_capacity", "Sandbox wallet capacity is full; retry later.");
      }
      wallet = {
        operatorId,
        playerId,
        currency: "KES",
        balanceMinor: toMinor(startingBalance),
        reservedPayoutMinor: 0,
        createdAt: new Date(now()).toISOString()
      };
      wallets.set(key, wallet);
    }
    return wallet;
  }

  function walletResponse(wallet) {
    return {
      playerId: wallet.playerId,
      currency: wallet.currency,
      balance: fromMinor(wallet.balanceMinor),
      mode: "sandbox"
    };
  }

  const revenue = {
    settledBets: 0,
    totalWageredMinor: 0,
    totalPayoutMinor: 0
  };

  function recordSettlement(bet) {
    if (bet.revenueRecorded) {
      return;
    }
    revenue.settledBets += 1;
    revenue.totalWageredMinor += bet.stakeMinor;
    revenue.totalPayoutMinor += bet.payoutMinor;
    bet.revenueRecorded = true;
  }

  function revenueResponse() {
    return {
      mode: "sandbox",
      realMoney: false,
      currency: "KES",
      settledBets: revenue.settledBets,
      totalWagered: fromMinor(revenue.totalWageredMinor),
      totalPayout: fromMinor(revenue.totalPayoutMinor),
      netRevenue: fromMinor(revenue.totalWageredMinor - revenue.totalPayoutMinor),
      targetHouseEdgePercent: PLATFORM_EDGE_BPS / 100
    };
  }

  function validateBetInput(body) {
    const playerId = validatePlayerId(body.playerId);
    validateStake(body.stake);
    if (body.game !== "coin" && body.game !== "crash") {
      throw new ApiError(400, "invalid_game", "game must be either 'coin' or 'crash'.");
    }
    if (body.game === "coin" && body.choice !== "Heads" && body.choice !== "Tails") {
      throw new ApiError(400, "invalid_choice", "Coin bets require choice to be 'Heads' or 'Tails'.");
    }
    if (body.game === "crash" && body.choice !== undefined) {
      throw new ApiError(400, "invalid_choice", "Crash bets do not accept a choice.");
    }
    return { playerId, game: body.game, stake: body.stake, choice: body.choice };
  }

  function currentMultiplier(bet, at = now()) {
    const elapsedSeconds = Math.max(0, (at - bet.startedAt) / 1000);
    return Math.floor(Math.exp(elapsedSeconds * CRASH_GROWTH_PER_SECOND) * 100) / 100;
  }

  function serializeBet(bet) {
    const response = {
      id: bet.id,
      playerId: bet.playerId,
      game: bet.game,
      stake: fromMinor(bet.stakeMinor),
      status: bet.status,
      createdAt: new Date(bet.createdAt).toISOString()
    };
    if (bet.game === "coin") {
      response.choice = bet.choice;
      response.result = bet.result;
    }
    if (bet.game === "crash" && bet.status === "open") {
      response.multiplier = currentMultiplier(bet);
    }
    if (bet.status !== "open") {
      response.payout = fromMinor(bet.payoutMinor);
      response.settledAt = new Date(bet.settledAt).toISOString();
      if (bet.game === "crash") {
        response.multiplier = bet.multiplier;
      }
    }
    response.wallet = walletResponse(getWallet(bet.operatorId, bet.playerId));
    return response;
  }

  function settleCrashLoss(bet) {
    clearCrashTimer(bet.id);
    bet.status = "lost";
    bet.payoutMinor = 0;
    bet.multiplier = bet.crashAt;
    bet.settledAt = now();
    const wallet = getWallet(bet.operatorId, bet.playerId);
    wallet.reservedPayoutMinor -= bet.maxPayoutMinor;
    bet.maxPayoutMinor = 0;
    recordSettlement(bet);
  }

  function placeBet(operatorId, input) {
    if (bets.size >= MAX_BETS) {
      throw new ApiError(503, "bet_capacity", "Sandbox bet capacity is full; retry later.");
    }
    const wallet = getWallet(operatorId, input.playerId);
    const stakeMinor = input.stake * KES_MINOR_UNITS;
    if (wallet.balanceMinor < stakeMinor) {
      throw new ApiError(409, "insufficient_funds", "The sandbox wallet balance is too low.");
    }

    const bet = {
      id: crypto.randomUUID(),
      operatorId,
      playerId: input.playerId,
      game: input.game,
      stakeMinor,
      status: "open",
      createdAt: now(),
      payoutMinor: 0
    };

    if (input.game === "coin") {
      bet.choice = input.choice;
      bet.result = randomInt(0, 2) === 0 ? "Heads" : "Tails";
      bet.status = "settled";
      bet.payoutMinor = bet.choice === bet.result
        ? Math.floor((stakeMinor * (20000 - 2 * PLATFORM_EDGE_BPS)) / 10000)
        : 0;
      bet.settledAt = now();
      if (wallet.balanceMinor - stakeMinor + wallet.reservedPayoutMinor + bet.payoutMinor > MAX_BALANCE_MINOR) {
        throw new ApiError(409, "balance_limit", "Sandbox wallet balance limit reached.");
      }
      wallet.balanceMinor = wallet.balanceMinor - stakeMinor + bet.payoutMinor;
      recordSettlement(bet);
    } else {
      const sample = randomInt(0, 1000000000) / 1000000000;
      bet.startedAt = now();
      bet.netStakeMinor = stakeMinor - Math.round((stakeMinor * PLATFORM_EDGE_BPS) / 10000);
      bet.maxPayoutMinor = Math.floor(bet.netStakeMinor * 50);
      bet.crashAt = Math.min(50, Math.max(1.01, Math.floor((1 / (1 - sample)) * 100) / 100));
      if (wallet.balanceMinor - stakeMinor + wallet.reservedPayoutMinor + bet.maxPayoutMinor > MAX_BALANCE_MINOR) {
        throw new ApiError(409, "balance_limit", "Sandbox wallet balance limit reached.");
      }
      wallet.balanceMinor -= stakeMinor;
      wallet.reservedPayoutMinor += bet.maxPayoutMinor;
    }

    bets.set(bet.id, bet);
    if (bet.game === "crash") {
      const crashDelay = Math.ceil(Math.log(bet.crashAt) / CRASH_GROWTH_PER_SECOND * 1000);
      const timer = setTimeout(() => {
        crashTimers.delete(bet.id);
        if (bet.status === "open") settleCrashLoss(bet);
      }, Math.min(crashDelay, 2147483647));
      timer.unref?.();
      crashTimers.set(bet.id, timer);
    }
    return serializeBet(bet);
  }

  function cashOut(operatorId, betId) {
    const bet = bets.get(betId);
    if (!bet || bet.operatorId !== operatorId) {
      throw new ApiError(404, "bet_not_found", "Bet was not found.");
    }
    if (bet.game !== "crash") {
      throw new ApiError(409, "invalid_bet_state", "Only crash bets can be cashed out.");
    }
    if (bet.status !== "open") {
      throw new ApiError(409, "invalid_bet_state", "This bet has already been settled.");
    }

    const multiplier = currentMultiplier(bet);
    if (multiplier >= bet.crashAt) {
      settleCrashLoss(bet);
      return serializeBet(bet);
    }

    clearCrashTimer(bet.id);

    bet.status = "cashed_out";
    bet.multiplier = multiplier;
    bet.payoutMinor = Math.floor(bet.netStakeMinor * multiplier);
    bet.settledAt = now();
    const wallet = getWallet(operatorId, bet.playerId);
    wallet.reservedPayoutMinor -= bet.maxPayoutMinor;
    bet.maxPayoutMinor = 0;
    wallet.balanceMinor += bet.payoutMinor;
    recordSettlement(bet);
    return serializeBet(bet);
  }

  function sweepIdempotency() {
    const cutoff = now() - IDEMPOTENCY_TTL_MS;
    for (const [key, record] of idempotency) {
      if (record.createdAt <= cutoff) {
        idempotency.delete(key);
      }
    }
  }

  const crashTimers = new Map();
  function clearCrashTimer(betId) {
    const timer = crashTimers.get(betId);
    if (timer) clearTimeout(timer);
    crashTimers.delete(betId);
  }

  function runIdempotent(req, res, operatorId, method, pathname, body, status, action) {
    const clientKey = validateIdempotencyKey(req.headers["idempotency-key"]);
    const scope = `${operatorId}:${clientKey}`;
    const fingerprint = stableStringify({ method, pathname, body });
    sweepIdempotency();

    const cached = idempotency.get(scope);
    if (cached) {
      if (cached.fingerprint !== fingerprint) {
        throw new ApiError(409, "idempotency_conflict", "This Idempotency-Key was already used with a different request.");
      }
      jsonResponse(res, cached.status, cached.body);
      return;
    }
    if (idempotency.size >= MAX_IDEMPOTENCY_ENTRIES) {
      throw new ApiError(503, "idempotency_capacity", "Sandbox idempotency storage is full; retry later.");
    }

    let resultStatus = status;
    let result;
    try {
      result = action();
    } catch (error) {
      if (!(error instanceof ApiError) || error.status >= 500) {
        throw error;
      }
      resultStatus = error.status;
      result = { error: { code: error.code, message: error.message } };
    }

    idempotency.set(scope, {
      fingerprint,
      status: resultStatus,
      body: result,
      createdAt: now()
    });
    jsonResponse(res, resultStatus, result);
  }

  async function handle(req, res) {
    let url;
    try {
      url = new URL(req.url, "http://localhost");
    } catch {
      throw new ApiError(400, "invalid_url", "Request URL is invalid.");
    }
    const segments = url.pathname.split("/").filter(Boolean);

    if (req.method === "GET" && url.pathname === "/admin/v1/revenue") {
      authenticateAdmin(req);
      jsonResponse(res, 200, revenueResponse());
      return;
    }

    if (req.method === "GET" && url.pathname === "/healthz") {
      jsonResponse(res, 200, { status: "ok", mode: "sandbox", realMoney: false });
      return;
    }

    if (!url.pathname.startsWith(`${API_PREFIX}/`)) {
      await serveStatic(url.pathname, res);
      return;
    }

    const operatorId = authenticate(req);

    if (req.method === "GET" && url.pathname === `${API_PREFIX}/games`) {
      jsonResponse(res, 200, {
        mode: "sandbox",
        currency: "KES",
        games: [
          { id: "coin", choices: ["Heads", "Tails"], winningPayoutMultiplier: 1.9, houseEdgePercent: 5 },
          { id: "crash", minimumMultiplier: 1.01, maximumMultiplier: 50, feePercent: 5, targetHouseEdgePercent: 5 }
        ]
      });
      return;
    }

    if (segments.length === 4 && segments[0] === "api" && segments[1] === "v1" &&
        segments[2] === "wallets" && req.method === "GET") {
      const playerId = validatePlayerId(decodePathSegment(segments[3]));
      jsonResponse(res, 200, walletResponse(getWallet(operatorId, playerId)));
      return;
    }

    if (segments.length === 5 && segments[0] === "api" && segments[1] === "v1" &&
        segments[2] === "wallets" && segments[4] === "top-ups" && req.method === "POST") {
      const playerId = validatePlayerId(decodePathSegment(segments[3]));
      const body = await readJson(req);
      if (!Number.isSafeInteger(body.amount) || body.amount < 10 || body.amount > 1000 || body.amount % 10 !== 0) {
        throw new ApiError(400, "invalid_amount", "amount must be an integer from 10 to 1000 KES in increments of 10.");
      }
      runIdempotent(req, res, operatorId, req.method, url.pathname, body, 200, () => {
        const wallet = getWallet(operatorId, playerId);
        const amountMinor = body.amount * KES_MINOR_UNITS;
        if (wallet.balanceMinor + wallet.reservedPayoutMinor + amountMinor > MAX_BALANCE_MINOR) {
          throw new ApiError(409, "balance_limit", "Sandbox wallet balance limit reached.");
        }
        wallet.balanceMinor += amountMinor;
        return walletResponse(wallet);
      });
      return;
    }

    if (req.method === "POST" && url.pathname === `${API_PREFIX}/bets`) {
      const body = await readJson(req);
      const input = validateBetInput(body);
      runIdempotent(req, res, operatorId, req.method, url.pathname, body, 201, () => placeBet(operatorId, input));
      return;
    }

    if (segments.length === 4 && segments[0] === "api" && segments[1] === "v1" &&
        segments[2] === "bets" && req.method === "GET") {
      const bet = bets.get(decodePathSegment(segments[3]));
      if (!bet || bet.operatorId !== operatorId) {
        throw new ApiError(404, "bet_not_found", "Bet was not found.");
      }
      if (bet.game === "crash" && bet.status === "open" && currentMultiplier(bet) >= bet.crashAt) {
        settleCrashLoss(bet);
      }
      jsonResponse(res, 200, serializeBet(bet));
      return;
    }

    if (segments.length === 5 && segments[0] === "api" && segments[1] === "v1" &&
        segments[2] === "bets" && segments[4] === "cashout" && req.method === "POST") {
      const betId = decodePathSegment(segments[3]);
      const body = await readJson(req, true);
      if (Object.keys(body).length !== 0) {
        throw new ApiError(400, "invalid_body", "Cashout requests do not accept a body.");
      }
      runIdempotent(req, res, operatorId, req.method, url.pathname, body, 200, () => cashOut(operatorId, betId));
      return;
    }

    throw new ApiError(404, "not_found", "API route was not found.");
  }

  async function serveStatic(pathname, res) {
    let decodedPath;
    try {
      decodedPath = decodeURIComponent(pathname);
    } catch {
      throw new ApiError(400, "invalid_path", "Request path is invalid.");
    }
    const requestedPath = decodedPath === "/" ? "/index.html" : decodedPath;
    const filePath = path.resolve(PUBLIC_DIR, `.${requestedPath}`);
    if (!filePath.startsWith(`${PUBLIC_DIR}${path.sep}`)) {
      throw new ApiError(404, "not_found", "Page was not found.");
    }

    let content;
    try {
      content = await fs.promises.readFile(filePath);
    } catch (error) {
      if (error.code === "ENOENT" || error.code === "EISDIR") {
        throw new ApiError(404, "not_found", "Page was not found.");
      }
      throw error;
    }

    const contentType = path.extname(filePath) === ".html" ? "text/html; charset=utf-8" : "application/octet-stream";
    res.writeHead(200, {
      "Content-Type": contentType,
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
      "Referrer-Policy": "no-referrer"
    });
    res.end(content);
  }

  return http.createServer((req, res) => {
    handle(req, res).catch((error) => {
      if (error instanceof ApiError) {
        errorResponse(res, error.status, error.code, error.message);
        return;
      }
      console.error("Unhandled Spinnix API error:", error);
      if (!res.headersSent) {
        errorResponse(res, 500, "internal_error", "An unexpected server error occurred.");
      } else {
        res.destroy(error);
      }
    });
  }).on("connection", (socket) => {
    socket.setNoDelay(true);
  }).on("clientError", (_error, socket) => {
    if (socket.writable) socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
  });
}

if (require.main === module) {
  if (process.env.SPINNIX_MODE && process.env.SPINNIX_MODE !== "sandbox") {
    throw new Error("This implementation is sandbox-only and cannot run in another mode.");
  }
  const host = process.env.SPINNIX_HOST || "127.0.0.1";
  validateBindHost(host);
  const port = Number(process.env.PORT || 4173);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("PORT must be an integer from 1 to 65535.");
  }
  const server = createServer();
  server.requestTimeout = 15000;
  server.headersTimeout = 10000;
  server.keepAliveTimeout = 5000;
  server.maxRequestsPerSocket = 1000;
  server.on("error", (error) => {
    console.error("Spinnix server error:", error);
    process.exitCode = 1;
  });
  server.listen(port, host, () => {
    console.log(`Spinnix sandbox API and demo listening at http://${host}:${port}`);
  });
  const shutdown = () => {
    server.close((error) => {
      if (error) {
        console.error("Spinnix shutdown error:", error);
        process.exitCode = 1;
      }
    });
    const forceClose = setTimeout(() => server.closeAllConnections?.(), 10000);
    forceClose.unref();
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

module.exports = { createServer, loadApiKeys, loadAdminKey, validateBindHost };
