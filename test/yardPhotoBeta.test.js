const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { createInventoryApiRequestHandler } = require('../src/api/inventoryApiRouter');
const { openYardPhotoBeta } = require('../src/api/yardPhotoBetaRuntime');
const { createYardPhotoBetaRouter } = require('../src/api/yardPhotoBetaRouter');
const { createYardPhotoBetaStore } = require('../src/api/yardPhotoBetaStore');
const { createYardPhotoDiscordNotifier } = require('../src/api/yardPhotoDiscord');

// Fake IDs with Discord's expected numeric shape; no real account identifiers.
const owner = '1'.repeat(18);
const apiKey = 'public-inventory-key';
const key = 'only-available-to-the-authenticated-site-server';
const submissionKey = 'different-fixture-submission-header-value';
const base = '/api/private/yard-photo-beta/requests';
const identity = { vehicleId: 2, yardId: 4, firstSeen: '2026-12-08 04:03:02' };

function createInventoryDb() {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE vehicles (id INTEGER PRIMARY KEY, yard_id INTEGER, first_seen TEXT,
    yard_name TEXT, vehicle_year INTEGER, vehicle_make TEXT, vehicle_model TEXT,
    row_number INTEGER, vehicle_status TEXT);
    INSERT INTO vehicles VALUES (2,4,'2026-12-08 04:03:02','Nampa',2003,'VW','GOLF',35,'NEW'),
      (3,4,'2026-12-08 04:03:02','Nampa',2003,'VW','GOLF',35,'INACTIVE');`);
  return db;
}

async function fixture(t, enabled = true, discord) {
  const db = createInventoryDb();
  const photoDb = new DatabaseSync(':memory:');
  const inventoryDb = {
    get(sql, args, callback) {
      try {
        callback(null, db.prepare(sql).get(...args));
      } catch (error) {
        callback(error);
      }
    },
  };
  const store = createYardPhotoBetaStore(photoDb, owner);
  const notify = discord && createYardPhotoDiscordNotifier({ store, owner, ...discord });
  const yardPhotoBeta = enabled && createYardPhotoBetaRouter({ key, submissionKey, store, inventoryDb, notify });
  const server = http.createServer(createInventoryApiRequestHandler({
    db: inventoryDb, allowedOrigins: ['*'], apiKey, yardPhotoBeta,
  }));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.close();
    db.close();
    photoDb.close();
  });
  const call = (suffix = '', body, options = {}) => fetch(
    `http://127.0.0.1:${server.address().port}${base}${suffix}`,
    {
      method: body === undefined ? 'GET' : 'POST',
      body: body === undefined ? undefined : JSON.stringify(body),
      headers: { 'Content-Type': 'application/json', 'X-Yard-Photo-Beta-Key': key },
      ...options,
    }
  );
  return { db, photoDb, call };
}

test('private route is disabled by default; public key/origin does not reach beta', async (t) => {
  const off = await fixture(t, false);
  const on = await fixture(t);
  for (const response of [
    await off.call(),
    await on.call('', undefined, { headers: { 'X-API-Key': apiKey, Origin: 'https://example.com' } }),
    await on.call('', undefined, { method: 'OPTIONS', headers: { Origin: 'https://example.com' } }),
  ]) {
    assert.equal(response.status, 404);
    assert.equal(response.headers.get('Access-Control-Allow-Origin'), null);
    assert.equal(response.headers.get('Cache-Control'), 'private, no-store');
  }
  const response = await on.call();
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { requests: [] });
});

test('exact active inventory tuple; duplicate create preserves one private request', async (t) => {
  const { call } = await fixture(t);
  for (const listing of [
    { ...identity, yardId: 5 }, { ...identity, vehicleId: 3 }, { ...identity, firstSeen: '2026-12-08 00:00:00' },
  ]) assert.equal((await call('', listing)).status, 409);
  assert.equal((await call('', { ...identity, userId: owner })).status, 400);
  assert.equal((await call('', { ...identity, vehicleId: '2' })).status, 400);
  assert.equal((await call('', { ...identity, firstSeen: 'x'.repeat(3000) })).status, 400);
  const first = await call('', identity);
  assert.equal(first.status, 201);
  const { request } = await first.json();
  assert.deepEqual(request.listing, { ...identity, yardName: 'Nampa', year: 2003, make: 'VW', model: 'GOLF', rowNumber: 35 });
  const repeat = await call('', identity);
  assert.equal(repeat.status, 200);
  assert.deepEqual(await repeat.json(), { request });
  assert.deepEqual(await (await call()).json(), { requests: [request] });
});

