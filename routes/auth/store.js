const { SESSION_MS, hashToken, randomToken } = require("./security");
const { PILOT_WORKSPACE } = require("../../db/graphScopes");
const INVITE_NOTIFICATION_LIMIT = 100;
const userView = ({ id, name, email, site_role, organization, created_at, last_login_at }) => ({
  id, name, email, siteRole: site_role, organization, createdAt: created_at, lastLoginAt: last_login_at,
});
const profileFields = "id, email, name, site_role, organization, created_at, last_login_at";

async function transaction(pool, run) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await run(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function newRefresh(client, session) {
  const refresh = randomToken();
  await client.query("INSERT INTO app.auth_refresh_tokens (token_hash, session_id) VALUES ($1, $2)", [hashToken(refresh), session.id]);
  return { ...session, refresh };
}

async function newSession(client, userId) {
  const { rows: [session] } = await client.query(
    "INSERT INTO app.auth_sessions (user_id, expires_at) VALUES ($1, $2) RETURNING id, user_id, expires_at",
    [userId, new Date(Date.now() + SESSION_MS)],
  );
  return newRefresh(client, session);
}

async function inviteOf(db, hash, email, forUpdate = false) {
  const query = `SELECT i.token_hash, i.graph_id, i.role FROM app.graph_invites i JOIN app.graphs g ON g.id = i.graph_id
     JOIN app.graph_access a ON a.graph_id = i.graph_id AND a.user_id = i.invited_by AND a.role = 'owner'
     JOIN app.users owner_user ON owner_user.id = i.invited_by AND owner_user.disabled_at IS NULL
     WHERE i.token_hash = $1 AND i.email = $2 AND i.expires_at > now() AND i.accepted_at IS NULL
       AND g.workspace_id = $3 AND g.deleted_at IS NULL`;
  const params = [hash, email, PILOT_WORKSPACE];
  const { rows: [invite] } = await db.query(query, params);
  if (!invite || !forUpdate) return invite;
  // Same lock as graph writes and access changes. Recheck after waiting.
  await lockGraph(db, invite.graph_id);
  const { rows: [locked] } = await db.query(query + " FOR UPDATE OF i", params);
  return locked;
}

const lockGraph = (db, id) => db.query("SELECT pg_advisory_xact_lock(hashtext($1))", [id]);

async function consumeInvite(db, invite, userId) {
  const { rowCount: joined } = await db.query(
    "INSERT INTO app.graph_access (graph_id, user_id, role) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING",
    [invite.graph_id, userId, invite.role],
  );
  await db.query("UPDATE app.graph_invites SET accepted_at = now() WHERE token_hash = $1", [invite.token_hash]);
  if (joined) await db.query(
    `UPDATE app.graphs g SET live_sync = true
     WHERE g.id = $1 AND NOT g.live_sync AND NOT EXISTS (
       SELECT 1 FROM app.graph_access a WHERE a.graph_id = g.id AND a.role <> 'owner' AND a.user_id <> $2
     )`,
    [invite.graph_id, userId],
  );
}

function createAuthStore(pool) {
  return {
    async findUser(email) {
      const { rows } = await pool.query("SELECT * FROM app.users WHERE email = $1 AND disabled_at IS NULL", [email]);
      return rows[0];
    },
    async sessionUser(claims) {
      const { rows: [user] } = await pool.query(
        `SELECT u.id, u.name, u.email, u.site_role, u.organization, u.created_at, u.last_login_at FROM app.auth_sessions s JOIN app.users u ON u.id = s.user_id
         WHERE s.id = $1 AND s.user_id = $2 AND s.expires_at > now() AND s.revoked_at IS NULL AND u.disabled_at IS NULL`,
        [claims.sid, claims.sub],
      );
      return user ? userView(user) : null;
    },
    async activeInvite(token, email) {
      return Boolean(await inviteOf(pool, hashToken(token), email));
    },
    async register({ token, email, name, organization, passwordHash }) {
      return transaction(pool, async (client) => {
        const invite = await inviteOf(client, hashToken(token), email, true);
        if (!invite) return null;
        const { rows: [user] } = await client.query(
          `INSERT INTO app.users (email, name, organization, password_hash, last_login_at) VALUES ($1, $2, $3, $4, now())
           ON CONFLICT (email) DO NOTHING RETURNING ${profileFields}`, [email, name, organization, passwordHash],
        );
        if (!user) return null;
        await consumeInvite(client, invite, user.id);
        return { user: userView(user), session: await newSession(client, user.id) };
      });
    },
    async login(user) {
      return transaction(pool, async (client) => {
        const { rows: [loggedIn] } = await client.query(
          `UPDATE app.users SET last_login_at = now() WHERE id = $1 AND disabled_at IS NULL RETURNING ${profileFields}`,
          [user.id],
        );
        return loggedIn ? { user: userView(loggedIn), session: await newSession(client, user.id) } : null;
      });
    },
    async updateProfile(id, name, organization) {
      const { rows: [user] } = await pool.query(
        `UPDATE app.users SET name = $2, organization = $3 WHERE id = $1 AND disabled_at IS NULL RETURNING ${profileFields}`,
        [id, name, organization],
      );
      return user ? userView(user) : null;
    },
    async refresh(token) {
      return transaction(pool, async (client) => {
        // Lock the session before re-reading the presented token. A concurrent
        // rotation or logout must be visible before this request can issue anything.
        const key = hashToken(token);
        const { rows: [session] } = await client.query(
          `SELECT s.id, s.user_id, s.expires_at, s.revoked_at, u.disabled_at, u.email, u.name, u.site_role, u.organization, u.created_at, u.last_login_at
           FROM app.auth_refresh_tokens t JOIN app.auth_sessions s ON s.id = t.session_id
           JOIN app.users u ON u.id = s.user_id
           WHERE t.token_hash = $1 FOR UPDATE OF s`, [key],
        );
        if (!session || session.revoked_at || session.disabled_at || new Date(session.expires_at) <= new Date()) return null;
        const { rowCount } = await client.query(
          "UPDATE app.auth_refresh_tokens SET used_at = now() WHERE token_hash = $1 AND used_at IS NULL", [key],
        );
        if (rowCount === 0) {
          await client.query("UPDATE app.auth_sessions SET revoked_at = now() WHERE id = $1", [session.id]);
          return null;
        }
        return { user: userView({ ...session, id: session.user_id }), session: await newRefresh(client, session) };
      });
    },
    async logout(claims, token) {
      if (claims) await pool.query("UPDATE app.auth_sessions SET revoked_at = now() WHERE id = $1 AND user_id = $2", [claims.sid, claims.sub]);
      else if (token) await pool.query(
        `UPDATE app.auth_sessions s SET revoked_at = now() FROM app.auth_refresh_tokens t
         WHERE s.id = t.session_id AND t.token_hash = $1`, [hashToken(token)],
      );
    },
    async issueInvite({ graphId, email, role, actor }) {
      const token = randomToken();
      const hash = hashToken(token);
      return transaction(pool, async (client) => {
        await lockGraph(client, graphId);
        // Сначала проверяем право приглашать. Лента привязана к учётной записи,
        // её пополнение и ограничение размера сериализуем по адресату.
        const { rowCount } = await client.query(
          `INSERT INTO app.graph_invites (token_hash, graph_id, email, role, invited_by, expires_at)
           SELECT $1, g.id, $3, $4, $5, now() + interval '3 days' FROM app.graphs g JOIN app.graph_access a ON a.graph_id = g.id
           WHERE g.id = $2 AND g.workspace_id = $6 AND g.deleted_at IS NULL AND a.user_id = $5 AND a.role = 'owner'`,
          [hash, graphId, email, role, actor, PILOT_WORKSPACE],
        );
        if (!rowCount) return null;
        const { rows: [recipient] } = await client.query(
          "SELECT id FROM app.users WHERE email = $1 AND disabled_at IS NULL FOR NO KEY UPDATE", [email],
        );
        if (recipient) {
          await client.query("INSERT INTO app.graph_invite_notifications (user_id, invite_hash, created_at) VALUES ($1, $2, clock_timestamp())", [recipient.id, hash]);
          await client.query(
            `DELETE FROM app.graph_invite_notifications WHERE id IN (
               SELECT id FROM app.graph_invite_notifications WHERE user_id = $1
               ORDER BY created_at DESC, id DESC OFFSET $2
             )`, [recipient.id, INVITE_NOTIFICATION_LIMIT],
          );
        }
        return { invite: token, notified: Boolean(recipient) };
      });
    },
    async acceptInvite(token, user) {
      return transaction(pool, async (client) => {
        const invite = await inviteOf(client, hashToken(token), user.email, true);
        if (!invite) return false;
        await consumeInvite(client, invite, user.id);
        return true;
      });
    },
    async inviteNotifications(user) {
      const { rows } = await pool.query(
        `SELECT n.id, g.name AS "graphName", sender.name AS "senderName", i.role, n.created_at AS "createdAt",
                CASE WHEN i.accepted_at IS NOT NULL OR m.user_id IS NOT NULL THEN 'accepted'
                     WHEN i.expires_at <= now() OR sender.disabled_at IS NOT NULL OR a.user_id IS NULL THEN 'expired'
                     ELSE 'pending' END AS status
         FROM app.graph_invite_notifications n JOIN app.graph_invites i ON i.token_hash = n.invite_hash
         JOIN app.graphs g ON g.id = i.graph_id JOIN app.users sender ON sender.id = i.invited_by
         LEFT JOIN app.graph_access a ON a.graph_id = g.id AND a.user_id = i.invited_by AND a.role = 'owner'
         LEFT JOIN app.graph_access m ON m.graph_id = g.id AND m.user_id = n.user_id
         WHERE n.user_id = $1 AND i.email = $2 AND g.workspace_id = $3 AND g.deleted_at IS NULL
         ORDER BY n.created_at DESC, n.id DESC LIMIT $4`, [user.id, user.email, PILOT_WORKSPACE, INVITE_NOTIFICATION_LIMIT],
      );
      return rows;
    },
    async acceptInviteNotification(id, user) {
      return transaction(pool, async (client) => {
        const { rows: [notification] } = await client.query(
          "SELECT invite_hash FROM app.graph_invite_notifications WHERE id = $1 AND user_id = $2", [id, user.id],
        );
        if (!notification) return false;
        const invite = await inviteOf(client, notification.invite_hash, user.email, true);
        if (!invite) return false;
        await consumeInvite(client, invite, user.id);
        return true;
      });
    },
    async graphAccess(graphId, userId) {
      const { rows } = await pool.query(
        `SELECT a.role, g.live_sync AS "liveSync" FROM app.graph_access a JOIN app.graphs g ON g.id = a.graph_id
         WHERE a.graph_id = $1 AND a.user_id = $2 AND g.workspace_id = $3 AND g.deleted_at IS NULL`,
        [graphId, userId, PILOT_WORKSPACE],
      );
      return rows[0] ?? null;
    },
    async graphParticipants(graphId, userId) {
      const { rows } = await pool.query(
        `SELECT u.id, u.name, member.role, g.live_sync AS "liveSync"
         FROM app.graphs g JOIN app.graph_access requester ON requester.graph_id = g.id AND requester.user_id = $2
         JOIN app.graph_access member ON member.graph_id = g.id
         JOIN app.users u ON u.id = member.user_id AND u.disabled_at IS NULL
         WHERE g.id = $1 AND g.workspace_id = $3 AND g.deleted_at IS NULL
         ORDER BY CASE member.role WHEN 'owner' THEN 0 WHEN 'editor' THEN 1 ELSE 2 END, u.name, u.id`,
        [graphId, userId, PILOT_WORKSPACE],
      );
      return rows;
    },
    async graphSharing(graphId, ownerId) {
      const access = await this.graphAccess(graphId, ownerId);
      if (access?.role !== "owner") return null;
      const { rows } = await pool.query(
        `SELECT u.id, u.name, u.email, m.role FROM app.graph_access m JOIN app.users u ON u.id = m.user_id
         WHERE m.graph_id = $1 AND u.disabled_at IS NULL
           AND EXISTS (SELECT 1 FROM app.graph_access a WHERE a.graph_id = m.graph_id AND a.user_id = $2 AND a.role = 'owner')
         ORDER BY m.role = 'owner' DESC, u.name, u.email`, [graphId, ownerId],
      );
      return { members: rows, liveSync: access.liveSync };
    },
    async setGraphLiveSync(graphId, ownerId, enabled) {
      return transaction(pool, async (client) => {
        await lockGraph(client, graphId);
        const { rowCount } = await client.query(
          `UPDATE app.graphs g SET live_sync = $3
           WHERE g.id = $1 AND g.workspace_id = $4 AND g.deleted_at IS NULL
             AND EXISTS (SELECT 1 FROM app.graph_access a WHERE a.graph_id = g.id AND a.user_id = $2 AND a.role = 'owner')`,
          [graphId, ownerId, enabled, PILOT_WORKSPACE],
        );
        return rowCount > 0;
      });
    },
    async changeGraphAccess({ graphId, ownerId, userId = null, role = null }) {
      return transaction(pool, async (client) => {
        await lockGraph(client, graphId);
        const { rowCount: owned } = await client.query(
          `SELECT 1 FROM app.graph_access a JOIN app.graphs g ON g.id = a.graph_id
           WHERE g.id = $1 AND a.user_id = $2 AND a.role = 'owner'
             AND g.workspace_id = $3 AND g.deleted_at IS NULL`,
          [graphId, ownerId, PILOT_WORKSPACE],
        );
        if (!owned) return false;

        if (userId) {
          const { rows: [member] } = await client.query(
            `SELECT u.email FROM app.graph_access a JOIN app.users u ON u.id = a.user_id
             WHERE a.graph_id = $1 AND a.user_id = $2 AND a.role IN ('editor', 'viewer')`,
            [graphId, userId],
          );
          if (!member) return false;
          if (role) {
            await client.query("UPDATE app.graph_access SET role = $3 WHERE graph_id = $1 AND user_id = $2", [graphId, userId, role]);
          } else {
            await client.query("DELETE FROM app.graph_access WHERE graph_id = $1 AND user_id = $2", [graphId, userId]);
          }
          await client.query(
            `UPDATE app.graph_invites SET expires_at = now()
             WHERE graph_id = $1 AND email = $2 AND accepted_at IS NULL AND expires_at > now()`,
            [graphId, member.email],
          );
        } else {
          await client.query("DELETE FROM app.graph_access WHERE graph_id = $1 AND role IN ('editor', 'viewer')", [graphId]);
          await client.query(
            "UPDATE app.graph_invites SET expires_at = now() WHERE graph_id = $1 AND accepted_at IS NULL AND expires_at > now()",
            [graphId],
          );
        }
        return true;
      });
    },
  };
}

module.exports = { createAuthStore, transaction };
