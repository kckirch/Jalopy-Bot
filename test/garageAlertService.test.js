const assert = require('node:assert/strict');
const { once } = require('node:events');
const { DatabaseSync } = require('node:sqlite');
const { test } = require('node:test');
const { createGarageAlertServer } = require('../src/api/garageAlertServer');
const { createGarageAlertStore } = require('../src/api/garageAlertStore');

const owner = '10000000000000001';
const other = '10000000000000002';
const token = 'g'.repeat(43);

async function fixture(t, ownerManage = true) {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE saved_searches (
    id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, username TEXT,
    yard_id TEXT, yard_name TEXT, make TEXT, model TEXT, year_range TEXT,
    status TEXT, frequency TEXT DEFAULT 'daily', notes TEXT, last_notified TEXT,
    update_date DATETIME DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE vehicles (id INTEGER PRIMARY KEY, yard_id INTEGER, vehicle_year INTEGER,
    vehicle_make TEXT, vehicle_model TEXT, row_number INTEGER, vehicle_status TEXT, notes TEXT);`);
  const server = createGarageAlertServer({
    token, store: createGarageAlertStore(db), allowedIds: new Set([owner]), ownerManage,
  }).listen(0, '127.0.0.1');
  t.after(async () => { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); db.close(); });
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + server.address().port + '/api/private/garage-alerts';
  async function request(userId, body, key = token) {
    const response = await fetch(url, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { authorization: 'Bearer ' + key, 'x-garage-discord-id': userId, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
    return [response.status, await response.json()];
  }
  return { db, request };
}

const base = { yards: [1021, 1020], make: 'BMW', model: 'X5', yearRange: '2007–2013', status: 'NEW' };

test('Discord-created rows and web edits are the same records; stale views and another account cannot write', async (t) => {
  const { db, request } = await fixture(t);
  const legacy = db.prepare(`INSERT INTO saved_searches (user_id, yard_id, yard_name, make, model, year_range,
    status, frequency, last_notified) VALUES (?, '1021', 'CALDWELL', 'BMW', '1 SERIES', '2013', 'NEW', 'daily', 'known')`);
  legacy.run(owner);
  const [readStatus, old] = await request(owner);
  assert.equal(readStatus, 200);
  assert.equal(old.alerts[0].model, '1 SERIES');
  assert.equal(old.canManage, true);
  const { id, revision } = old.alerts[0];
  assert.equal((await request(other))[0], 404);
  assert.deepEqual(await request(other, { action: 'delete', id, revision }), [404, { error: 'not-found' }]);
  assert.equal((await request(owner, { action: 'edit', id, revision, ...base }))[0], 200);
  const row = () => db.prepare('SELECT * FROM saved_searches WHERE id = ?').get(id);
  assert.equal(row().model, 'X5');
  assert.equal(row().year_range, '2007-2013');
  assert.equal(row().yard_id, '1020,1021');
  assert.equal(row().last_notified, 'known');
  assert.equal((await request(owner, { action: 'pause', id, revision }))[0], 409);
  const update = (value) => db.prepare('UPDATE saved_searches SET frequency = ? WHERE id = ?').run(value, id);
  const readRevision = async () => (await request(owner))[1].alerts[0].revision;
  assert.equal((await request(owner, { action: 'pause', id, revision: await readRevision() }))[0], 200);
  assert.equal(row().frequency, 'paused');
  const stale = await readRevision();
  update('daily');
  assert.equal((await request(owner, { action: 'delete', id, revision: stale }))[0], 409);
  assert.equal((await request(owner))[1].alerts[0].frequency, 'daily');
  update('paused');
  assert.equal((await request(owner, { action: 'resume', id, revision: await readRevision() }))[0], 200);
  assert.equal(row().frequency, 'daily');
  assert.equal((await request(owner, { action: 'delete', id, revision: await readRevision() }))[0], 200);
  assert.equal(row(), undefined);
});

test('creates validated alerts, deduplicates normalized filters, and fails closed when disabled or unauthorized', async (t) => {
  const { request } = await fixture(t);
  assert.equal((await request(owner, { action: 'create', ...base, yards: [0] }))[0], 400);
  assert.equal((await request(owner, { action: 'create', ...base, yearRange: '2020-2010' }))[0], 400);
  assert.equal((await request(owner, { action: 'fake' }))[0], 400);
  assert.equal((await request(owner, undefined, 'wrong'))[0], 404);
  assert.equal((await request('10000000000000003'))[0], 404);
  const [status, data] = await request(owner, { action: 'create', ...base });
  assert.equal(status, 200);
  assert.equal((await request(owner))[1].alerts[0].id, data.alertId);
  assert.equal((await request(owner))[1].alerts[0].frequency, 'daily');
  assert.deepEqual(await request(owner, { action: 'create', ...base, yards: [1020, 1021], model: 'X-5', id: data.alertId }),
    [409, { error: 'duplicate' }]);
  assert.equal((await request(other, { action: 'create', ...base }))[0], 404);

  const disabled = await fixture(t, false);
  assert.equal((await disabled.request(owner))[1].canManage, false);
  assert.equal((await disabled.request(owner, { action: 'create', ...base }))[0], 405);
});

test('preview uses the bot inventory filters but does not write alerts or return private columns', async (t) => {
  const { db, request } = await fixture(t);
  db.exec(`INSERT INTO vehicles VALUES
    (1, 1021, 2007, 'BMW', 'X5', 68, 'NEW', 'not public'),
    (2, 1021, 2011, 'BMW', 'X5', 69, 'ACTIVE', 'not public'),
    (3, 1021, 2008, 'BMW', '3 SERIES', 68, 'NEW', 'not public'),
    (4, 1022, 2008, 'BMW', 'X5', 68, 'NEW', 'not public');`);
  assert.deepEqual(await request(owner, { action: 'preview', ...base }), [200, {
    count: 1, matches: [{ yard: 'Caldwell', year: 2007, make: 'BMW', model: 'X5', row: 68 }],
  }]);
  assert.deepEqual((await request(owner))[1].alerts, []);
});

test('preview keeps the first eight matches in listing order with the lookup index', async (t) => {
  const { db, request } = await fixture(t);
  db.exec('CREATE INDEX idx_vehicles_lookup ON vehicles (yard_id, vehicle_make, vehicle_model, vehicle_year, row_number)');
  const add = db.prepare("INSERT INTO vehicles VALUES (?, 1021, 2007, 'BMW', 'X5', ?, 'NEW', '')");
  for (let id = 1; id <= 10; id++) add.run(id, 20 - id);
  const [status, preview] = await request(owner, { action: 'preview', ...base });
  assert.equal(status, 200);
  assert.equal(preview.count, 10);
  assert.deepEqual(preview.matches.map((row) => row.row), [19, 18, 17, 16, 15, 14, 13, 12]);
});

test('owner creation returns the same ID Discord reads; Discord changes are visible on reload', async (t) => {
  const { db, request } = await fixture(t);
  assert.deepEqual((await request(owner))[1].capabilities, { ownerManage: true });
  const [status, { alertId }] = await request(owner, { action: 'create', ...base });
  assert.equal(status, 200);
  assert.equal(db.prepare('SELECT model FROM saved_searches WHERE user_id = ? AND id = ?').get(owner, alertId).model, 'X5');
  db.prepare('UPDATE saved_searches SET frequency = ? WHERE id = ?').run('paused', alertId);
  const current = (await request(owner))[1].alerts[0];
  assert.equal(current.id, alertId);
  assert.equal(current.frequency, 'paused');
  assert.equal((await request(owner, { action: 'resume', id: alertId, revision: current.revision }))[0], 200);
  assert.equal(db.prepare('SELECT frequency FROM saved_searches WHERE id = ?').get(alertId).frequency, 'daily');
  assert.equal((await request(other, { action: 'create', ...base }))[0], 404);
  assert.equal((await request(owner, { action: 'create', ...base }))[0], 409);
});

test('one broadly scoped BMW family alert matches more than eight models within the chosen years', async (t) => {
  const { db, request } = await fixture(t);
  const variants = ['3 SERIES', '323I', '325', '325XI', '328I', '328I XDRIVE', '330I', '330CI', '335IS', '335D', 'M3'];
  const insert = db.prepare("INSERT INTO vehicles VALUES (?, ?, ?, ?, ?, 10, ?, '')");
  variants.forEach((model, index) => insert.run(index + 1, 1021, 2010, 'BMW', model, 'NEW'));
  insert.run(21, 1021, 2005, 'BMW', '330CI', 'NEW');
  insert.run(22, 1021, 2014, 'BMW', '328I', 'NEW');
  insert.run(23, 1021, 2010, 'BMW', 'X3', 'NEW');
  insert.run(24, 1021, 2010, 'BMW', '5 SERIES', 'NEW');
  insert.run(25, 1021, 2010, 'TOYOTA', '330I', 'NEW');
  insert.run(26, 1022, 2010, 'BMW', 'M3', 'NEW');
  insert.run(27, 1021, 2010, 'BMW', 'M3', 'INACTIVE');
  const family = { ...base, model: 'FAMILY: 3 SERIES' };
  const exact = { ...base, model: 'EXACT: 3 SERIES' };
  assert.equal((await request(owner, { action: 'preview', ...family }))[1].count, variants.length);
  assert.equal((await request(owner, { action: 'preview', ...exact }))[1].count, 1);
  assert.equal((await request(owner, { action: 'preview', ...base, model: 'EXACT: 328I' }))[1].count, 1);
  assert.equal((await request(owner, { action: 'preview', ...base, model: 'EXACT:' }))[0], 400);
  assert.equal((await request(owner, { action: 'preview', ...family, make: 'TOYOTA' }))[0], 400);
  assert.equal((await request(owner, { action: 'create', ...family }))[0], 200);
  assert.deepEqual((await request(owner))[1].alerts.map(row => row.model), ['FAMILY: 3 SERIES']);
  assert.equal((await request(owner, { action: 'create', ...exact }))[0], 200);
  assert.equal((await request(owner, { action: 'create', ...base, model: '3 SERIES' }))[0], 200);
  assert.equal((await request(owner, { action: 'create', ...base, model: 'EXACT: 3-SERIES' }))[0], 409);
});

test('family exceptions apply to exact variants without creating individual subscriptions', async (t) => {
  const { db, request } = await fixture(t);
  db.exec(`INSERT INTO vehicles VALUES
    (1, 1021, 2007, 'BMW', '3 SERIES', 68, 'NEW', ''),
    (2, 1021, 2011, 'BMW', '328I', 69, 'NEW', ''),
    (3, 1021, 2008, 'BMW', '328I xDrive', 68, 'NEW', ''),
    (4, 1021, 2008, 'BMW', '330Ci', 68, 'NEW', '');`);
  const filter = { ...base, model: 'FAMILY: 3 SERIES ; EXCEPT: 330CI,328I' };
  const [code, preview] = await request(owner, { action: 'preview', ...filter });
  assert.equal(code, 200);
  assert.deepEqual(preview.matches.map((row) => row.model).sort(), ['3 SERIES', '328I xDrive']);
  assert.equal((await request(owner, { action: 'create', ...filter }))[0], 200);
  const [stored] = (await request(owner))[1].alerts;
  assert.equal(stored.model, 'FAMILY: 3 SERIES ; EXCEPT: 328I,330CI');
  assert.equal((await request(owner, { action: 'create', ...filter, model: stored.model }))[0], 409);
  assert.equal((await request(owner, { action: 'preview', ...filter, model: 'FAMILY: 3 SERIES ; EXCEPT: X5' }))[0], 400);
  assert.equal((await request(owner, { action: 'edit', ...filter, id: stored.id, revision: stored.revision, model: 'FAMILY: 3 SERIES' }))[0], 200);
  assert.equal((await request(owner))[1].alerts.length, 1);
  assert.equal((await request(owner, { action: 'preview', ...filter, model: 'FAMILY: 3 SERIES' }))[1].count, 4);
});

test('literal punctuation and the Cherokee exception also apply to saved alert previews', async (t) => {
  const { db, request } = await fixture(t);
  db.exec(`INSERT INTO vehicles VALUES
    (1, 1021, 2007, 'HONDA', 'CIVIC (HYBRID)', 51, 'NEW', ''),
    (2, 1021, 2007, 'HONDA', 'CIVIC', 52, 'NEW', ''),
    (3, 1021, 2007, 'JEEP', 'GRAND-CHEROKEE', 53, 'NEW', ''),
    (4, 1021, 2007, 'JEEP', 'CHEROKEE', 54, 'NEW', '');`);
  for (const [make, model, row] of [['HONDA', 'EXACT: CIVIC (HYBRID)', 51], ['JEEP', 'CHEROKEE', 54]]) {
    const [status, result] = await request(owner, { ...base, action: 'preview', make, model });
    assert.equal(status, 200);
    assert.deepEqual(result.matches.map((match) => match.row), [row]);
  }
});

for (const [first, second] of [
  ['2008-2012', '2008 - 2012'],
  ['2008 - 2012', '2008-2012'],
  ['2004, 2008 - 2012', '2004,2008-2012'],
]) {
  test(`saving ${first} rejects an equivalent create or edit without changing stored filters`, async (t) => {
    const { db, request } = await fixture(t);
    const create = (yearRange) => request(owner, { ...base, action: 'create', yearRange });
    assert.equal((await create(first))[0], 200);
    const duplicate = [409, { error: 'duplicate' }];
    assert.deepEqual(await create(second), duplicate);
    const rows = () => db.prepare('SELECT id, year_range FROM saved_searches ORDER BY id').all();
    assert.deepEqual(rows().map((row) => row.year_range), [first]);
    assert.equal((await create('2008-2013'))[0], 200);
    const [, { alerts }] = await request(owner);
    const edit = (alert, yearRange) => request(owner,
      { ...base, action: 'edit', id: alert.id, revision: alert.revision, yearRange });
    const original = alerts.find((alert) => alert.id === rows()[0].id);
    const different = alerts.find((alert) => alert.id !== original.id);
    assert.deepEqual(await edit(different, second), duplicate);
    assert.equal((await edit(original, first))[0], 200);
    assert.equal((await create('2012 - 2008'))[0], 400);
    assert.equal((await create('20 08-2012'))[0], 400);
    assert.deepEqual(rows().map((row) => row.year_range), [first, '2008-2013']);
  });
}