test('upload requires allocated key owner-side; commit bounds and private review are enforced', async (t) => {
  const { call } = await fixture(t);
  const { request: { id } } = await (await call('', identity)).json();
  const record = `/${id}`;
  assert.equal((await call(`${record}/review`, { decision: 'approve' })).status, 409);
  const first = await call(`${record}/photos`, {});
  assert.equal(first.status, 201);
  const { photo } = await first.json();
  const commit = `${record}/photos/${photo.id}/commit`;
  assert.equal(photo.key, `yard-photo-beta/${id}/${photo.id}`);
  assert.deepEqual((await (await call(record)).json()).request.photos, []);
  assert.equal((await call(`${record}/photos`, { url: 'client-input' })).status, 400);
  const unused = (await (await call(`${record}/photos`, {})).json()).photo;
  assert.equal((await call(`${record}/photos/${unused.id}`, undefined, { method: 'DELETE' })).status, 200);
  assert.equal((await call(`${record}/photos`, {})).status, 201);
  assert.equal((await call(`${record}/photos`, {})).status, 201);
  assert.equal((await call(`${record}/photos`, {})).status, 409);
  const upload = { contentType: 'image/png', bytes: 30 };
  assert.equal((await call(commit, { ...upload, key: 'client-input' })).status, 400);
  assert.equal((await call(commit, { ...upload, contentType: 'image/svg+xml' })).status, 400);
  assert.equal((await call(commit, { ...upload, bytes: 5 * 1024 * 1024 + 1 })).status, 400);
  const saved = await call(commit, upload);
  assert.equal(saved.status, 200);
  const { request } = await saved.json();
  assert.deepEqual(request.photos, [{ ...photo, ...upload }]);
  assert.equal(request.status, 'submitted');
  assert.equal((await call(`${record}/photos/${photo.id}`, undefined, { method: 'DELETE' })).status, 409);
  const approval = await call(`${record}/review`, { decision: 'approve' });
  assert.equal((await approval.json()).request.status, 'approved');
  assert.equal((await call(commit, upload)).status, 200);
  assert.equal((await call(commit, { ...upload, bytes: 31 })).status, 409);
  assert.equal((await call(`${record}/review`, { decision: 'reject' })).status, 409);
});

test('inactive row blocks upload even when allocated before inventory changed', async (t) => {
  const { db, call } = await fixture(t);
  const { request: { id } } = await (await call('', identity)).json();
  const { photo } = await (await call(`/${id}/photos`, {})).json();
  db.exec("UPDATE vehicles SET vehicle_status = 'INACTIVE' WHERE id = 2");
  assert.equal((await call(`/${id}/photos`, {})).status, 409);
  assert.equal((await call(`/${id}/photos/${photo.id}/commit`, {contentType: 'image/png', bytes: 30})).status, 409);
});

test('enabled runtime needs separate key and file; persisted owner cannot change in place', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yard-photo-runtime-'));
  t.after(() => fs.rmSync(dir, { force: true, recursive: true }));
  const source = path.join(dir, 'inventory.sqlite');
  fs.writeFileSync(source, '', { mode: 0o600 });
  const configured = {
    YARD_PHOTO_BETA_ENABLED: 'true',
    YARD_PHOTO_BETA_KEY: key,
    YARD_PHOTO_BETA_OWNER_DISCORD_ID: owner,
    YARD_PHOTO_BETA_DB_PATH: path.join(dir, 'beta.sqlite'),
  };
  const runtime = (env, inventoryKey = apiKey) =>
    openYardPhotoBeta({ inventoryDb: {}, vehicleDbPath: source, apiKey: inventoryKey, env });
  assert.equal(runtime({}), null);
  assert.throws(() => runtime(configured, key), /distinct key/);
  assert.throws(() => runtime({ ...configured, YARD_PHOTO_BETA_DB_PATH: source }), /separate private/);
  runtime(configured).close();
  assert.equal(fs.statSync(configured.YARD_PHOTO_BETA_DB_PATH).mode & 0o777, 0o600);
  assert.throws(() => runtime({ ...configured, YARD_PHOTO_BETA_OWNER_DISCORD_ID: '2'.repeat(18) }), /different owner/);
  runtime(configured).close();
});

