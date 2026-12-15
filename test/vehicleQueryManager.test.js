const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const sqlite3 = require('sqlite3').verbose();
const { captureConsole, joinedConsoleText } = require('../test-support/consoleCapture');

const repoRoot = path.resolve(__dirname, '..');
const dbPathModulePath = path.join(repoRoot, 'src/database/dbPath.js');
const databaseModulePath = path.join(repoRoot, 'src/database/database.js');
const queryManagerPath = path.join(repoRoot, 'src/database/vehicleQueryManager.js');

function run(db, sql, params = []) {
  return new Promise((resolve, reject) => {
    db.run(sql, params, function onRun(err) {
      if (err) return reject(err);
      resolve(this);
    });
  });
}

function close(db) {
  return new Promise((resolve, reject) => {
    db.close((err) => {
      if (err) return reject(err);
      resolve();
    });
  });
}

let tempDir;
let originalCwd;
let previousDbPathEnv;
let queryVehicles;
let getModelSuggestions;
let getModelSuggestionsForNoResults;
let queryDb;
let sharedDb;

test.before(async () => {
  originalCwd = process.cwd();
  previousDbPathEnv = process.env.VEHICLE_DB_PATH;
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jalopy-query-test-'));
  process.chdir(tempDir);
  process.env.VEHICLE_DB_PATH = path.join(tempDir, 'vehicleInventory.db');

  const seedDb = new sqlite3.Database(path.join(tempDir, 'vehicleInventory.db'));

  await run(
    seedDb,
    `CREATE TABLE vehicles (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      yard_id INTEGER,
      yard_name TEXT,
      vehicle_make TEXT,
      vehicle_model TEXT,
      vehicle_year INTEGER,
      row_number INTEGER,
      first_seen TEXT,
      last_seen TEXT,
      vehicle_status TEXT,
      date_added TEXT,
      last_updated TEXT,
      notes TEXT,
      session_id TEXT
    );`
  );

  const rows = [
    [1020, 'BOISE', 'TOYOTA', 'CAMRY', 2005, 11, 'NEW'],
    [1020, 'BOISE', 'JEEP', 'CHEROKEE', 2004, 12, 'ACTIVE'],
    [1020, 'BOISE', 'JEEP', 'GRAND CHEROKEE', 2004, 13, 'ACTIVE'],
    [1021, 'CALDWELL', 'FORD', 'F-150', 2010, 14, 'INACTIVE'],
    [999999, 'TRUSTYPICKAPART', 'BMW', '330CI', 2006, 15, 'ACTIVE'],
    [1020, 'BOISE', 'MAZDA', 'RX-7', 1993, 16, 'ACTIVE'],
    [1020, 'BOISE', 'MAZDA', 'RX 7', 1994, 17, 'ACTIVE'],
    [1020, 'BOISE', 'NISSAN', '300 ZX', 1990, 18, 'ACTIVE'],
  ];

  for (const row of rows) {
    await run(
      seedDb,
      `INSERT INTO vehicles (
        yard_id, yard_name, vehicle_make, vehicle_model, vehicle_year, row_number,
        first_seen, last_seen, vehicle_status, date_added, last_updated, notes, session_id
      ) VALUES (?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'), ?, datetime('now'), datetime('now'), '', '20260101');`,
      row
    );
  }

  await close(seedDb);

  delete require.cache[dbPathModulePath];
  delete require.cache[databaseModulePath];
  delete require.cache[queryManagerPath];
  ({
    queryVehicles,
    getModelSuggestions,
    getModelSuggestionsForNoResults,
    db: queryDb,
  } = require(queryManagerPath));
  ({ db: sharedDb } = require(databaseModulePath));
});

test.after(async () => {
  if (queryDb) {
    await close(queryDb);
  }
  delete require.cache[dbPathModulePath];
  delete require.cache[databaseModulePath];
  delete require.cache[queryManagerPath];
  if (typeof previousDbPathEnv === 'string') {
    process.env.VEHICLE_DB_PATH = previousDbPathEnv;
  } else {
    delete process.env.VEHICLE_DB_PATH;
  }
  process.chdir(originalCwd);
  fs.rmSync(tempDir, { recursive: true, force: true });
});

