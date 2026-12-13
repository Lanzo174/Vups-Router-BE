import jwt from "jsonwebtoken";
import { ipKeyGenerator, rateLimit } from "express-rate-limit";
import connectToDatabase from "./db.js";
import User from "./user.js";
import { SESSION_COOKIE, SESSION_TTL_MS } from "./session.js";

export { SESSION_COOKIE, SESSION_TTL_MS };

export function isProduction() {
  return process.env.NODE_ENV === "production";
}

export function getJwtSecret() {
  const secret = process.env.JWT_SECRET;
  if (secret && secret.length >= 32) return secret;
  if (process.env.NODE_ENV === "test") return "test-jwt-secret-with-at-least-32-characters";
  return null;
}

export function sessionCookieOptions() {
  return {
    httpOnly: true,
    secure: isProduction(),
    sameSite: "lax",
    path: "/",
    maxAge: SESSION_TTL_MS
  };
}

function legacyCookieOptions() {
  return {
    ...sessionCookieOptions(),
    sameSite: "none",
    partitioned: true,
    maxAge: undefined
  };
}

export function setSessionCookie(res, token) {
  res.cookie(SESSION_COOKIE, token, sessionCookieOptions());
}

export function clearSessionCookie(res) {
  res.clearCookie(SESSION_COOKIE, { ...sessionCookieOptions(), maxAge: undefined });
  if (isProduction()) res.clearCookie(SESSION_COOKIE, legacyCookieOptions());
}

export function extractBearerToken(req) {
  const header = req.get("authorization");
  if (!header) return null;
  const [scheme, token] = header.split(" ");
  return scheme?.toLowerCase() === "bearer" && token ? token : null;
}

function sessionCookieTokens(req) {
  const tokens = [];
  const raw = req.get("cookie") || req.headers?.cookie || "";
  for (const part of String(raw).split(";")) {
    const separator = part.indexOf("=");
    if (separator < 0 || part.slice(0, separator).trim() !== SESSION_COOKIE) continue;
    const value = part.slice(separator + 1).trim();
    if (!value) continue;
    try {
      tokens.push(decodeURIComponent(value));
    } catch {
      tokens.push(value);
    }
  }
  const parsed = req.cookies?.[SESSION_COOKIE];
  if (Array.isArray(parsed)) tokens.push(...parsed);
  else if (parsed) tokens.push(parsed);
  return [...new Set(tokens.filter(Boolean))];
}

export async function requireAuth(req, res, next) {
  const tokens = [...new Set([extractBearerToken(req), ...sessionCookieTokens(req)].filter(Boolean))];
  if (tokens.length === 0) return res.status(401).json({ message: "Sign in to continue." });
  const secret = getJwtSecret();
  if (!secret) return res.status(500).json({ message: "Authentication is not configured on the server." });

  let payload = null;
  for (const token of tokens) {
    try {
      payload = jwt.verify(token, secret);
      break;
    } catch {
      // Try any remaining duplicate cookie before treating the session as expired.
    }
  }
  if (!payload) {
    clearSessionCookie(res);
    return res.status(401).json({ message: "Your session expired. Please sign in again." });
  }

  try {
    await connectToDatabase();
    const user = await User.findById(payload.sub).select("name email aiEnabled passwordChangedAt");
    if (!user) {
      clearSessionCookie(res);
      return res.status(401).json({ message: "Your account no longer exists. Please sign up again." });
    }
    if (user.passwordChangedAt && payload.iat && payload.iat * 1000 < user.passwordChangedAt.getTime()) {
      clearSessionCookie(res);
      return res.status(401).json({ message: "Your password was changed. Please sign in again." });
    }
    req.user = user;
    req.userId = user.id;
    req.sessionPayload = payload;
    return next();
  } catch (error) {
    return next(error);
  }
}

export function requireAdmin(req, res, next) {
  const admins = (process.env.ADMIN_EMAILS || "")
    .split(",")
    .map(value => value.trim().toLowerCase())
    .filter(Boolean);
  const email = String(req.user?.email || "").toLowerCase();
  if (admins.length === 0 || !admins.includes(email)) {
    return res.status(403).json({ message: "Administrator access is required." });
  }
  return next();
}