function discordFixture({ drift, postResult, configuration } = {}) {
  const guild = '3'.repeat(18);
  const category = '4'.repeat(18);
  const requested = '5'.repeat(18);
  const submitted = '6'.repeat(18);
  const bot = '7'.repeat(18);
  const env = {
    YARD_PHOTO_BETA_DISCORD_ENABLED: 'true',
    YARD_PHOTO_BETA_DISCORD_GUILD_ID: guild,
    YARD_PHOTO_BETA_DISCORD_CATEGORY_ID: category,
    YARD_PHOTO_BETA_DISCORD_REQUEST_CHANNEL_ID: requested,
    YARD_PHOTO_BETA_DISCORD_FULFILLMENT_CHANNEL_ID: submitted,
    YARD_PHOTO_BETA_DISCORD_BOT_USER_ID: bot,
    TOKEN: 'fixture-only',
    ...configuration,
  };
  const permission_overwrites = [
    { id: guild, type: 0, allow: '0', deny: '1049600' },
    { id: bot, type: 1, allow: '1133584', deny: '0' },
  ];
  const channel = (id, type, parent_id = null) => ({ id, guild_id: guild, type, parent_id, permission_overwrites });
  const routes = {
    '/users/@me': { id: bot, bot: true },
    [`/guilds/${guild}`]: { id: guild, owner_id: owner },
    [`/channels/${category}`]: channel(category, 4),
    [`/channels/${requested}`]: channel(requested, 0, category),
    [`/channels/${submitted}`]: channel(submitted, 0, category),
  };
  const posts = [];
  const calls = [];
  const fetcher = async (url, options) => {
    const parsed = new URL(url);
    assert.equal(parsed.origin, 'https://discord.com');
    assert.equal(options.headers.Authorization, 'Bot fixture-only');
    assert.equal(options.redirect, 'error');
    const route = parsed.pathname.replace(/^\/api\/v10/, '');
    calls.push(route);
    if (options.method === 'POST') {
      posts.push({ route, payload: JSON.parse(options.body) });
      return postResult ? postResult() : new Response('{}', { status: 201 });
    }
    const result = routes[route];
    return Response.json(drift ? drift(route, result) : result);
  };
  return { env, fetcher, calls, posts, requested, submitted };
}

function outcome(db, event) {
  return db.prepare('SELECT outcome FROM yard_photo_notifications WHERE event = ?').get(event).outcome;
}

