const { test } = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { once } = require('node:events');
const { createGaragePrivateRecords } = require('../src/api/garagePrivateRecords');
const { createGarageAlertServer } = require('../src/api/garageAlertServer');

const owner = '10000000000000001';
const other = '10000000000000002';
const token = 'g'.repeat(43);
const group = 'garage-alert-groups/v1';
const initial = {
  [group]: '{"groups":[]}',
  'garage-yard-activity/v1': '{"entries":[]}',
  'garage-yard-checklist/v1': '{"entries":{},"interests":[]}',
  'garage-yard-plan/v1': null,
  'garage-contribution-confirmed/v1': '{"byListing":{}}',
};

test('legacy snapshot imports all five atomically, preserves missing records and rejects stale writes', () => {
  const db = new DatabaseSync(':memory:');
  const store = createGaragePrivateRecords(db);
  const call = x => store.handle(owner, x);
  assert.deepEqual(call({ op: 'status' }), { status: 200, ready: false });
  assert.equal(call({ op: 'read', kind: group }).status, 503);
  assert.equal(call({ op: 'seed', records: { [group]: initial[group] } }).status, 400);
  assert.equal(call({ op: 'status' }).ready, false);
  assert.equal(call({ op: 'seed', records: { ...initial, [group]: '[]' } }).status, 400);
  const seeded = call({ op: 'seed', records: initial });
  assert.equal(seeded.status, 200);
  for (const [kind, value] of Object.entries(initial)) {
    const received = call({ op: 'read', kind });
    assert.equal(received.value, value);
    assert.equal(received.revision, seeded.records[kind].revision);
  }
  assert.equal(call({ op: 'seed', records: initial }).status, 409);
  const expected = seeded.records[group].revision;
  const saved = call({ op: 'write', kind: group, expected, value: '{"groups":[1]}' });
  assert.equal(saved.status, 200);
  assert.notEqual(saved.revision, expected);
  assert.equal(call({ op: 'write', kind: group, expected, value: '{"groups":[2]}' }).status, 409);
  assert.equal(call({ op: 'read', kind: group }).value, '{"groups":[1]}');
  assert.equal(call({ op: 'write', kind: 'garage-yard-plan/v1', expected: '', value: '{"run":{}}' }).status, 200);
  assert.equal(call({ op: 'write', kind: group, expected: saved.revision, value: JSON.stringify({ x: 'a'.repeat(65536) }) }).status, 400);
  assert.equal(call({ op: 'read', kind: 'unknown' }).status, 400);
  assert.equal(store.handle(other, { op: 'status' }).ready, false);
  // Reconstructing the service over the existing database does not lose state.
  assert.equal(createGaragePrivateRecords(db).handle(owner, { op: 'read', kind: group }).value, '{"groups":[1]}');
  db.close();
});

test('existing private Garage endpoint requires its owner, bearer and explicit protocol header', async t => {
  const db = new DatabaseSync(':memory:');
  const privateRecords = createGaragePrivateRecords(db);
  const store = { list: () => [], mutate: () => ({ status: 400, error: 'invalid' }) };
  const server = createGarageAlertServer({ store, token, allowedIds: new Set([owner]), ownerManage: true, privateRecords })
    .listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); db.close(); });
  const url = 'http://127.0.0.1:' + server.address().port + '/api/private/garage-alerts';
  const request = async (payload, id = owner, secret = token, protocol = '1') => {
    const response = await fetch(url, { method: 'POST', headers: {
      authorization: 'Bearer ' + secret, 'x-garage-discord-id': id,
      'content-type': 'application/json', 'x-garage-records-protocol': protocol,
    }, body: JSON.stringify(payload) });
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
    return [response.status, await response.json()];
  };
  assert.equal((await request({ op: 'seed', records: initial }, other))[0], 404);
  assert.equal((await request({ op: 'seed', records: initial }, owner, 'wrong'))[0], 404);
  assert.equal((await request({ op: 'seed', records: initial }, owner, token, '0'))[0], 400);
  assert.equal((await request({ op: 'status' }))[1].ready, false);
  assert.equal((await request({ op: 'seed', records: initial }))[0], 200);
  assert.equal((await request({ op: 'read', kind: group }))[1].value, initial[group]);
  assert.equal((await request({ op: 'read', kind: group }, other))[0], 404);
});
