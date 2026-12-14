const { createHash, randomBytes } = require("node:crypto");
const argon2 = require("argon2");
const jwt = require("jsonwebtoken");

const ACCESS_SECONDS = 15 * 60;
const SESSION_MS = 30 * 24 * 60 * 60 * 1000;
const ISSUER = "graph-pilot";
const ACCESS = "authtoken";
const REFRESH = "refreshToken";
const COOKIE = { httpOnly: true, sameSite: "strict", secure: true };
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const randomToken = () => randomBytes(32).toString("base64url");
const hashToken = (token) => createHash("sha256").update(token).digest();

function cookie(req, key) {
  const prefix = `${key}=`;
  return (req.headers.cookie ?? "").split(";").map((part) => part.trim()).find((part) => part.startsWith(prefix))?.slice(prefix.length) ?? "";
}

function accessClaims(req, secret) {
  try {
    const claims = jwt.verify(cookie(req, ACCESS), secret, { algorithms: ["HS256"], issuer: ISSUER });
    return UUID.test(claims.sub) && UUID.test(claims.sid) ? claims : null;
  } catch {
    return null;
  }
}

function setCookies(res, session, secret) {
  const remaining = new Date(session.expires_at).getTime() - Date.now();
  const seconds = Math.min(ACCESS_SECONDS, Math.max(1, Math.floor(remaining / 1000)));
  const token = jwt.sign({ sid: session.id }, secret, { algorithm: "HS256", issuer: ISSUER, subject: session.user_id, expiresIn: seconds });
  res.cookie(ACCESS, token, { ...COOKIE, path: "/api", maxAge: seconds * 1000 });
  res.cookie(REFRESH, session.refresh, { ...COOKIE, path: "/api/auth", maxAge: Math.max(0, remaining) });
}

function clearCookies(res) {
  res.clearCookie(ACCESS, { ...COOKIE, path: "/api" });
  res.clearCookie(REFRESH, { ...COOKIE, path: "/api/auth" });
}

const emailOf = (value) => typeof value === "string" ? value.trim().toLowerCase().slice(0, 255) : "";
const validEmail = (email) => email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
const validPassword = (password) => typeof password === "string" && password.length >= 12 && password.length <= 128;
const nameOf = (value) => typeof value === "string" ? value.trim().slice(0, 100) : "";
const hashPassword = (value) => argon2.hash(value, { type: argon2.argon2id, memoryCost: 19456, timeCost: 2, parallelism: 1 });

function configFromEnv(env = process.env) {
  if (!env.PILOT_AUTH_ORIGIN) return null;
  const origin = new URL(env.PILOT_AUTH_ORIGIN);
  if (origin.protocol !== "https:" || origin.origin !== env.PILOT_AUTH_ORIGIN || Buffer.byteLength(env.JWT_SECRET ?? "") < 32) {
    throw new Error("PILOT_AUTH_ORIGIN requires an HTTPS origin and JWT_SECRET of at least 32 bytes");
  }
  return { origin: origin.origin, secret: env.JWT_SECRET };
}

module.exports = {
  ACCESS, REFRESH, SESSION_MS, TOKEN, accessClaims, clearCookies, configFromEnv, cookie, emailOf, hashPassword, hashToken,
  nameOf, randomToken, setCookies, validEmail, validPassword, verifyPassword: argon2.verify,
};