test('query manager uses the shared application database connection', () => {
  assert.equal(queryDb, sharedDb);
});

test('ACTIVE status query excludes inactive vehicles and respects yard filter', async () => {
  const rows = await queryVehicles(1020, 'ANY', 'ANY', 'ANY', 'ACTIVE');
  assert.equal(rows.length, 6);
  assert.ok(rows.every((row) => row.yard_id === 1020));
  assert.ok(rows.every((row) => row.vehicle_status !== 'INACTIVE'));
});

test('INACTIVE status query returns only inactive vehicles', async () => {
  const rows = await queryVehicles('ALL', 'ANY', 'ANY', 'ANY', 'INACTIVE');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].yard_name, 'CALDWELL');
  assert.equal(rows[0].vehicle_model, 'F-150');
});

test('JEEP CHEROKEE query excludes GRAND CHEROKEE', async () => {
  const rows = await queryVehicles(1020, 'JEEP', 'CHEROKEE', 'ANY', 'ACTIVE');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].vehicle_model, 'CHEROKEE');
});

test('BMW 3 SERIES alias query matches 330CI', async () => {
  const rows = await queryVehicles([1020, 999999], 'BMW', '3 SERIES', 'ANY', 'ACTIVE');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].yard_id, 999999);
  assert.equal(rows[0].vehicle_model, '330CI');
});

test('year range and comma-separated year parsing works through queryVehicles', async () => {
  const rows = await queryVehicles(1020, 'ANY', 'ANY', '2004-2005,2010', 'ACTIVE');
  const models = rows.map((row) => row.vehicle_model).sort();
  assert.deepEqual(models, ['CAMRY', 'CHEROKEE', 'GRAND CHEROKEE']);
});

test('model query is punctuation-insensitive (RX7 matches RX-7 and RX 7)', async () => {
  let rows;
  const consoleCalls = await captureConsole(async () => {
    rows = await queryVehicles(1020, 'MAZDA', 'RX7', 'ANY', 'ACTIVE');
  });
  const models = rows.map((row) => row.vehicle_model).sort();
  assert.deepEqual(models, ['RX 7', 'RX-7']);

  const logOutput = joinedConsoleText(consoleCalls).toUpperCase();
  assert.equal(logOutput.includes('MAZDA'), false);
  assert.equal(logOutput.includes('RX7'), false);
});

test('no-result model suggestions include normalized variants and close matches', async () => {
  const suggestions = await getModelSuggestionsForNoResults('MAZDA', 'RX7', 1020, 5);
  assert.equal(suggestions.length, 1);
  assert.match(suggestions[0], /^RX[- ]7$/);
});

test('no-result model suggestions can surface partial model variants (300 -> 300 ZX)', async () => {
  const suggestions = await getModelSuggestionsForNoResults('NISSAN', '300', 1020, 5);
  assert.ok(suggestions.includes('300 ZX'));
});

test('vehicle query failures reject without logging SQL error details', async () => {
  const privateErrorDetails = 'private-user /home/kc/private-file';
  const originalAll = queryDb.all.bind(queryDb);
  queryDb.all = function allWithFailure(_sql, _params, callback) {
    callback(new Error(privateErrorDetails));
    return this;
  };

  try {
    const consoleCalls = await captureConsole(async () => {
      const operations = [
        () => queryVehicles('ALL', 'ANY', 'ANY', 'ANY', 'ACTIVE'),
        () => getModelSuggestionsForNoResults('TOYOTA', 'CAMRY', 'ALL', 5),
        () => getModelSuggestions('TOYOTA', 'CAM', 5),
      ];

      for (const operation of operations) {
        await assert.rejects(operation, (error) => error.message === privateErrorDetails);
      }
    });

    const logOutput = joinedConsoleText(consoleCalls);
    assert.match(logOutput, /Failed to query vehicles: Error/);
    assert.match(logOutput, /Failed to query no-result model suggestions: Error/);
    assert.equal(logOutput.includes(privateErrorDetails), false);
  } finally {
    queryDb.all = originalAll;
  }
});