test('Discord sends two private metadata notices total, despite request/commit retries', async (t) => {
  const discord = discordFixture();
  const { call, photoDb } = await fixture(t, true, discord);
  const [first, retry] = await Promise.all([call('', identity), call('', identity)]);
  assert.deepEqual([first.status, retry.status].sort(), [200, 201]);
  const { request: { id } } = await first.json();
  for (let index = 0; index < 2; index++) {
    const { photo } = await (await call(`/${id}/photos`, {})).json();
    const filename = `/${id}/photos/${photo.id}/commit`;
    for (let repeat = 0; repeat < 2; repeat++) {
      assert.equal((await call(filename, { contentType: 'image/png', bytes: 30 })).status, 200);
    }
  }
  assert.deepEqual(discord.posts.map(({ route }) => route), [
    `/channels/${discord.requested}/messages`, `/channels/${discord.submitted}/messages`,
  ]);
  const fields = [
    { name: 'Yard', value: 'Nampa', inline: true },
    { name: 'Row', value: '35', inline: true },
    { name: 'First seen', value: '<t:1796702582:d>', inline: true },
  ];
  const [requestNotice, reviewNotice] = discord.posts.map(({ payload }) => payload);
  for (const payload of [requestNotice, reviewNotice]) {
    assert.deepEqual(payload.allowed_mentions, { parse: [] });
    assert.equal(payload.attachments, undefined);
    assert.equal(payload.embeds.length, 1);
    assert.equal(payload.embeds[0].title, '2003 VW GOLF');
    assert.equal(payload.embeds[0].color, 0x9b59b6);
    assert.equal(payload.embeds[0].footer.text, 'Listing #2');
    assert.equal(payload.embeds[0].image, undefined);
    assert.equal(payload.embeds[0].thumbnail, undefined);
  }
  assert.deepEqual(requestNotice.embeds[0].fields, fields);
  assert.deepEqual(reviewNotice.embeds[0].fields, [...fields, { name: 'Photos', value: '1', inline: true }]);
  assert.deepEqual(requestNotice.components, [{ type: 1, components: [
    { type: 2, style: 5, label: 'Add photos', url: `https://www.jalopybot.com/yard-photo-beta?requestId=${id}` },
  ] }]);
  assert.deepEqual(reviewNotice.components, [{ type: 1, components: [
    { type: 2, style: 5, label: 'Review photos', url: `https://www.jalopybot.com/yard-photo-beta/moderate?requestId=${id}` },
  ] }]);
  assert.equal(outcome(photoDb, 'requested'), 'sent');
  assert.equal(outcome(photoDb, 'submitted'), 'sent');
});

test('Discord is off by default and fails closed if API reports any permission or identity drift', async (t) => {
  const inactive = discordFixture({ configuration: { YARD_PHOTO_BETA_DISCORD_ENABLED: undefined } });
  const off = await fixture(t, true, inactive);
  assert.equal((await off.call('', identity)).status, 201);
  assert.deepEqual(inactive.calls, []);
  assert.equal(outcome(off.photoDb, 'requested'), 'pending');

  const variants = [
    (route, value) => route.startsWith('/channels/') && value.type === 0 ? { ...value, parent_id: null } : value,
    (route, value) => route.startsWith('/channels/') && value.type === 4 ?
      { ...value, permission_overwrites: [...value.permission_overwrites, { id: '9'.repeat(18), type: 0 }] } : value,
    (route, value) => route === '/users/@me' ? { ...value, id: '8'.repeat(18) } : value,
    (route, value) => route.startsWith('/guilds/') ? { ...value, owner_id: '8'.repeat(18) } : value,
  ];
  for (const drift of variants) {
    const discord = discordFixture({ drift });
    const { call, photoDb } = await fixture(t, true, discord);
    assert.equal((await call('', identity)).status, 201);
    assert.deepEqual(discord.posts, []);
    assert.equal(outcome(photoDb, 'requested'), 'skipped_unverified');
  }
});

test('ambiguous Discord POST is recorded and retries cannot duplicate the notice or request', async (t) => {
  const discord = discordFixture({ postResult() { throw new Error('socket closed'); } });
  const { call, photoDb } = await fixture(t, true, discord);
  const initial = await call('', identity);
  assert.equal(initial.status, 201);
  const retry = await call('', identity);
  assert.equal(retry.status, 200);
  assert.deepEqual(await initial.json(), await retry.json());
  assert.equal(discord.posts.length, 1);
  assert.equal(outcome(photoDb, 'requested'), 'uncertain');
});

function submission(call, client = 'a'.repeat(64)) {
  return (suffix, body, method) => call(suffix, body, {
    ...(method && {method}),
    headers: {
      'Content-Type': 'application/json',
      'X-Yard-Photo-Beta-Key': submissionKey,
      'X-Yard-Photo-Beta-Client': client,
    },
  });
}

