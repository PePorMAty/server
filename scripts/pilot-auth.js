require("dotenv").config();
const { randomUUID } = require("node:crypto");
const { getPool } = require("../db/pool");
const { LIBRARY_WORKSPACE, PILOT_WORKSPACE } = require("../db/graphScopes");
const { transaction } = require("../routes/auth/store");
const { emailOf, hashPassword, nameOf, validEmail, validPassword } = require("../routes/auth/security");

async function addAdmin(pool, email, name) {
  if (!validEmail(email) || !name || process.stdin.isTTY) throw new Error("Укажите почту, имя и передайте пароль через stdin.");
  let password = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) {
    password += chunk;
    if (password.length > 130) throw new Error("Пароль слишком длинный.");
  }
  password = password.replace(/\r?\n$/, "");
  if (!validPassword(password)) throw new Error("Пароль должен содержать от 12 до 128 символов.");
  const { rowCount } = await pool.query(
    `INSERT INTO app.users (email, name, password_hash, site_role) VALUES ($1, $2, $3, 'admin')
     ON CONFLICT (email) DO NOTHING`, [email, name, await hashPassword(password)],
  );
  if (!rowCount) throw new Error("Учётная запись уже существует.");
  console.log("Учётная запись администратора создана.");
}

async function copyGraph(pool, sourceId, ownerEmail, name) {
  if (!sourceId || !validEmail(ownerEmail)) throw new Error("Укажите ID графа библиотеки и почту владельца.");
  const id = `pilot-${randomUUID()}.json`;
  await transaction(pool, async (client) => {
    const { rows: [owner] } = await client.query("SELECT id FROM app.users WHERE email = $1 AND disabled_at IS NULL", [ownerEmail]);
    if (!owner) throw new Error("Активный владелец с такой почтой не найден.");
    const { rows: [original] } = await client.query(
      `SELECT content, name, node_count FROM app.graphs g WHERE id = $1 AND deleted_at IS NULL AND
       (g.workspace_id = $2 OR EXISTS (SELECT 1 FROM app.graph_access a WHERE a.graph_id = g.id AND a.user_id = $3 AND a.role = 'owner'))`,
      [sourceId, LIBRARY_WORKSPACE, owner.id],
    );
    if (!original) throw new Error("Граф библиотеки не найден.");
    const title = name || `${original.name} · пилот`;
    const now = new Date().toISOString();
    const content = { ...original.content, meta: { ...original.content.meta, name: title, createdAt: now, updatedAt: now, version: 1 } };
    await client.query(
      `INSERT INTO app.graphs (id, name, content, node_count, workspace_id, created_by, updated_by, live_sync)
       VALUES ($1, $2, $3, $4, $5, $6, $6, true)`, [id, title, content, original.node_count, PILOT_WORKSPACE, owner.id],
    );
    await client.query("INSERT INTO app.graph_access (graph_id, user_id, role) VALUES ($1, $2, 'owner')", [id, owner.id]);
  });
  console.log(id);
}

async function disableUser(pool, email) {
  if (!validEmail(email)) throw new Error("Укажите почту пользователя.");
  await transaction(pool, async (client) => {
    const { rows: [user] } = await client.query("UPDATE app.users SET disabled_at = now() WHERE email = $1 RETURNING id", [email]);
    if (!user) throw new Error("Пользователь не найден.");
    await client.query("UPDATE app.auth_sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL", [user.id]);
  });
  console.log("Учётная запись и её сессии отключены.");
}

async function claimLibrary(pool, email) {
  if (!validEmail(email)) throw new Error("Укажите почту администратора.");
  const count = await transaction(pool, async (client) => {
    await client.query("SELECT pg_advisory_xact_lock(91650378)");
    const { rows: [admin] } = await client.query(
      "SELECT id FROM app.users WHERE email = $1 AND site_role = 'admin' AND disabled_at IS NULL", [email],
    );
    if (!admin) throw new Error("Активный администратор с такой почтой не найден.");
    const { rowCount } = await client.query(
      `INSERT INTO app.graph_access (graph_id, user_id, role)
       SELECT g.id, $1, 'owner' FROM app.graphs g WHERE g.workspace_id = $2
         AND NOT EXISTS (SELECT 1 FROM app.graph_access a WHERE a.graph_id = g.id AND a.role = 'owner')
       ON CONFLICT (graph_id, user_id) DO UPDATE SET role = 'owner'`, [admin.id, PILOT_WORKSPACE],
    );
    return rowCount;
  });
  console.log(`Графов назначено администратору: ${count}.`);
}

const [, , command, first, second, third] = process.argv;
const pool = getPool();
(async () => {
  try {
    if (command === "add-admin") await addAdmin(pool, emailOf(first), nameOf(second));
    else if (command === "copy-graph") await copyGraph(pool, first, emailOf(second), nameOf(third));
    else if (command === "disable-user") await disableUser(pool, emailOf(first));
    else if (command === "claim-library") await claimLibrary(pool, emailOf(first));
    else throw new Error("Команды: add-admin <почта> <имя>, copy-graph <ID> <почта> [имя], disable-user <почта>, claim-library <почта>.");
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
})();