test('exact and broad model keys agree after saving and preserve the SQL scope', async (t) => {
  await require(databaseModulePath).setupDatabase();
  const searches = require('../src/database/savedSearchManager');
  await run(queryDb, 'SAVEPOINT punctuation');
  t.after(async () => {
    await run(queryDb, 'ROLLBACK TO punctuation');
    await run(queryDb, 'RELEASE punctuation');
  });
  const values = [
    ['CIVIC (HYBRID)'], ['civic-hybrid'], ['Civic / Hybrid'], ['CIVIC—HYBRID'],
    ['CIVIC'], ['CIVIC (HYBRID) LX'], ['CIVIC HYBRID', 1021],
    ['CIVIC HYBRID', 1020, 'TOYOTA'], ['CIVIC HYBRID', 1020, 'HONDA', 2009],
    ['CIVIC HYBRID', 1020, 'HONDA', 2011, 'INACTIVE'],
  ];
  const ids = [];
  for (const [model, yard = 1020, make = 'HONDA', year = 2011, status = 'ACTIVE'] of values) {
    const row = await run(queryDb, `INSERT INTO vehicles
      (yard_id, vehicle_make, vehicle_model, vehicle_year, vehicle_status) VALUES (?,?,?,?,?)`,
    [yard, make, model, year, status]);
    ids.push(row.lastID);
  }
  const model = 'EXACT: CIVIC (HYBRID)';
  const query = (value) => queryVehicles(1020, 'HONDA', value, '2010-2012', 'ACTIVE');
  const initial = await query(model);
  assert.deepEqual(initial.map((row) => row.id), ids.slice(0, 4));
  assert.equal(initial[0].vehicle_model, 'CIVIC (HYBRID)');
  assert.deepEqual((await query('CIVIC HYBRID')).map((row) => row.id), [...ids.slice(0, 4), ids[5]]);
  await searches.addSavedSearch('reader', 'Fixture', '1020', 'Boise', 'HONDA', model,
    '2010-2012', 'ACTIVE', '');
  const [saved] = await searches.getSavedSearches('reader');
  const reopened = await queryVehicles(saved.yard_id, saved.make, saved.model, saved.year_range, saved.status);
  assert.deepEqual(reopened.map((row) => row.id), ids.slice(0, 4));
});

test('Cherokee, Grand Cherokee and explicit family exclusions use the same stored keys', async (t) => {
  await run(queryDb, 'SAVEPOINT variants');
  t.after(async () => {
    await run(queryDb, 'ROLLBACK TO variants');
    await run(queryDb, 'RELEASE variants');
  });
  await run(queryDb, `INSERT INTO vehicles (yard_id, vehicle_make, vehicle_model, vehicle_year, vehicle_status)
    VALUES (1020,'JEEP','Grand-Cherokee',2004,'ACTIVE'),
           (1020,'JEEP','GRAND (CHEROKEE)',2004,'ACTIVE'),
           (1020,'BMW','328 (i)',2011,'ACTIVE'),
           (1020,'BMW','330-CI',2011,'ACTIVE'),
           (1020,'CHEV TRUCK','Silverado',2011,'ACTIVE'),
           (1020,'GMC','Sierra',2011,'ACTIVE'),
           (1020,'FORD','Silverado',2011,'ACTIVE')`);
  const names = async (make, model) => (await queryVehicles(1020, make, model, 'ANY', 'ACTIVE'))
    .map((row) => row.vehicle_model).sort();
  assert.deepEqual(await names('JEEP', 'Che-ro-kee'), ['CHEROKEE']);
  assert.deepEqual(await names('JEEP', 'GRAND CHEROKEE'),
    ['GRAND (CHEROKEE)', 'GRAND CHEROKEE', 'Grand-Cherokee']);
  assert.deepEqual(await names('BMW', 'FAMILY: 3 SERIES ; EXCEPT: 328I'), ['330-CI']);
  assert.deepEqual(await names('ANY', '3 SERIES'), ['328 (i)', '330-CI']);
  assert.deepEqual(await names('ANY', '1500'), ['Sierra', 'Silverado']);
  assert.deepEqual(await names('CHEVROLET', '1500'), ['Silverado']);
  assert.deepEqual(await names('GMC', '1500'), ['Sierra']);
});