test('anonymous service cannot read or review; allocation is bound to its pseudonym', async (t) => {
  const { call } = await fixture(t);
  const anon = submission(call);
  const other = submission(call, 'b'.repeat(64));
  assert.equal((await submission(call, '192.0.2.2')('', identity)).status, 404);
  assert.equal((await anon('', { ...identity, yardId: 9 })).status, 409);
  assert.equal((await anon()).status, 404);
  const newest = await anon('', identity);
  assert.equal(newest.status, 201);
  const { request: { id }, ...unexpected } = await newest.json();
  assert.deepEqual(unexpected, {});
  assert.deepEqual(await (await other('', identity)).json(), { request: { id } });
  assert.equal((await anon(`/${id}`)).status, 404);
  assert.equal((await anon(`/${id}/review`, { decision: 'approve' })).status, 404);
  const reserve = await anon(`/${id}/photos`, {});
  const { photo } = await reserve.json();
  const photoPath = `/${id}/photos/${photo.id}`;
  assert.equal((await other(photoPath, undefined, 'DELETE')).status, 409);
  const image = { contentType: 'image/png', bytes: 40 };
  assert.equal((await other(`${photoPath}/commit`, image)).status, 409);
  assert.deepEqual(await (await anon(`${photoPath}/commit`, image)).json(), { request: { id } });
  assert.equal((await anon(photoPath, undefined, 'DELETE')).status, 409);
  assert.equal((await call(`/${id}/review`, { decision: 'approve' })).status, 200);
  assert.deepEqual(await (await anon('', identity)).json(), { request: { id } });
  assert.equal((await anon(`/${id}/photos`, {})).status, 409);
});

function addVehicles(db) {
  const insert = db.prepare(`INSERT INTO vehicles VALUES (?,4,?,'Nampa',2003,'VW','GOLF',35,'NEW')`);
  for (let id = 4; id <= 25; id++) insert.run(id, identity.firstSeen);
}

test('atomic request quotas count only new distinct listings and cover multiple callers', async (t) => {
  const { db, call, photoDb } = await fixture(t);
  addVehicles(db);
  const anon = submission(call);
  const create = (client, vehicleId) => submission(call, client)('', { ...identity, vehicleId });
  const batch = await Promise.all([4, 5, 6, 7, 8].map((vehicleId) => anon('', { ...identity, vehicleId })));
  assert.deepEqual(batch.map((res) => res.status).sort(), [201, 201, 201, 201, 429]);
  const accepted = batch.findIndex((response) => response.status === 201) + 4;
  assert.equal((await anon('', { ...identity, vehicleId: accepted })).status, 200);

  photoDb.exec('UPDATE yard_photo_request_budget SET observed_at = 0');
  const refused = batch.findIndex((response) => response.status === 429) + 4;
  assert.equal((await anon('', { ...identity, vehicleId: refused })).status, 201);
  for (let vehicleId = 9; vehicleId <= 23; vehicleId++) {
    assert.equal((await create(vehicleId.toString(16).padStart(64, '0'), vehicleId)).status, 201);
  }
  assert.equal((await create('c'.repeat(64), 24)).status, 429);
  assert.equal(photoDb.prepare('SELECT COUNT(*) AS n FROM yard_photo_requests').get().n, 20);
});

test('released uploads retain both budgets; aged quota entries permit retry', async (t) => {
  const { call, photoDb } = await fixture(t);
  const anon = submission(call);
  const { request: { id } } = await (await anon('', identity)).json();
  const photoBase = `/${id}/photos`;
  async function cycle(anonymous) {
    const reserved = await anonymous(photoBase, {});
    assert.equal(reserved.status, 201);
    const { photo } = await reserved.json();
    assert.equal((await anonymous(`${photoBase}/${photo.id}`, undefined, 'DELETE')).status, 200);
  }
  for (let index = 0; index < 9; index++) await cycle(anon);
  assert.equal((await anon(photoBase, {})).status, 429);
  for (let index = 0; index < 51; index++) await cycle(submission(call, index.toString(16).padStart(64, '0')));
  assert.equal((await submission(call, 'e'.repeat(64))(photoBase, {})).status, 429);
  assert.equal(photoDb.prepare('SELECT COUNT(*) AS n FROM yard_photo_upload_budget').get().n, 60);
  assert.equal(photoDb.prepare('SELECT COUNT(*) AS n FROM yard_photos').get().n, 0);
  photoDb.exec('UPDATE yard_photo_upload_budget SET observed_at = 0');
  await cycle(anon);
});
