const { test } = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { gunzipSync } = require('node:zlib');
const { createInventoryApiRequestHandler } = require('../src/api/inventoryApiRouter');

test('compact inventory feed preserves full public data and revalidates only authenticated requests', async () => {
  const source = new DatabaseSync(':memory:');
  source.exec(`CREATE TABLE vehicles (id INTEGER PRIMARY KEY, yard_id INTEGER, yard_name TEXT,
    vehicle_make TEXT, vehicle_model TEXT, vehicle_year INTEGER, row_number INTEGER,
    first_seen TEXT, last_seen TEXT, vehicle_status TEXT, date_added TEXT, last_updated TEXT,
    notes TEXT, session_id TEXT);
    INSERT INTO vehicles VALUES
    (1, 70, 'BOISE', 'BMW', '330I', 2011, 40, '2026-03-01', NULL, 'NEW',
    '2026-03-01', '2026-03-01', 'exclude this note', 'exclude this session');
    WITH RECURSIVE ids(id) AS (VALUES(2) UNION ALL SELECT id + 1 FROM ids WHERE id < 10002)
    INSERT INTO vehicles (id, vehicle_status) SELECT id, 'INACTIVE' FROM ids;`);
  let version = 1, queries = 0;
  const handler = createInventoryApiRequestHandler({
    allowedOrigins: ['https://jalopybot.test'],
    apiKey: 'fixture-api-key',
    db: {
      get(_sql, done) { done(null, { data_version: version }); },
      all(sql, done) {
        queries += 1;
        done(null, source.prepare(sql).all());
      },
    },
    snapshotProvider: {},
  });
  function request(headers = {}, method = 'GET') {
    return new Promise((resolve) => {
      const response = {
        writeHead(code, responseHeaders) { Object.assign(this, { code, responseHeaders }); },
        end(body) { resolve({ code: this.code, headers: this.responseHeaders, body }); },
      };
      handler({ method, url: '/api/vehicle-db?format=rows-v1', headers }, response);
    });
  }
  try {
    assert.equal((await request()).code, 401);
    assert.equal(queries, 0);
    const headers = { 'x-api-key': 'fixture-api-key' };
    const [first, concurrent] = await Promise.all([request(headers), request(headers)]);
    assert.equal(queries, 1);
    assert.deepEqual(concurrent.body, first.body);
    assert.equal(first.code, 200);
    assert.equal(first.headers['Content-Type'], 'application/vnd.jalopy.inventory+gzip');
    const decoded = gunzipSync(first.body).toString();
    assert.equal(decoded.includes('exclude this'), false);
    const payload = JSON.parse(decoded);
    assert.equal(payload.version, 1);
    assert.equal(payload.rows.length, 10002);
    assert.deepEqual(payload.rows[0], [1, 70, 'BOISE', 'BMW', '330I', 2011, 40,
      '2026-03-01', null, 'NEW', '2026-03-01', '2026-03-01']);
    assert.equal(payload.rows.at(-1)[9], 'INACTIVE');
    const conditional = { ...headers, 'if-none-match': first.headers.ETag };
    assert.equal((await request(conditional)).code, 304);
    assert.equal((await request(headers, 'HEAD')).body, undefined);
    assert.equal(queries, 1);
    source.exec("UPDATE vehicles SET vehicle_model = '325I' WHERE id = 1");
    version += 1;
    const updated = await request(conditional);
    assert.equal(updated.code, 200);
    assert.notEqual(updated.headers.ETag, first.headers.ETag);
    assert.equal(JSON.parse(gunzipSync(updated.body)).rows[0][4], '325I');
    assert.equal(queries, 2);
  } finally {
    source.close();
  }
});
