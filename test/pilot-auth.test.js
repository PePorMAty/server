const { test } = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const express = require("express");
const { Pool } = require("pg");
const { lockTestDb } = require("./helpers/pg");
const { migrate } = require("../db/migrate");
const { PILOT_WORKSPACE } = require("../db/graphScopes");
const { createPilotAuth } = require("../routes/auth/auth");
const { hashPassword, configFromEnv } = require("../routes/auth/security");
const { createPgStore, setStore } = require("../routes/graph-files/store");
const { indexGraph } = require("../routes/knowledge/graphIndex");

const origin = "https://pilot.example.test";
const secret = "test key only; not used for any deployed service";
const pgUrl = process.env.TEST_DATABASE_URL;

test("пилот работает только при настроенном HTTPS origin и ключе JWT", () => {
  assert.equal(configFromEnv({}), null);
  assert.throws(() => configFromEnv({ PILOT_AUTH_ORIGIN: "http://pilot.example.test", JWT_SECRET: secret }));
  assert.throws(() => configFromEnv({ PILOT_AUTH_ORIGIN: origin, JWT_SECRET: "short" }));
  assert.deepEqual(configFromEnv({ PILOT_AUTH_ORIGIN: origin, JWT_SECRET: secret }), { origin, secret });
});

test("приглашения, JWT, ротация и доступ к пилотному графу в PostgreSQL", { skip: !pgUrl }, async (t) => {
  const pool = new Pool({ connectionString: pgUrl, max: 5 });
  const unlock = await lockTestDb(pool);
  const id = `pilot-${randomUUID()}.json`;
  const suffix = randomUUID();
  const ownerEmail = `owner-${suffix}@example.test`;
  const editorEmail = `editor-${suffix}@example.test`;
  const viewerEmail = `viewer-${suffix}@example.test`;
  const otherEmail = `other-${suffix}@example.test`;
  const emails = [ownerEmail, editorEmail, viewerEmail, otherEmail];
  const password = "test passphrase only";
  t.after(async () => {
    await pool.query("DELETE FROM app.graphs WHERE id = $1", [id]);
    await pool.query("DELETE FROM app.users WHERE email = ANY($1)", [emails]);
    setStore(null);
    await unlock();
    await pool.end();
  });
  await migrate(pool);
  const hash = await hashPassword(password);
  const { rows: [owner] } = await pool.query(
    "INSERT INTO app.users (email, name, password_hash, site_role) VALUES ($1, 'Owner', $3, 'admin'), ($2, 'Other', $3, 'user') RETURNING id",
    [ownerEmail, otherEmail, hash],
  );
  const publicStore = createPgStore({ pool });
  setStore(publicStore);
  await createPgStore({ pool, workspaceId: PILOT_WORKSPACE }).createGraph(id, {
    meta: { name: "Пилот" }, graph: { nodes: [{ id: "p", type: "product", data: { label: "Тестовый узел" } }], edges: [] }, state: {},
  });
  await pool.query("INSERT INTO app.graph_access (graph_id, user_id, role) VALUES ($1, $2, 'owner')", [id, owner.id]);
  assert.equal(await publicStore.getGraph(id), null);
  assert.equal(await indexGraph(pool, id), 0);

  const app = express();
  const pilot = createPilotAuth({ config: { origin, secret }, pool });
  app.use(express.json());
  app.use("/api/auth", pilot.router);
  app.use("/api/graph-files/:id", pilot.guardGraph);
  app.use("/api/graph-files", require("../routes/graph-files/graph-files"), require("../routes/graph-files/bookmarks"));
  const server = app.listen(0, "127.0.0.1");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await new Promise((resolve) => server.once("listening", resolve));
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const graph = `/graph-files/${id}`;
  const send = (path, { method = "GET", body, cookie, from = origin } = {}) => fetch(base + path, {
    method,
    headers: { Origin: from, ...(cookie ? { Cookie: cookie } : {}), ...(body ? { "Content-Type": "application/json" } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const cookies = (res) => res.headers.getSetCookie().map((value) => value.split(";")[0]).join("; ");
  const login = (email) => send("/auth/login", { method: "POST", body: { email, password } });
  assert.equal((await send(graph)).status, 401);
  assert.equal((await send(`/graph-files/ignored%2F${id}/bookmarks`)).status, 401);
  assert.equal((await (await send("/graph-files")).json()).data.some((item) => item.id === id), false);

  const ownerLogin = await login(ownerEmail);
  assert.equal(ownerLogin.status, 200);
  assert.equal((await ownerLogin.json()).user.siteRole, "admin");
  for (const value of ownerLogin.headers.getSetCookie()) assert.match(value, /HttpOnly; Secure; SameSite=Strict/i);
  const ownerCookies = cookies(ownerLogin);
  assert.equal((await send(graph, { cookie: cookies(await login(otherEmail)) })).status, 404);

  async function invite(email, role) {
    const result = await send("/auth/invites", { method: "POST", cookie: ownerCookies, body: { graphId: id, email, role } });
    assert.equal(result.status, 201);
    return (await result.json()).invite;
  }
  const editorInvite = await invite(editorEmail, "editor");
  const register = (email, token) => send("/auth/register", { method: "POST", body: { name: "Participant", email, password, invite: token } });
  assert.equal((await register(otherEmail, editorInvite)).status, 400);
  const editorRegistration = await register(editorEmail, editorInvite);
  assert.equal(editorRegistration.status, 200);
  assert.equal((await editorRegistration.json()).user.siteRole, "user");
  assert.equal((await register(editorEmail, editorInvite)).status, 400);
  const editor = cookies(editorRegistration);
  const viewer = cookies(await register(viewerEmail, await invite(viewerEmail, "viewer")));

  assert.equal((await (await send(graph, { cookie: viewer })).json()).pilotRole, "viewer");
  assert.equal((await send(graph + "/bookmarks", { cookie: viewer })).status, 200);
  assert.equal((await send(graph, { method: "PATCH", cookie: viewer, body: { name: "forbidden" } })).status, 403);
  assert.equal((await send(graph, { method: "DELETE", cookie: editor })).status, 403);
  assert.equal((await send(graph, { method: "PUT", cookie: editor, body: { nodes: [], edges: [] } })).status, 400);
  assert.equal((await send(graph, { method: "PUT", cookie: editor, body: { nodes: [], edges: [], version: 1 } })).status, 200);
  assert.equal((await send(graph, { method: "PUT", cookie: editor, body: { nodes: [], edges: [], version: 1 } })).status, 409);
  assert.equal((await send(graph + "/bookmarks/p", { method: "PUT", cookie: editor, body: { label: "Узел" } })).status, 201);
  assert.equal((await send(graph, { method: "PATCH", from: "https://other.example.test", cookie: editor, body: { name: "forbidden" } })).status, 403);

  const rotated = await send("/auth/refresh", { method: "POST", cookie: editor, body: {} });
  assert.equal(rotated.status, 200);
  const next = cookies(rotated);
  assert.notEqual(next, editor);
  assert.equal((await send("/auth/refresh", { method: "POST", cookie: editor, body: {} })).status, 401);
  assert.equal((await send(graph, { cookie: next })).status, 401);
  assert.equal((await send("/auth/logout", { method: "POST", cookie: viewer, body: {} })).status, 204);
  assert.equal((await send(graph, { cookie: viewer })).status, 401);
});
