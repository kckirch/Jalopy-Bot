const assert = require('node:assert/strict');
const { once } = require('node:events');
const { DatabaseSync } = require('node:sqlite');
const { test } = require('node:test');
const { createGarageAlertServer } = require('../src/api/garageAlertServer');
const { createGarageAlertStore } = require('../src/api/garageAlertStore');
const { notesMarker } = require('../src/api/garageAlertPilot');

const owner = '10000000000000001';
const other = '10000000000000002';
const token = 'g'.repeat(43);

async function fixture(t, canWrite = true, pilotOnly = false) {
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
    token, store: createGarageAlertStore(db, { pilotOnly }),
    allowedIds: new Set(pilotOnly ? [owner] : [owner, other]), canWrite,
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
  assert.deepEqual((await request(other))[1].alerts, []);
  assert.deepEqual(await request(other, { action: 'delete', id, revision }), [404, { error: 'missing' }]);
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
  assert.equal(data.alerts[0].frequency, 'daily');
  assert.deepEqual(await request(owner, { action: 'create', ...base, yards: [1020, 1021], model: 'X-5', id: data.alerts[0].id }),
    [409, { error: 'duplicate' }]);
  assert.equal((await request(other, { action: 'create', ...base }))[0], 200);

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

const disposable = { yards: [1021], make: 'BMW', model: 'JALOPYBOT OWNER PILOT', yearRange: '9999', status: 'NEW' };

test('pilot mode preserves real rows and allows only one marked, paused, zero-match disposable alert', async (t) => {
  const { db, request } = await fixture(t, true, true);
  const insert = db.prepare(`INSERT INTO saved_searches (user_id, yard_id, yard_name, make, model, year_range, status, notes)
    VALUES (?, '1021', 'CALDWELL', 'BMW', ?, ?, 'NEW', ?)`);
  insert.run(owner, 'X5', '2009', 'existing notes');
  insert.run(other, 'X3', '2010', 'other owner');
  insert.run(owner, 'JALOPYBOT OWNER PILOT PREEXISTING', '9999', 'not created by this pilot');
  const readRows = () => db.prepare('SELECT * FROM saved_searches ORDER BY id').all();
  const original = readRows();
  const [getStatus, before] = await request(owner);
  assert.equal(getStatus, 200);
  assert.equal(before.pilotOnly, true);
  assert.deepEqual(before.alerts.map((row) => row.pilotEditable), [false, false]);
  assert.equal((await request(other))[0], 404);
  assert.equal((await request(other, { action: 'create', ...disposable }))[0], 404);
  assert.equal((await request(owner, { action: 'create', ...base }))[0], 403);
  for (const alert of before.alerts) {
    for (const action of ['edit', 'pause', 'resume', 'delete']) {
      const [status, payload] = await request(owner, { ...disposable, action, id: alert.id, revision: alert.revision });
      assert.equal(status, 403);
      assert.equal(payload.error, 'invalid');
    }
  }
  const [created, after] = await request(owner, { action: 'create', ...disposable, notes: 'ignored attacker input' });
  assert.equal(created, 200);
  let alert = after.alerts.at(-1);
  assert.equal(alert.pilotEditable, true);
  assert.equal(alert.frequency, 'paused');
  assert.equal(readRows().at(-1).notes, notesMarker);
  assert.equal((await request(owner, { action: 'create', ...disposable, model: disposable.model + ' SECOND' }))[1].error, 'pilot-exists');
  assert.equal((await request(owner, { ...base, action: 'edit', id: alert.id, revision: alert.revision }))[0], 403);
  const editPayload = { ...disposable, action: 'edit', model: disposable.model + ' EDIT', id: alert.id, revision: alert.revision };
  const [edited, edition] = await request(owner, editPayload);
  assert.equal(edited, 200);
  assert.equal((await request(owner, editPayload))[1].error, 'stale');
  alert = edition.alerts.at(-1);
  const [resumed, active] = await request(owner, { action: 'resume', id: alert.id, revision: alert.revision });
  assert.equal(resumed, 200);
  alert = active.alerts.at(-1);
  assert.equal(alert.frequency, 'daily');
  const [paused, inactive] = await request(owner, { action: 'pause', id: alert.id, revision: alert.revision });
  assert.equal(paused, 200);
  alert = inactive.alerts.at(-1);
  assert.equal(alert.frequency, 'paused');
  assert.equal((await request(owner, { action: 'delete', id: alert.id, revision: alert.revision }))[0], 200);
  assert.deepEqual(readRows(), original);
});

test('pilot rejects nonzero matches under the writer lock before create, edit, and resume', async (t) => {
  const { db, request } = await fixture(t, true, true);
  const addVehicle = (model) => db.prepare(`INSERT INTO vehicles (yard_id, vehicle_year, vehicle_make, vehicle_model, row_number, vehicle_status)
    VALUES (1021, 9999, 'BMW', ?, 68, 'NEW')`).run(model);
  addVehicle(disposable.model);
  assert.equal((await request(owner, { action: 'preview', ...disposable }))[1].count, 1);
  assert.equal((await request(owner, { action: 'create', ...disposable }))[1].error, 'pilot-match');
  db.exec('DELETE FROM vehicles');
  const [, created] = await request(owner, { action: 'create', ...disposable });
  const [alert] = created.alerts;
  addVehicle(disposable.model);
  assert.equal((await request(owner, { action: 'resume', id: alert.id, revision: alert.revision }))[1].error, 'pilot-match');
  addVehicle(disposable.model + ' EDIT');
  assert.equal((await request(owner, { ...disposable, model: disposable.model + ' EDIT', action: 'edit', id: alert.id, revision: alert.revision }))[1].error, 'pilot-match');
  assert.equal((await request(owner))[1].alerts[0].frequency, 'paused');
  assert.equal((await request(owner, { action: 'delete', id: alert.id, revision: alert.revision }))[0], 200);
});

test('pilot server requires exactly one owner', () => {
  assert.throws(() => createGarageAlertServer({
    store: { pilotOnly: true }, token, allowedIds: new Set([owner, other]), canWrite: true,
  }), /requires one owner/);
});
