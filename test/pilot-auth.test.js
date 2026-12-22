const { test } = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { once } = require("node:events");
const { readFileSync } = require("node:fs");
const path = require("node:path");
const express = require("express");
const { WebSocket } = require("ws");
const { Pool } = require("pg");
const { lockTestDb } = require("./helpers/pg");
const { migrate } = require("../db/migrate");
const { PILOT_WORKSPACE } = require("../db/graphScopes");
const { createPilotAuth } = require("../routes/auth/auth");
const { createAuthStore } = require("../routes/auth/store");
const { hashPassword, configFromEnv } = require("../routes/auth/security");
const { createPgStore, setStore } = require("../routes/graph-files/store");
const { indexGraph } = require("../routes/knowledge/graphIndex");
const { createGraphLive } = require("../routes/graph-files/live");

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
  const liveFlag = process.env.GRAPH_LIVE_SYNC;
  process.env.GRAPH_LIVE_SYNC = "1";
  const sockets = [];
  t.after(() => {
    for (const socket of sockets) socket.terminate();
    if (liveFlag === undefined) delete process.env.GRAPH_LIVE_SYNC;
    else process.env.GRAPH_LIVE_SYNC = liveFlag;
  });
  const pool = new Pool({ connectionString: pgUrl, max: 5 });
  const unlock = await lockTestDb(pool);
  const id = `shared-${randomUUID()}.json`;
  const legacyId = `legacy-${randomUUID()}.json`;
  const orphanId = `orphan-${randomUUID()}.json`;
  const createdIds = [id, legacyId, orphanId];
  const suffix = randomUUID();
  const ownerEmail = `owner-${suffix}@example.test`;
  const editorEmail = `editor-${suffix}@example.test`;
  const viewerEmail = `viewer-${suffix}@example.test`;
  const otherEmail = `other-${suffix}@example.test`;
  const emails = [ownerEmail, editorEmail, viewerEmail, otherEmail];
  const password = "test passphrase only";
  t.after(async () => {
    await pool.query("DELETE FROM app.graphs WHERE id = ANY($1)", [createdIds]);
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
  const libraryMigration = readFileSync(path.join(__dirname, "../db/migrations/006_private_library.sql"), "utf8");
  await publicStore.createGraph(legacyId, { meta: { name: "Существующий граф" }, graph: { nodes: [], edges: [] }, state: {} });
  await publicStore.whenIndexed();
  await pool.query(libraryMigration);
  assert.equal(await publicStore.getGraph(legacyId), null);
  assert.equal((await pool.query("SELECT role FROM app.graph_access WHERE graph_id = $1 AND user_id = $2", [legacyId, owner.id])).rows[0]?.role, "owner");
  await pool.query("UPDATE app.users SET site_role = 'admin' WHERE email = $1", [otherEmail]);
  await publicStore.createGraph(orphanId, { meta: { name: "Граф без владельца" }, graph: { nodes: [], edges: [] }, state: {} });
  await publicStore.whenIndexed();
  await pool.query(libraryMigration);
  assert.equal(await publicStore.getGraph(orphanId), null);
  assert.equal((await pool.query("SELECT role FROM app.graph_access WHERE graph_id = $1", [orphanId])).rowCount, 0);
  await createPgStore({ pool, workspaceId: PILOT_WORKSPACE }).createGraph(id, {
    meta: { name: "Пилот" }, graph: { nodes: [{ id: "p", type: "product", data: { label: "Тестовый узел" } }], edges: [] }, state: {},
  }, { actor: owner.id });
  assert.equal(await publicStore.getGraph(id), null);
  assert.equal(await indexGraph(pool, id), 0);

  const app = express();
  const pilot = createPilotAuth({ config: { origin, secret }, pool });
  const live = createGraphLive({ config: { origin, secret }, pool });
  app.locals.refreshGraphLive = live.refreshRoom;
  app.use(express.json());
  app.use("/api/auth", pilot.router);
  app.use("/api/graph-files", pilot.guardLibrary);
  app.use("/api/graph-files/:id", pilot.guardGraph);
  app.use("/api/graph-files", live.router, require("../routes/graph-files/graph-files"), require("../routes/graph-files/bookmarks"),
    require("../routes/graph-files/material-balances"), require("../routes/graph-files/history"));
  const server = app.listen(0, "127.0.0.1");
  live.attach(server);
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await new Promise((resolve) => server.once("listening", resolve));
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const graph = `/graph-files/${id}`;
  const access = `/auth/graph-access/${id}`;
  const send = (path, { method = "GET", body, cookie, from = origin } = {}) => fetch(base + path, {
    method,
    headers: { Origin: from, ...(cookie ? { Cookie: cookie } : {}), ...(body ? { "Content-Type": "application/json" } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const cookies = (res) => res.headers.getSetCookie().map((value) => value.split(";")[0]).join("; ");
  const login = (email) => send("/auth/login", { method: "POST", body: { email, password } });
  const toggleSync = (cookie, enabled) => send(access + "/live-sync", { method: "POST", cookie, body: { enabled } });
  assert.equal((await send(graph)).status, 401);
  assert.equal((await send(`/graph-files/ignored%2F${id}/bookmarks`)).status, 401);
  assert.equal((await send("/graph-files")).status, 401);
  assert.equal((await send(`/graph-files/${legacyId}`)).status, 401);

  const ownerLogin = await login(ownerEmail);
  assert.equal(ownerLogin.status, 200);
  assert.equal((await ownerLogin.json()).user.siteRole, "admin");
  for (const value of ownerLogin.headers.getSetCookie()) assert.match(value, /HttpOnly; Secure; SameSite=Strict/i);
  const ownerCookies = cookies(ownerLogin);
  const otherCookies = cookies(await login(otherEmail));
  assert.equal((await send(graph, { cookie: otherCookies })).status, 404);
  assert.deepEqual((await (await send("/graph-files", { cookie: otherCookies })).json()).data, []);
  assert.equal((await (await send(`/graph-files/${legacyId}`, { cookie: ownerCookies })).json()).pilotRole, "owner");

  const newGraph = await send("/graph-files/save", { method: "POST", cookie: ownerCookies, body: { name: "Мой граф", nodes: [], edges: [] } });
  assert.equal(newGraph.status, 200);
  const { file } = await newGraph.json();
  createdIds.push(file);
  assert.equal((await (await send(`/graph-files/${file}`, { cookie: ownerCookies })).json()).pilotRole, "owner");
  assert.equal((await send(`/graph-files/${file}`, { cookie: otherCookies })).status, 404);

  async function invite(email, role) {
    const result = await send("/auth/invites", { method: "POST", cookie: ownerCookies, body: { graphId: id, email, role } });
    assert.equal(result.status, 201);
    const { invite: token, notified } = await result.json();
    assert.equal(notified, false);
    return token;
  }
  const editorInvite = await invite(editorEmail, "editor");
  const pendingList = (await (await send("/graph-files", { cookie: ownerCookies })).json()).data;
  assert.equal(pendingList.find((g) => g.id === id).shared, false);
  const register = (email, token, organization) => send("/auth/register", {
    method: "POST", body: { name: "Participant", email, password, invite: token, organization },
  });
  assert.equal((await register(otherEmail, editorInvite)).status, 400);
  assert.equal((await register(editorEmail, editorInvite, "a".repeat(161))).status, 400);
  const editorRegistration = await register(editorEmail, undefined, "  Test   Lab ");
  assert.equal(editorRegistration.status, 200);
  const profile = (await editorRegistration.json()).user;
  assert.equal(profile.siteRole, "user");
  assert.equal(profile.organization, "Test Lab");
  assert.ok(profile.createdAt && profile.lastLoginAt);
  assert.equal((await register(editorEmail, editorInvite)).status, 400);
  const editor = cookies(editorRegistration);
  const acceptLink = (cookie, invite) => send("/auth/accept-invite", { method: "POST", cookie, body: { invite } });
  assert.deepEqual((await (await send("/graph-files", { cookie: editor })).json()).data, []);
  assert.equal((await send(graph, { cookie: editor })).status, 404);
  assert.equal((await acceptLink(editor, editorInvite)).status, 204);
  assert.equal((await acceptLink(editor, editorInvite)).status, 400);
  const updateProfile = (body) => send("/auth/profile", { method: "POST", cookie: editor, body });
  assert.equal((await updateProfile({ name: " ", organization: "" })).status, 400);
  assert.equal((await updateProfile({ name: " Participant ", organization: "New Lab", siteRole: "admin" })).status, 200);
  const editedProfile = (await (await send("/auth/me", { cookie: editor })).json()).user;
  assert.equal(editedProfile.organization, "New Lab");
  assert.equal(editedProfile.siteRole, "user");
  assert.equal((await (await send(graph, { cookie: editor })).json()).liveSync, true);
  assert.equal((await toggleSync(ownerCookies, false)).status, 200);
  const viewer = cookies(await register(viewerEmail));
  const viewerToken = await invite(viewerEmail, "viewer");
  assert.deepEqual((await (await send("/auth/invite-notifications", { cookie: viewer })).json()).data, []);
  assert.equal((await acceptLink(editor, viewerToken)).status, 400);
  assert.equal((await acceptLink(viewer, viewerToken)).status, 204);
  const ownerList = (await (await send("/graph-files", { cookie: ownerCookies })).json()).data;
  assert.deepEqual(ownerList.map(({ id }) => id).sort(), [legacyId, id, file].sort());
  assert.deepEqual(ownerList.filter((g) => g.shared).map((g) => [g.id, g.pilotRole]), [[id, "owner"]]);
  assert.deepEqual((await (await send("/graph-files", { cookie: editor })).json()).data.map(({ id, pilotRole, shared }) => [id, pilotRole, shared]), [[id, "editor", true]]);
  assert.equal((await send(`/auth/graph-access/${id}`, { cookie: editor })).status, 404);
  const members = (await (await send(`/auth/graph-access/${id}`, { cookie: ownerCookies })).json()).data;
  assert.deepEqual(Object.fromEntries(members.map(({ email, role }) => [email, role])), {
    [ownerEmail]: "owner", [editorEmail]: "editor", [viewerEmail]: "viewer",
  });

  assert.equal((await (await send(graph, { cookie: viewer })).json()).pilotRole, "viewer");
  assert.equal((await send(graph + "/bookmarks", { cookie: viewer })).status, 200);
  assert.equal((await send(graph, { method: "PATCH", cookie: viewer, body: { name: "forbidden" } })).status, 403);
  assert.equal((await send(graph, { method: "DELETE", cookie: editor })).status, 403);
  assert.equal((await send(graph, { method: "PUT", cookie: editor, body: { nodes: [], edges: [] } })).status, 400);
  assert.equal((await send(graph, { method: "PUT", cookie: editor, body: { nodes: [], edges: [], version: 1 } })).status, 200);
  assert.equal((await send(graph, { method: "PUT", cookie: editor, body: { nodes: [], edges: [], version: 1 } })).status, 409);
  assert.equal((await send(graph + "/bookmarks/p", { method: "PUT", cookie: editor, body: { label: "Узел" } })).status, 201);
  assert.equal((await send(graph, { method: "PATCH", from: "https://other.example.test", cookie: editor, body: { name: "forbidden" } })).status, 403);

  const connect = (cookie, after, protocol = "2", cursors = false) => {
    const stream = new WebSocket(`ws://127.0.0.1:${server.address().port}/api/graph-files/live-events?id=${id}&after=${after}&protocol=${protocol}${cursors ? "&cursors=1" : ""}`, { headers: { Origin: origin, Cookie: cookie } });
    sockets.push(stream);
    return stream;
  };
  const waitForMessages = (stream, accept) => new Promise((resolve, reject) => {
    const messages = [];
    const timeout = setTimeout(() => reject(new Error("Нет ожидаемого обновления графа")), 5000);
    const onMessage = (raw) => {
      messages.push(JSON.parse(raw));
      if (!accept(messages)) return;
      clearTimeout(timeout);
      stream.off("message", onMessage);
      resolve(messages);
    };
    stream.on("message", onMessage);
  });
  const done = (messages) => messages.some((message) => message.type === "ready");
  assert.equal((await (await send(graph, { cookie: editor })).json()).liveSync, false);
  assert.deepEqual((await (await send(access, { cookie: ownerCookies })).json()).liveSync, { enabled: false, available: true });
  assert.equal((await toggleSync(editor, true)).status, 404);
  assert.equal((await toggleSync(ownerCookies, "true")).status, 400);
  assert.equal((await once(connect(ownerCookies, 2), "close"))[0], 4404);
  assert.deepEqual(await (await toggleSync(ownerCookies, true)).json(), { enabled: true, available: true });
  assert.deepEqual(await (await send(access + "/me", { cookie: editor })).json(), { role: "editor", liveSync: true });
  const ownerStream = connect(ownerCookies, 2);
  const editorStream = connect(editor, 2);
  await Promise.all([waitForMessages(ownerStream, done), waitForMessages(editorStream, done)]);
  const unauthorized = connect(otherCookies, 2);
  assert.equal((await once(unauthorized, "close"))[0], 4403);
  const collectNodes = (messages) => messages.flatMap((message) => message.operations ?? []);
  const receive = [ownerStream, editorStream].map((stream) => waitForMessages(stream, (messages) => collectNodes(messages).length === 2));
  const newNode = (type) => ({ id: randomUUID(), type, position: { x: 10, y: 20 } });
  const first = newNode("product");
  const second = newNode("transformation");
  const add = (cookie, body) => send(graph + "/live-operations", { method: "POST", cookie, body });
  assert.equal((await add(viewer, first)).status, 403);
  const saved = await Promise.all([add(ownerCookies, first), add(editor, second)]);
  assert.deepEqual(saved.map((response) => response.status), [200, 200]);
  for (const messages of await Promise.all(receive)) {
    const operations = collectNodes(messages);
    assert.deepEqual(operations.map(({ version }) => version), [3, 4]);
    assert.deepEqual(operations.map(({ node }) => node.id).sort(), [first.id, second.id].sort());
  }
  assert.equal((await add(ownerCookies, first)).status, 200);
  assert.equal((await add(ownerCookies, { ...first, type: "transformation" })).status, 409);
  const addedHistory = await send(graph + "/history", { method: "POST", cookie: editor, body: {
    id: `live-${first.id}`, kind: "edit", title: "Клиентская запись",
  } });
  assert.equal(addedHistory.status, 201);
  const history = (await (await send(graph + "/history", { cookie: viewer })).json()).data;
  assert.equal(history.filter(({ id: entryId }) => entryId === `live-${first.id}`).length, 1);
  assert.equal(history.find(({ id: entryId }) => entryId === `live-${second.id}`).author.userId, profile.id);

  const cursorEditor = connect(editor, 4, "4", true);
  const cursorViewer = connect(viewer, 4, "4", true);
  const cursorReady = (messages) => messages.some(({ type, cursors }) => type === "ready" && cursors);
  await Promise.all([waitForMessages(cursorEditor, cursorReady), waitForMessages(cursorViewer, cursorReady)]);
  const position = { x: 90, y: 120, nodeId: first.id, hoverId: first.id, rx: 0.3, ry: 0.8, focus: true };
  const cursorMessage = (messages) => messages.find(({ type }) => type === "cursor");
  const remoteCursor = waitForMessages(cursorViewer, cursorMessage);
  cursorEditor.send(JSON.stringify({ type: "cursor", userId: "spoofed", position }));
  assert.deepEqual(cursorMessage(await remoteCursor), { type: "cursor", userId: profile.id, position });
  const departed = waitForMessages(cursorViewer, cursorMessage);
  cursorEditor.close();
  assert.deepEqual(cursorMessage(await departed), { type: "cursor", userId: profile.id, position: null });
  cursorViewer.close();
  const reopened = await (await send(graph, { cookie: viewer })).json();
  assert.equal(reopened.meta.version, 4);
  assert.equal(reopened.liveSync, true);
  assert.deepEqual(reopened.graph.nodes.map(({ id }) => id).sort(), [first.id, second.id].sort());
  const reconnected = await waitForMessages(connect(viewer, 2), (messages) => collectNodes(messages).length === 2);
  assert.deepEqual(collectNodes(reconnected).map(({ version }) => version), [3, 4]);
  const snapshot = await waitForMessages(connect(viewer, 1), (messages) => messages.some(({ type }) => type === "snapshot"));
  assert.deepEqual(snapshot, [{ type: "snapshot" }]);
  assert.equal((await send(graph, { method: "PUT", cookie: editor, body: { nodes: [], edges: [], version: 2 } })).status, 409);

  const disabled = once(editorStream, "close");
  assert.deepEqual(await (await toggleSync(ownerCookies, false)).json(), { enabled: false, available: true });
  assert.equal((await add(editor, newNode("product"))).status, 404);
  assert.equal((await disabled)[0], 4404);
  const afterDisable = await (await send(graph, { cookie: editor })).json();
  assert.equal(afterDisable.liveSync, false);
  assert.equal(afterDisable.meta.version, 4);
  assert.equal(afterDisable.graph.nodes.length, 2);
  assert.equal((await toggleSync(ownerCookies, true)).status, 200);

  const presenceIn = (messages) => messages.filter(({ type }) => type === "presence").at(-1)?.participants;
  const presenceOwner = connect(ownerCookies, 4, "4");
  assert.deepEqual(presenceIn(await waitForMessages(presenceOwner, done)).map(({ role }) => role), ["owner"]);
  const joined = waitForMessages(presenceOwner, (messages) => presenceIn(messages)?.some(({ role }) => role === "editor"));
  const editorTab = connect(editor, 4, "4");
  const [ownerPresence, editorPresence] = await Promise.all([joined, waitForMessages(editorTab, done)]);
  assert.deepEqual(presenceIn(ownerPresence), presenceIn(editorPresence));
  assert.ok(presenceIn(ownerPresence).every((person) => !Object.hasOwn(person, "email")));

  const editorSecondTab = connect(editor, 4, "4");
  const duplicate = presenceIn(await waitForMessages(editorSecondTab, done));
  assert.equal(duplicate.filter(({ role }) => role === "editor").length, 1);
  const firstClosed = once(editorTab, "close");
  editorTab.close();
  await firstClosed;
  const left = waitForMessages(presenceOwner, (messages) => presenceIn(messages)?.every(({ role }) => role !== "editor"));
  editorSecondTab.close();
  assert.deepEqual(presenceIn(await left).map(({ role }) => role), ["owner"]);
  presenceOwner.close();

  const viewerStream = connect(viewer, 4, "3");
  const legacyStream = connect(viewer, 4, "1");
  await Promise.all([waitForMessages(viewerStream, done), waitForMessages(legacyStream, done)]);
  const legacySnapshot = waitForMessages(legacyStream, (messages) => messages.some(({ type }) => type === "snapshot"));
  const edit = async (input, actor = editor) => {
    const operation = { id: randomUUID(), ...input };
    const received = waitForMessages(viewerStream, (messages) => collectNodes(messages).length > 0);
    const response = await add(actor, operation);
    assert.equal(response.status, 200);
    const committed = await response.json();
    assert.deepEqual(collectNodes(await received), [committed]);
    return { operation, ...committed };
  };
  const move = { kind: "move_nodes", moves: [{ id: first.id, position: { x: 90, y: 120 } }] };
  assert.equal((await add(viewer, { id: randomUUID(), ...move })).status, 403);
  const moved = await edit({ ...move, moves: [{ ...move.moves[0], expectedPosition: first.position }] });
  assert.deepEqual(moved.change, move);
  const other = { id: second.id, position: { x: 55, y: 60 }, expectedPosition: second.position };
  const rejectMove = async (input, code) => {
    const response = await add(ownerCookies, { id: randomUUID(), kind: "move_nodes", ...input });
    assert.equal(response.status, 409);
    assert.equal((await response.json()).code, code);
  };
  await rejectMove({ moves: [other, { ...first, expectedPosition: first.position }] }, "move_conflict");
  await rejectMove({ moves: [other, newNode("product")] }, "move_removed");
  await rejectMove({ moves: [other], baseVersion: moved.version - 1 }, "layout_conflict");
  assert.equal((await add(editor, { id: randomUUID(), kind: "move_nodes", moves: [{ ...other, expectedPosition: {} }] })).status, 400);
  const independent = await edit({ kind: "move_nodes", moves: [other] });
  assert.equal(independent.version, moved.version + 1);
  await rejectMove({ moves: moved.change.moves, baseVersion: moved.version }, "layout_conflict");
  assert.deepEqual(await legacySnapshot, [{ type: "snapshot" }]);
  assert.deepEqual(await (await add(editor, moved.operation)).json(), { version: moved.version, change: moved.change });
  assert.equal((await add(editor, { ...moved.operation, moves: [{ id: first.id, position: { x: 1, y: 2 } }] })).status, 409);
  const cardEdit = { kind: "edit_card", nodeId: first.id };
  const initialCard = (await (await send(graph, { cookie: editor })).json()).graph.nodes.find(({ id }) => id === first.id).data;
  await edit({ ...cardEdit, fields: { label: "Новое имя" }, expectedFields: { label: initialCard.label } });
  // An unrelated field edit can still use the value observed before the rename.
  const descriptionEdit = await edit({ ...cardEdit, fields: { description: "Первое описание" }, expectedFields: { description: "" } });
  const staleCard = await add(ownerCookies, {
    ...cardEdit, id: randomUUID(), fields: { description: "Новое описание", aggregatedDescription: "Черновик" },
    expectedFields: { description: "", aggregatedDescription: "" },
  });
  assert.equal(staleCard.status, 409);
  assert.deepEqual(await staleCard.json(), {
    code: "card_conflict",
    error: "Поле карточки изменилось, пока вы его редактировали.",
    currentFields: { description: "Первое описание", aggregatedDescription: "" },
  });
  const afterConflict = await (await send(graph, { cookie: viewer })).json();
  assert.equal(afterConflict.meta.version, descriptionEdit.version);
  assert.equal(afterConflict.graph.nodes.find(({ id }) => id === first.id).data.aggregatedDescription, undefined);
  assert.equal((await add(editor, {
    ...cardEdit, id: randomUUID(), fields: { description: "Новое описание" }, expectedFields: { label: "Новое имя" },
  })).status, 400);
  await edit({ ...cardEdit, fields: { description: "Новое описание" }, expectedFields: { description: "Первое описание" } });
  const direct = await edit({ kind: "connect", source: first.id, target: second.id });
  const newProduct = newNode("product");
  const stub = await edit({
    kind: "connect", source: first.id, target: newProduct.id, viaTransformation: true, newNode: newProduct,
  });
  assert.equal(stub.change.addedNodes.length, 2);
  assert.equal(stub.change.addedEdges.length, 2);
  const rejectStructure = async (input, code) => {
    const response = await add(ownerCookies, { ...input, id: randomUUID() });
    assert.equal(response.status, 409);
    assert.equal((await response.json()).code, code);
  };
  await rejectStructure({ kind: "remove_nodes", ids: [first.id], baseVersion: direct.version }, "structure_conflict");
  await rejectStructure({ kind: "remove_nodes", ids: [first.id, randomUUID()] }, "node_missing");
  await rejectStructure({ kind: "connect", source: second.id, target: first.id }, "edge_duplicate");
  await rejectStructure({ kind: "connect", source: first.id, target: randomUUID() }, "node_missing");
  const linked = await edit({ kind: "connect", source: newProduct.id, target: second.id, replaceEdgeId: direct.change.addedEdges[0].id });
  assert.equal(linked.change.addedEdges[0].source, newProduct.id);
  assert.equal(linked.version, stub.version + 1);
  const unlink = { kind: "remove_edge", edgeId: linked.change.addedEdges[0].id };
  await rejectStructure({ ...unlink, baseVersion: stub.version }, "structure_conflict");
  await rejectStructure({ ...direct.operation, replaceEdgeId: unlink.edgeId, baseVersion: stub.version }, "structure_conflict");
  await edit({ ...unlink, baseVersion: linked.version });
  await rejectStructure(unlink, "edge_missing");
  const removed = await edit({ kind: "remove_nodes", ids: stub.change.addedNodes.map((node) => node.id) });
  const edited = await (await send(graph, { cookie: viewer })).json();
  assert.equal(edited.meta.version, removed.version);
  assert.deepEqual(edited.graph.edges, []);
  const firstEdited = edited.graph.nodes.find((node) => node.id === first.id);
  assert.deepEqual(firstEdited.position, { x: 90, y: 120 });
  assert.equal(firstEdited.data.label, "Новое имя");
  assert.equal(firstEdited.data.description, "Новое описание");
  const removedCard = await add(editor, { id: randomUUID(), kind: "edit_card", nodeId: newProduct.id, fields: { label: "Удалённый" } });
  assert.equal(removedCard.status, 409);
  assert.equal((await removedCard.json()).code, "card_removed");

  // Two builders start on distinct branches of the same version.
  const chatProduct = { ...newNode("product"), label: "Продукт чата", baseVersion: edited.meta.version };
  assert.equal((await add(editor, { ...chatProduct, baseVersion: 0 })).status, 400);
  const addedFromChat = await edit(chatProduct);
  assert.equal((await add(editor, chatProduct)).status, 200);
  assert.equal((await add(ownerCookies, { ...chatProduct, id: randomUUID() })).status, 409);
  await edit({ kind: "remove_nodes", ids: [chatProduct.id], baseVersion: addedFromChat.version });
  const independentProduct = newNode("product");
  const start = await edit({ kind: "connect", source: second.id, target: independentProduct.id, newNode: independentProduct });
  const buildAt = (anchorId) => {
    const node = { ...newNode("transformation"), data: { label: "Ветка" } };
    return { kind: "apply_generation", anchorId, relatedNodeIds: [], baseVersion: start.version,
      addedNodes: [node], addedEdges: [{ id: randomUUID(), source: anchorId, target: node.id }],
      updatedNodes: [], removedNodes: [], removedEdges: [] };
  };
  const branch = buildAt(first.id);
  const parallel = buildAt(independentProduct.id);
  const branchA = await edit(branch);
  const branchB = await edit(parallel, ownerCookies);
  assert.equal(branchB.version, branchA.version + 1);
  await rejectStructure(buildAt(first.id), "stale_generation");
  const cleanup = await edit({ kind: "remove_nodes", ids: [independentProduct.id, branch.addedNodes[0].id, parallel.addedNodes[0].id] });
  await rejectStructure({ ...buildAt(first.id), baseVersion: branchB.version,
    relatedNodeIds: [branch.addedNodes[0].id] }, "stale_generation");
  const watchingBuild = connect(viewer, cleanup.version, "4");
  const oldClient = connect(viewer, cleanup.version, "2");
  await Promise.all([waitForMessages(watchingBuild, done), waitForMessages(oldClient, done)]);
  const buildTask = { taskId: randomUUID(), nodeId: first.id, kind: "step", stage: "sources", direction: "up", relatedNodeIds: [second.id] };
  const activity = (cookie, body) => send(graph + "/live-build-activity", { method: "POST", cookie, body });
  assert.equal((await activity(viewer, buildTask)).status, 403);
  const sawTask = waitForMessages(watchingBuild, (messages) => messages.some((message) => message.tasks?.length));
  assert.equal((await activity(editor, { ...buildTask, privatePrompt: "draft only" })).status, 204);
  const [task] = (await sawTask).find((message) => message.tasks?.length).tasks;
  assert.deepEqual(task, { ...buildTask, actorName: "Participant" });
  assert.equal((await activity(editor, { ...buildTask, stage: "review" })).status, 204);

  const modelNode = { ...newNode("transformation"), data: { label: "Предложенное преобразование" } };
  const generated = {
    id: randomUUID(), kind: "apply_generation", anchorId: first.id, baseVersion: cleanup.version,
    addedNodes: [modelNode], addedEdges: [
      { id: randomUUID(), source: first.id, target: modelNode.id, data: { tFlow: "in" } },
      { id: randomUUID(), source: modelNode.id, target: second.id, data: { tFlow: "out" } },
    ], updatedNodes: [], removedNodes: [], removedEdges: [],
  };
  assert.equal((await add(viewer, generated)).status, 403);
  assert.equal((await add(editor, { ...generated, baseVersion: generated.baseVersion - 1 })).status, 409);
  assert.equal((await add(editor, { ...generated, addedEdges: [{ id: randomUUID(), source: first.id, target: "absent" }] })).status, 409);
  assert.equal((await (await send(graph, { cookie: editor })).json()).graph.nodes.length, 2);
  const shared = { ...buildTask, taskId: randomUUID(), relatedNodeIds: [], shared: true, stage: "building" };
  assert.equal((await activity(ownerCookies, shared)).status, 204);
  assert.equal((await activity(editor, { ...shared, taskId: randomUUID() })).status, 409);
  const draft = { version: cleanup.version, label: "Продукт", branch: "[]", text: "Обобщение",
    step: { transformation: { id: "tr", name: "Шаг" }, inputProducts: [], outputProducts: [] } };
  assert.equal((await activity(ownerCookies, { ...shared, stage: "review", draft })).status, 204);
  const link = graph + "/live-step/" + shared.taskId;
  const stepSnapshot = await (await send(link, { cookie: viewer })).json();
  assert.equal(stepSnapshot.draft.text, draft.text);
  const handoff = cookie => send(link, { method: "POST", cookie, body: { recipient: profile.id, revision: stepSnapshot.revision } });
  assert.equal((await handoff(viewer)).status, 403);
  assert.equal((await handoff(ownerCookies)).status, 204);
  assert.equal((await handoff(ownerCookies)).status, 409);
  assert.equal((await activity(ownerCookies, { ...shared, stage: "applying" })).status, 409);
  assert.equal((await activity(editor, { ...shared, stage: "applying" })).status, 204);
  generated.stepTaskId = shared.taskId;
  assert.equal((await add(ownerCookies, generated)).status, 409);
  const sawPatch = waitForMessages(watchingBuild, (messages) => collectNodes(messages).length > 0);
  const sawFallback = waitForMessages(oldClient, (messages) => messages.some(({ type }) => type === "snapshot"));
  const committed = await (await add(editor, generated)).json();
  assert.deepEqual(collectNodes(await sawPatch), [committed]);
  assert.deepEqual(await sawFallback, [{ type: "snapshot" }]);
  assert.equal(committed.version, generated.baseVersion + 1);
  assert.deepEqual(await (await add(editor, generated)).json(), committed);
  assert.equal((await send(link, { cookie: editor })).status, 404);
  assert.equal((await activity(editor, { ...shared, stage: "clear" })).status, 204);
  assert.equal((await activity(editor, { ...buildTask, stage: "done" })).status, 204);
  assert.equal((await activity(editor, { ...buildTask, stage: "clear" })).status, 204);

  const previousClient = connect(viewer, committed.version, "3");
  await waitForMessages(previousClient, done);
  const oldCardFallback = waitForMessages(previousClient, (messages) => messages.some(({ type }) => type === "snapshot"));
  const fillCard = {
    id: randomUUID(), kind: "fill_card", baseVersion: committed.version, nodeId: modelNode.id, expectedLabel: modelNode.data.label,
    card: { technology_name: "Технология из карточки", equipment: "Оборудование" }, cardKind: "transformation", label: "Технология из карточки",
  };
  assert.equal((await add(viewer, fillCard)).status, 403);
  assert.equal((await add(editor, { ...fillCard, expectedLabel: "Старое название" })).status, 409);
  assert.equal((await add(editor, { ...fillCard, card: { equipment: {} } })).status, 400);
  const sawCard = waitForMessages(watchingBuild, (messages) => collectNodes(messages).length > 0);
  const savedCard = await (await add(editor, fillCard)).json();
  assert.deepEqual(collectNodes(await sawCard), [savedCard]);
  assert.deepEqual(await oldCardFallback, [{ type: "snapshot" }]);
  assert.deepEqual(savedCard.change.fields.productCard, fillCard.card);
  await rejectStructure({ ...fillCard, expectedLabel: fillCard.label }, "stale_card");
  assert.equal(savedCard.change.fields.productCardStatus, "succeeded");
  assert.equal(savedCard.change.fields.label, fillCard.label);

  const balancePath = graph + "/material-balances";
  const writeBalance = (cookie, calcs) => send(balancePath + "/" + modelNode.id, { method: "PUT", cookie, body: { calcs } });
  const balance = [{ record: { id: "balance-fixture" }, nodeIds: {} }];
  assert.equal((await writeBalance(viewer, balance)).status, 403);
  const sawBalance = waitForMessages(watchingBuild, (messages) => messages.some(({ type }) => type === "balances-changed"));
  assert.equal((await writeBalance(editor, balance)).status, 200);
  assert.deepEqual(await sawBalance, [{ type: "balances-changed" }]);
  assert.deepEqual((await (await send(balancePath, { cookie: viewer })).json()).data, { [modelNode.id]: balance });
  const sawBalanceRemoved = waitForMessages(watchingBuild, (messages) => messages.some(({ type }) => type === "balances-changed"));
  assert.equal((await writeBalance(editor, [])).status, 200);
  await sawBalanceRemoved;
  assert.deepEqual((await (await send(balancePath, { cookie: viewer })).json()).data, { [modelNode.id]: [] });

  const readParticipants = (cookie) => pilot.chatParticipants({ headers: { cookie } }, id, live.connectedUserIds(id));
  assert.equal(await readParticipants(otherCookies), null);
  const presence = await readParticipants(viewer);
  assert.equal(presence.presenceAvailable, true);
  assert.deepEqual(presence.participants.map(({ role }) => role), ["owner", "editor", "viewer"]);
  assert.deepEqual(presence.participants.find(({ isYou }) => isYou), {
    name: "Participant", role: "viewer", isYou: true, connected: true,
  });

  const replace = {
    id: randomUUID(), kind: "replace_step_alternatives", anchorId: first.id, direction: "up", baseVersion: savedCard.version,
    alternatives: [{ index: 0, label: "Вариант", description: "Вариант шага", position: { x: 10, y: 20 } }],
  };
  assert.equal((await add(viewer, replace)).status, 403);
  const seeAlternative = waitForMessages(watchingBuild, (messages) => collectNodes(messages).length > 0);
  const alternative = await (await add(editor, replace)).json();
  assert.deepEqual(collectNodes(await seeAlternative), [alternative]);
  const [alt] = alternative.change.addedNodes;
  assert.equal(alt.data.stepAltDirection, "up");
  assert.equal(alternative.change.addedEdges[0].className, "edge--alt");

  await rejectStructure(replace, "structure_conflict");
  const layout = { id: randomUUID(), ...move, baseVersion: alternative.version };
  assert.equal((await add(editor, { ...layout, baseVersion: layout.baseVersion - 1 })).status, 409);
  const seeLayout = waitForMessages(watchingBuild, (messages) => collectNodes(messages).length > 0);
  const laid = await (await add(editor, layout)).json();
  assert.deepEqual(collectNodes(await seeLayout), [laid]);
  const altTask = { ...buildTask, taskId: randomUUID(), stage: "review", relatedNodeIds: [alt.id] };
  const seeAltTask = waitForMessages(watchingBuild, (messages) => messages.some(({ tasks }) => tasks?.some(({ taskId }) => taskId === altTask.taskId)));
  assert.equal((await activity(editor, altTask)).status, 204);
  await seeAltTask;
  const seeTaskRemoved = waitForMessages(watchingBuild, (messages) => messages.some(({ tasks }) => tasks?.length === 0));
  const cleared = await (await add(editor, { ...replace, id: randomUUID(), baseVersion: laid.version, alternatives: [] })).json();
  await seeTaskRemoved;
  assert.deepEqual(cleared.change.removedNodes, [alt.id]);

  const inboxPath = "/auth/invite-notifications";
  const inbox = async (cookie) => (await (await send(inboxPath, { cookie })).json()).data;
  const issued = await send("/auth/invites", { method: "POST", cookie: ownerCookies, body: { graphId: legacyId, email: otherEmail, role: "viewer" } });
  assert.equal(issued.status, 201);
  assert.equal((await issued.json()).notified, true);
  assert.equal((await send(inboxPath)).status, 401);
  assert.deepEqual(await inbox(viewer), []);
  const [notice] = await inbox(otherCookies);
  assert.deepEqual({ name: notice.graphName, sender: notice.senderName, status: notice.status }, { name: "Существующий граф", sender: "Owner", status: "pending" });
  assert.equal(Object.hasOwn(notice, "token"), false);
  const acceptPath = `${inboxPath}/${notice.id}/accept`;
  assert.equal((await send(acceptPath, { method: "POST", cookie: viewer })).status, 404);
  assert.equal((await send(`/graph-files/${legacyId}`, { cookie: otherCookies })).status, 404);
  assert.equal((await send(acceptPath, { method: "POST", cookie: otherCookies, from: "https://other.example.test" })).status, 403);
  assert.equal((await send(acceptPath, { method: "POST", cookie: otherCookies })).status, 204);
  assert.equal((await send(acceptPath, { method: "POST", cookie: otherCookies })).status, 404);
  assert.equal((await (await send(`/graph-files/${legacyId}`, { cookie: otherCookies })).json()).pilotRole, "viewer");
  assert.equal((await inbox(otherCookies))[0].status, "accepted");

  const auth = createAuthStore(pool);
  for (let index = 0; index < 25; index++) {
    const args = { graphId: id, email: otherEmail, role: "viewer", actor: owner.id };
    await Promise.all(Array.from({ length: 4 }, () => auth.issueInvite(args)));
  }
  const retained = await inbox(otherCookies);
  assert.equal(retained.length, 100);
  assert.ok(retained.every((item) => item.id !== notice.id && item.status === "pending"));
  const { rows: [notificationCount] } = await pool.query("SELECT count(*)::int AS count FROM app.graph_invite_notifications WHERE user_id = (SELECT id FROM app.users WHERE email = $1)", [otherEmail]);
  assert.equal(notificationCount.count, 100);

  const editorId = members.find((member) => member.role === "editor").id;
  const manage = (cookie, path, body = {}) => send(path, { method: "POST", cookie, body });
  assert.equal((await manage(editor, access + "/revoke-all")).status, 404);
  assert.equal((await manage(ownerCookies, access + "/" + owner.id, { role: null })).status, 404);
  assert.equal((await manage(ownerCookies, access + "/" + editorId, { role: "viewer" })).status, 204);
  assert.deepEqual(await (await send(access + "/me", { cookie: editor })).json(), { role: "viewer", liveSync: true });
  assert.equal((await send(graph, { cookie: editor })).status, 200);
  assert.equal((await add(editor, newNode("product"))).status, 403);
  assert.equal((await send(graph, { cookie: editor, method: "PUT", body: { nodes: [], edges: [], version: 4 } })).status, 403);
  const pendingEditorInvite = await auth.issueInvite({ graphId: id, email: editorEmail, role: "editor", actor: owner.id });
  assert.equal((await manage(ownerCookies, access + "/" + editorId, { role: null })).status, 204);
  assert.equal((await send(graph, { cookie: editor })).status, 404);
  assert.equal((await manage(editor, "/auth/accept-invite", { invite: pendingEditorInvite.invite })).status, 400);
  assert.equal((await send(graph, { cookie: viewer })).status, 200);

  const pending = retained[0];
  assert.equal((await manage(ownerCookies, access + "/revoke-all")).status, 204);
  assert.equal((await manage(otherCookies, `${inboxPath}/${pending.id}/accept`)).status, 404);
  assert.equal((await send(graph, { cookie: viewer })).status, 404);
  assert.deepEqual(await (await send(access + "/me", { cookie: editor })).json(), { role: null, liveSync: false });
  const remaining = (await (await send("/graph-files", { cookie: ownerCookies })).json()).data.find((g) => g.id === id);
  assert.equal(remaining.pilotRole, "owner");
  assert.equal(remaining.shared, false);
  const stillSaved = await (await send(graph, { cookie: ownerCookies })).json();
  assert.equal(stillSaved.meta.version, cleared.version);
  assert.equal(stillSaved.graph.nodes.length, 3);
  assert.equal(stillSaved.graph.edges.length, 2);
  assert.deepEqual(stillSaved.graph.nodes.find(({ id }) => id === modelNode.id).data.productCard, fillCard.card);

  // Готовность приходит после всей истории, даже когда понадобились две страницы.
  await toggleSync(ownerCookies, true);
  let latest = Number(stillSaved.meta.version);
  for (let i = 0; i < 51; i += 1) {
    const result = await add(ownerCookies, newNode("product"));
    assert.equal(result.status, 200);
    latest = Number((await result.json()).version);
  }
  const backlog = connect(ownerCookies, latest - 51, "4");
  const backlogMessages = await waitForMessages(backlog, done);
  assert.equal(collectNodes(backlogMessages).length, 51);
  assert.equal(collectNodes(backlogMessages).at(-1).version, latest);
  backlog.close();

  const rotated = await send("/auth/refresh", { method: "POST", cookie: editor, body: {} });
  assert.equal(rotated.status, 200);
  const next = cookies(rotated);
  assert.notEqual(next, editor);
  assert.equal((await send("/auth/refresh", { method: "POST", cookie: editor, body: {} })).status, 401);
  assert.equal((await send(graph, { cookie: next })).status, 401);
  assert.equal((await send("/auth/logout", { method: "POST", cookie: viewer, body: {} })).status, 204);
  assert.equal((await send(graph, { cookie: viewer })).status, 401);
});
