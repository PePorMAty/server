const express = require("express");
const { PILOT_WORKSPACE, liveSyncAvailable } = require("../../db/graphScopes");
const { safeId } = require("../graph-files/utils");
const { createPgStore } = require("../graph-files/store/pg");
const { createAuthStore } = require("./store");
const {
  REFRESH, TOKEN, accessClaims, clearCookies, cookie, emailOf, hashPassword,
  randomToken, setCookies, validEmail, validPassword, verifyPassword,
} = require("./security");

const authFailure = (res) => res.status(401).json({ error: "Войдите в аккаунт.", code: "session_expired" });
const missingGraph = (res) => res.status(404).json({ error: "Graph not found" });
const write = (req) => req.method !== "GET" && req.method !== "HEAD";
const profileText = (value, limit) => {
  if (typeof value !== "string" || /[\x00-\x1f\x7f]/.test(value)) return null;
  const normalized = value.trim().replace(/\s+/g, " ");
  return normalized.length <= limit ? normalized : null;
};
const tokenOf = (token) => typeof token === "string" && TOKEN.test(token) ? token : null;
const graphIdOf = (raw) => typeof raw === "string" && raw.length <= 255 && safeId(raw) === raw && raw.endsWith(".json") ? raw : null;
const uuid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;

function limiter(max, windowMs) {
  const entries = new Map();
  return (req, res, next) => {
    const now = Date.now();
    if (entries.size >= 1000) {
      for (const [key, entry] of entries) if (entry.until <= now) entries.delete(key);
    }
    const ip = req.ip || "unknown";
    let entry = entries.get(ip);
    if (!entry || entry.until <= now) {
      if (!entry && entries.size >= 1000) return res.status(429).json({ error: "Слишком много запросов. Попробуйте позже." });
      entry = { count: 0, until: now + windowMs };
      entries.set(ip, entry);
    }
    if (++entry.count > max) return res.status(429).json({ error: "Слишком много запросов. Попробуйте позже." });
    next();
  };
}