export function verifyOrigin(allowed) {
  const isAllowed = typeof allowed === "function"
    ? allowed
    : origin => allowed.has(String(origin || "").replace(/\/+$/, ""));
  return function originGuard(req, res, next) {
    if (["GET", "HEAD", "OPTIONS"].includes(req.method)) return next();
    const origin = req.get("origin");
    if (!origin) return next();
    if (isAllowed(origin)) return next();
    return res.status(403).json({ message: "Request blocked: origin not allowed." });
  };
}

export function requireJsonBody(req, res, next) {
  if (!["POST", "PUT", "PATCH", "DELETE"].includes(req.method)) return next();
  const length = Number(req.get("content-length") || 0);
  const transfer = req.get("transfer-encoding");
  if (length === 0 && !transfer) return next();
  const type = req.get("content-type") || "";
  if (type.toLowerCase().startsWith("application/json")) return next();
  return res.status(415).json({ message: "Requests must use application/json." });
}

function rateLimitOptions(defaultLimit, message) {
  return {
    windowMs: 15 * 60 * 1000,
    limit: Number(process.env.RATE_LIMIT_MAX || defaultLimit),
    standardHeaders: true,
    legacyHeaders: false,
    message: { message }
  };
}

export const authRateLimiter = rateLimit(
  rateLimitOptions(30, "Too many authentication attempts. Please wait 15 minutes and try again.")
);

// Apps poll a pending browser sign-in every few seconds for up to ten minutes.
export const desktopAuthPollRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: Number(process.env.DESKTOP_AUTH_RATE_LIMIT_MAX || 600),
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: "Too many sign-in checks. Wait a moment and try again." }
});

export const chatRateLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: Number(process.env.CHAT_RATE_LIMIT_MAX || 30),
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: "Too many chat requests. Please slow down and try again shortly." }
});

// Checking a model's availability is not a chat: it is one small probe, and a
// library of a thousand models is checked a few at a time. The ceiling that
// protects a provider is the number of probes in flight, which the client
// holds to ten; this only stops one account from asking for the whole library
// in a single burst.
export const modelCheckRateLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: Number(process.env.MODEL_CHECK_RATE_LIMIT_MAX || 600),
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: "Too many availability checks. Please wait a moment and try again." }
});

export const vupsGalaxRateLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: Number(process.env.VUPS_CHAT_RATE_LIMIT_MAX || 30),
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: req => `${req.userId || "anonymous"}:${ipKeyGenerator(req.ip)}`,
  message: { message: "Too many Vups v3 Galax requests. Please slow down and try again shortly." }
});

export const imageGenerationRateLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: Number(process.env.IMAGE_GENERATION_RATE_LIMIT_MAX || 5),
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: req => `${req.userId || "anonymous"}:${ipKeyGenerator(req.ip)}`,
  message: { message: "Too many image generation requests. Please wait a minute and try again." }
});

// Settings reads and writes get separate buckets. The chat/combo surfaces
// read providers+models on mount (and the unfocused models listing refreshes
// the active provider's catalogue), so one shared 60/15min bucket throttled
// normal navigation into a "Combo could not load" outage. Reads stay
// generous; mutations keep the strict limit.
export const settingsReadRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: Number(process.env.SETTINGS_READ_RATE_LIMIT_MAX || 600),
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: req => `${req.userId || "anonymous"}:${ipKeyGenerator(req.ip)}`,
  message: { message: "Too many settings requests. Please wait and try again." }
});

export const settingsWriteRateLimiter = rateLimit(
  rateLimitOptions(60, "Too many settings requests. Please wait and try again.")
);

export function settingsRateLimiter(req, res, next) {
  const limiter = req.method === "GET" || req.method === "HEAD"
    ? settingsReadRateLimiter
    : settingsWriteRateLimiter;
  return limiter(req, res, next);
}

export const forgotPasswordRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: Number(process.env.PASSWORD_RESET_RATE_LIMIT_MAX || 10),
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: "Too many password reset requests. Please wait 15 minutes and try again.", state: "rate_limited" }
});

export const verifyCodeRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: Number(process.env.VERIFY_CODE_RATE_LIMIT_MAX || 20),
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: "Too many code verification attempts. Please wait 15 minutes and try again.", state: "rate_limited" }
});

export const resetPasswordRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: Number(process.env.PASSWORD_RESET_ATTEMPT_LIMIT_MAX || 20),
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: "Too many password reset attempts. Please wait 15 minutes and try again.", state: "rate_limited" }
});
