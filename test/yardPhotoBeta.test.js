const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { openYardPhotoBeta } = require('../src/api/yardPhotoBetaRuntime');

// Fake IDs with Discord's expected numeric shape; no real account identifiers.
const { createYardPhotoReviewHandler } = require('../src/bot/handlers/yardPhotoReviewHandler');
const { fixture, discordFixture, runDiscordInteraction, previewKey, discordReviewKey,
  discordMessageId, owner, apiKey, key, submissionKey, identity } = require('../test-support/yardPhotoBetaFixtures');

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

test('upload requires allocated key owner-side; commit bounds and the retired review route are enforced', async (t) => {
  const { call } = await fixture(t);
  const { request: { id } } = await (await call('', identity)).json();
  const record = `/${id}`;
  assert.equal((await call(`${record}/review`, { decision: 'approve' })).status, 404);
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
  assert.equal((await call(commit, upload)).status, 200);
  assert.equal((await call(commit, { ...upload, bytes: 31 })).status, 409);
  assert.equal((await call(`${record}/review`, { decision: 'reject' })).status, 404);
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
  assert.deepEqual(reviewNotice.components, []);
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
  assert.equal((await call(`/${id}/review`, { decision: 'approve' })).status, 404);
  assert.deepEqual(await (await anon('', identity)).json(), { request: { id } });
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
  const batch = await Promise.all(Array.from({ length: 11 }, (_, index) => index + 4).map((vehicleId) => anon('', { ...identity, vehicleId })));
  assert.deepEqual(batch.map((res) => res.status).sort(), [...Array(10).fill(201), 429]);
  const accepted = batch.findIndex((response) => response.status === 201) + 4;
  assert.equal((await anon('', { ...identity, vehicleId: accepted })).status, 200);

  photoDb.exec('UPDATE yard_photo_request_budget SET observed_at = 0');
  const refused = batch.findIndex((response) => response.status === 429) + 4;
  assert.equal((await anon('', { ...identity, vehicleId: refused })).status, 201);
  for (let vehicleId = 15; vehicleId <= 23; vehicleId++) {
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

for (const decision of ['approve', 'reject']) {
  test(`Discord private preview and ${decision} use the owner, original card, and exact photo set`, async (t) => {
    let drift = false;
    const discord = discordFixture({
      configuration: { YARD_PHOTO_BETA_DISCORD_REVIEW_KEY: discordReviewKey, YARD_PHOTO_BETA_OWNER_DISCORD_ID: owner },
      drift: (route, value) => route === `/channels/${discord.submitted}` ? {
        ...value, permission_overwrites: drift ? [] : value.permission_overwrites.map((rule) =>
          rule.type === 1 ? { ...rule, allow: '1166352' } : rule),
      } : value,
    });
    const { call, port } = await fixture(t, true, discord);
    const { request: { id } } = await (await call('', identity)).json();
    const bytes = Buffer.from('RIFF0000WEBPfixture');
    async function commitPhoto() {
      const { photo } = await (await call(`/${id}/photos`, {})).json();
      assert.equal((await call(`/${id}/photos/${photo.id}/commit`, { contentType: 'image/webp', bytes: bytes.length })).status, 200);
      return photo.id;
    }
    const previewIds = new Set([await commitPhoto()]);
    const payload = discord.posts[1].payload;
    assert.deepEqual(payload.components[0].components.map(({ label }) => label), ['Review photos']);
    assert.equal(payload.components[0].components[0].url, undefined);
    assert.equal(payload.embeds[0].image, undefined);
    let reads = 0;
    let apiCalls = 0;
    const handler = createYardPhotoReviewHandler({
      env: { ...discord.env, YARD_PHOTO_BETA_PREVIEW_KEY: previewKey, INVENTORY_API_PORT: String(port) },
      fetcher: async (url, options) => {
        const target = new URL(url);
        if (target.hostname === '127.0.0.1') { apiCalls++; return fetch(url, options); }
        if (target.hostname === 'www.jalopybot.com') {
          const photoId = target.pathname.split('/').at(-1);
          assert.ok(previewIds.has(photoId));
          assert.equal(target.pathname, `/api/yard-photo-beta/requests/${id}/photos/${photoId}`);
          assert.equal(options.headers['X-Yard-Photo-Preview-Key'], previewKey);
          assert.equal(options.redirect, 'error');
          reads++;
          return new Response(bytes, { headers: { 'Content-Type': 'image/webp' } });
        }
        return discord.fetcher(url, options);
      },
    });
    const ui = { handler, discord, bytes, payload };
    const run = (action, options) => runDiscordInteraction(ui, action, options);
    const readState = async () => (await (await call(`/${id}`)).json()).request.status;
    for (const options of [{ user: '2'.repeat(18) }, { channelId: discord.requested }, { author: '2'.repeat(18) }]) {
      assert.match(await run(`inspect:${id}`, options), /Only the server owner|isn’t available/);
    }
    drift = true;
    assert.match(await run(`inspect:${id}`), /Only the server owner/);
    drift = false;
    assert.equal(apiCalls, 0);
    assert.match(await run(`inspect:${id}`, { messageId: '8'.repeat(18) }), /isn’t available/);
    assert.match(await run(`inspect:${id}`, { canAttach: false }), /Attach Files/);
    assert.equal(reads, 0);
    const legacy = { ...payload, components: [{ type: 1, components: [{ type: 2, style: 3, label: 'Accept', custom_id: `yard-photo-review:approve:${id}` }] }] };
    assert.match(await run(`approve:${id}`, { stale: legacy }), /Only you can see these previews/);
    assert.equal(await readState(), 'submitted');
    assert.equal(reads, 1);
    assert.deepEqual(ui.payload.components[0].components.map(({ label }) => label), ['Review photos', 'Accept', 'Reject']);
    assert.equal(ui.payload.embeds[0].image, undefined);
    assert.deepEqual(ui.payload.attachments, []);
    const onePhotoCard = ui.payload;
    previewIds.add(await commitPhoto());
    assert.match(await run(`${decision}:${id}:1`, { stale: onePhotoCard }), /submission may have changed/);
    assert.equal(await readState(), 'submitted');
    assert.match(await run(`inspect:${id}`), /Only you can see these previews/);
    assert.equal(reads, 3);
    const beforeDecision = ui.payload;
    const savedState = decision === 'approve' ? 'approved' : 'rejected';
    assert.match(await run(`${decision}:${id}:2`), new RegExp(decision === 'approve' ? 'remain private' : 'Photos rejected'));
    assert.equal(await readState(), savedState);
    assert.deepEqual(ui.payload.attachments, []);
    assert.equal(ui.payload.embeds[0].image, undefined);
    assert.deepEqual(ui.payload.components, []);
    assert.match(await run(`inspect:${id}`, { stale: beforeDecision }), /Already/);
    const headers = (credential) => ({ 'Content-Type': 'application/json', 'X-Yard-Photo-Beta-Key': credential });
    for (const credential of [key, submissionKey, apiKey]) {
      assert.equal((await call(`/${id}/discord-review`, { decision: 'inspect', messageId: discordMessageId },
        { headers: headers(credential) })).status, 404);
    }
    assert.equal((await call(`/${id}`, undefined, { headers: headers(discordReviewKey) })).status, 404);
  });
}

test('signed-in direct contribution does not ask others, and only an actual commit queues review', async (t) => {
  const discord = discordFixture();
  const { call, photoDb } = await fixture(t, true, discord);
  const options = { headers: { 'Content-Type': 'application/json', 'X-Yard-Photo-Beta-Key': key, 'X-Yard-Photo-Beta-Client': 'a'.repeat(64) } };
  const other = { ...options, headers: { ...options.headers, 'X-Yard-Photo-Beta-Key': submissionKey } };
  assert.equal((await call('/contribution', identity, other)).status, 404);
  assert.equal((await call('/contribution', identity)).status, 404);
  assert.equal((await call('/contribution', { ...identity, firstSeen: '2026-01-01 01:02:03' }, options)).status, 409);
  const start = await call('/contribution', identity, options);
  assert.equal(start.status, 201);
  const result = await start.json();
  assert.equal(result.mode, 'upload-only-v1');
  const { request: { id } } = result;
  assert.deepEqual(await (await call('/contribution', identity, options)).json(), result);
  const pending = () => photoDb.prepare('SELECT event FROM yard_photo_notifications WHERE request_id=? ORDER BY event').all(id).map(({ event }) => event);
  assert.deepEqual(pending(), []);
  assert.deepEqual(discord.posts, []);
  const allocated = await call(`/${id}/photos`, {});
  assert.equal(allocated.status, 201);
  const { photo } = await allocated.json();
  assert.deepEqual(discord.posts, []);
  const commit = `/${id}/photos/${photo.id}/commit`;
  assert.equal((await call(commit, { contentType: 'image/png', bytes: 30 })).status, 200);
  assert.equal((await call(commit, { contentType: 'image/png', bytes: 30 })).status, 200);
  assert.deepEqual(pending(), ['submitted']);
  assert.deepEqual(discord.posts.map(({ route }) => route), [`/channels/${discord.submitted}/messages`]);
});

test('an actual photo request can reuse an empty upload-only listing and ask once', async (t) => {
  const discord = discordFixture();
  const { call } = await fixture(t, true, discord);
  const start = await call('/contribution', identity, { headers: {
    'Content-Type': 'application/json', 'X-Yard-Photo-Beta-Key': key, 'X-Yard-Photo-Beta-Client': 'b'.repeat(64),
  } });
  assert.equal(start.status, 201);
  const { request: { id } } = await start.json();
  assert.deepEqual(discord.posts, []);
  const asked = await call('', identity);
  assert.equal(asked.status, 200);
  assert.equal((await asked.json()).request.id, id);
  await call('', identity);
  assert.deepEqual(discord.posts.map(({ route }) => route), [`/channels/${discord.requested}/messages`]);
});