function createPilotAuth({ config, pool }) {
  const router = express.Router();
  const auth = config && createAuthStore(pool);
  const pilotGraphs = config && createPgStore({ pool, workspaceId: PILOT_WORKSPACE });
  const correctOrigin = (req) => req.get("origin") === config.origin;
  const currentUser = async (req) => {
    const claims = accessClaims(req, config.secret);
    return claims ? auth.sessionUser(claims) : null;
  };
  const requireUser = async (req, res, next) => {
    if (!config) return authFailure(res);
    req.pilotUser = await currentUser(req);
    if (!req.pilotUser) return authFailure(res);
    next();
  };
  const sendSession = (res, loggedIn) => {
    setCookies(res, loggedIn.session, config.secret);
    res.json({ user: loggedIn.user });
  };

  router.use((req, res, next) => {
    res.set("Cache-Control", "no-store");
    if (!config) return res.status(404).json({ error: "Вход пока недоступен." });
    if (write(req) && !correctOrigin(req)) return res.status(403).json({ error: "Источник запроса не разрешён." });
    next();
  });

  const loginAttempts = limiter(30, 5 * 60_000);
  const sessionRequests = limiter(120, 60_000);
  let dummyHash;
  router.post("/login", loginAttempts, async (req, res) => {
    const email = emailOf(req.body?.email);
    const password = req.body?.password;
    if (!validEmail(email) || !validPassword(password)) return res.status(401).json({ error: "Почта или пароль неверны." });
    const user = await auth.findUser(email);
    if (!user) dummyHash ??= hashPassword(randomToken());
    const matches = await verifyPassword(user?.password_hash ?? await dummyHash, password);
    if (!user || !matches) return res.status(401).json({ error: "Почта или пароль неверны." });
    const result = await auth.login(user);
    if (!result) return authFailure(res);
    sendSession(res, result);
  });

  router.post("/register", loginAttempts, async (req, res) => {
    const email = emailOf(req.body?.email);
    const name = profileText(req.body?.name, 100);
    const organization = profileText(req.body?.organization ?? "", 160);
    const token = tokenOf(req.body?.invite);
    const password = req.body?.password;
    if (!validEmail(email) || !name || organization === null || !validPassword(password) || !token) {
      return res.status(400).json({ error: "Нужны имя, почта, приглашение и пароль от 12 до 128 символов." });
    }
    const invalid = () => res.status(400).json({ error: "Регистрация недоступна. Проверьте приглашение и почту. Если аккаунт уже есть, войдите и примите приглашение." });
    if (!await auth.activeInvite(token, email)) return invalid();
    const result = await auth.register({ token, email, name, organization, passwordHash: await hashPassword(password) });
    if (!result) return invalid();
    sendSession(res, result);
  });

  router.get("/me", requireUser, (req, res) => res.json({ user: req.pilotUser }));

  router.post("/profile", requireUser, async (req, res) => {
    const name = profileText(req.body?.name, 100);
    const organization = profileText(req.body?.organization, 160);
    if (!name || organization === null) return res.status(400).json({ error: "Укажите имя до 100 символов и организацию до 160 символов." });
    const user = await auth.updateProfile(req.pilotUser.id, name, organization);
    if (!user) return authFailure(res);
    res.json({ user });
  });

  router.post("/refresh", sessionRequests, async (req, res) => {
    const token = tokenOf(cookie(req, REFRESH));
    const result = token ? await auth.refresh(token) : null;
    if (!result) {
      clearCookies(res);
      return authFailure(res);
    }
    sendSession(res, result);
  });

  router.post("/logout", async (req, res) => {
    await auth.logout(accessClaims(req, config.secret), tokenOf(cookie(req, REFRESH)));
    clearCookies(res);
    res.status(204).end();
  });

  async function listGraphs(req, res) {
    const data = await pilotGraphs.listGraphs({ memberId: req.pilotUser.id });
    res.json({ success: true, data, count: data.length });
  }

  router.get("/pilot-graphs", requireUser, listGraphs);

  router.get("/graph-access/:id", requireUser, async (req, res) => {
    const graphId = graphIdOf(req.params.id);
    const sharing = graphId && await auth.graphSharing(graphId, req.pilotUser.id);
    if (!sharing) return missingGraph(res);
    res.json({ data: sharing.members, liveSync: { enabled: sharing.liveSync, available: liveSyncAvailable() } });
  });

  router.get("/graph-access/:id/me", requireUser, async (req, res) => {
    const graphId = graphIdOf(req.params.id);
    if (!graphId) return missingGraph(res);
    const access = await auth.graphAccess(graphId, req.pilotUser.id);
    res.json({ role: access?.role ?? null, liveSync: Boolean(access?.liveSync && liveSyncAvailable()) });
  });

  router.post("/graph-access/:id/live-sync", requireUser, async (req, res) => {
    const graphId = graphIdOf(req.params.id);
    if (!graphId) return missingGraph(res);
    const { enabled } = req.body ?? {};
    if (typeof enabled !== "boolean") return res.status(400).json({ error: "Укажите состояние синхронизации." });
    if (!liveSyncAvailable()) return res.status(503).json({ error: "Синхронизация в реальном времени отключена на сервере." });
    if (!await auth.setGraphLiveSync(graphId, req.pilotUser.id, enabled)) return missingGraph(res);
    res.json({ enabled, available: true });
  });

  router.post("/graph-access/:id/revoke-all", requireUser, async (req, res) => {
    const graphId = graphIdOf(req.params.id);
    if (!graphId || !await auth.changeGraphAccess({ graphId, ownerId: req.pilotUser.id })) return missingGraph(res);
    res.status(204).end();
  });

  router.post("/graph-access/:id/:userId", requireUser, async (req, res) => {
    const graphId = graphIdOf(req.params.id);
    const { userId } = req.params;
    const { role } = req.body ?? {};
    if (!graphId || !uuid.test(userId)) return missingGraph(res);
    if (role !== null && role !== "editor" && role !== "viewer") {
      return res.status(400).json({ error: "Укажите роль участника или отзовите доступ." });
    }
    if (!await auth.changeGraphAccess({ graphId, ownerId: req.pilotUser.id, userId, role })) return missingGraph(res);
    res.status(204).end();
  });

  router.post("/invites", loginAttempts, requireUser, async (req, res) => {
    const { graphId, role } = req.body ?? {};
    const email = emailOf(req.body?.email);
    if (!graphIdOf(graphId) || !["editor", "viewer"].includes(role) || !validEmail(email)) {
      return res.status(400).json({ error: "Укажите граф, почту и роль участника." });
    }
    const result = await auth.issueInvite({ graphId, email, role, actor: req.pilotUser.id });
    if (!result) return missingGraph(res);
    res.status(201).json(result);
  });

  router.get("/invite-notifications", requireUser, async (req, res) => {
    res.json({ data: await auth.inviteNotifications(req.pilotUser) });
  });

  router.post("/invite-notifications/:id/accept", loginAttempts, requireUser, async (req, res) => {
    const { id } = req.params;
    if (!uuid.test(id) || !await auth.acceptInviteNotification(id, req.pilotUser)) {
      return res.status(404).json({ error: "Приглашение недоступно или уже принято." });
    }
    res.status(204).end();
  });

  router.post("/accept-invite", loginAttempts, requireUser, async (req, res) => {
    const token = tokenOf(req.body?.invite);
    if (!token || !await auth.acceptInvite(token, req.pilotUser)) {
      return res.status(400).json({ error: "Приглашение истекло, уже использовано или предназначено для другой почты." });
    }
    res.status(204).end();
  });

  async function guardLibrary(req, res, next) {
    res.set("Cache-Control", "no-store");
    if (!config) return authFailure(res);
    if (write(req) && !correctOrigin(req)) return res.status(403).json({ error: "Источник запроса не разрешён." });
    req.pilotUser = await currentUser(req);
    if (!req.pilotUser) return authFailure(res);
    req.actor = req.pilotUser.id;
    req.graphStore = pilotGraphs;
    next();
  }

  async function guardGraph(req, res, next) {
    if (req.method === "POST" && req.params.id === "save" && req.path === "/") return next();
    const graphId = safeId(req.params.id);
    const access = graphId && await auth.graphAccess(graphId, req.pilotUser.id);
    if (!access) return missingGraph(res);
    const { role } = access;
    if ((role === "viewer" && write(req)) || (role !== "owner" && req.method === "DELETE" && req.path === "/")) {
      return res.status(403).json({ error: "Недостаточно прав для этой правки." });
    }
    req.pilotRole = role;
    req.liveSync = access.liveSync && liveSyncAvailable();
    next();
  }

  function guardAdmin(req, res, next) {
    if (req.pilotUser.siteRole !== "admin") return res.status(403).json({ error: "Недостаточно прав." });
    next();
  }

  async function chatParticipants(req, graphId, connected) {
    if (!config || !graphIdOf(graphId)) return null;
    const user = await currentUser(req);
    if (!user) return null;
    const rows = await auth.graphParticipants(graphId, user.id);
    if (!rows.length) return null;
    const presenceAvailable = rows[0].liveSync && liveSyncAvailable();
    return {
      presenceAvailable,
      participants: rows.map(({ id, name, role }) => ({
        name, role, isYou: id === user.id,
        ...(presenceAvailable && { connected: connected.has(id) }),
      })),
    };
  }

  return { router, guardLibrary, guardGraph, guardAdmin, listGraphs, chatParticipants };
}

module.exports = { createPilotAuth };
