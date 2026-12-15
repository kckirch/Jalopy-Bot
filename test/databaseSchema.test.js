const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { captureConsole, joinedConsoleText } = require('../test-support/consoleCapture');

const repoRoot = path.resolve(__dirname, '..');
const dbPathModulePath = path.join(repoRoot, 'src/database/dbPath.js');
const databasePath = path.join(repoRoot, 'src/database/database.js');

function all(db, sql, params = []) {
  return new Promise((resolve, reject) => {
    db.all(sql, params, (err, rows) => {
      if (err) return reject(err);
      resolve(rows);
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
let db;
let setupDatabase;

test.before(async () => {
  originalCwd = process.cwd();
  previousDbPathEnv = process.env.VEHICLE_DB_PATH;
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jalopy-schema-test-'));
  process.chdir(tempDir);
  process.env.VEHICLE_DB_PATH = path.join(tempDir, 'vehicleInventory.db');

  delete require.cache[dbPathModulePath];
  delete require.cache[databasePath];
  ({ db, setupDatabase } = require(databasePath));
  await setupDatabase();
});

test.after(async () => {
  await close(db);
  delete require.cache[dbPathModulePath];
  delete require.cache[databasePath];
  if (typeof previousDbPathEnv === 'string') {
    process.env.VEHICLE_DB_PATH = previousDbPathEnv;
  } else {
    delete process.env.VEHICLE_DB_PATH;
  }
  process.chdir(originalCwd);
  fs.rmSync(tempDir, { recursive: true, force: true });
});

test('setupDatabase creates vehicles table with expected core columns', async () => {
  const columns = await all(db, "PRAGMA table_info('vehicles');");
  const columnNames = columns.map((column) => column.name);

  assert.ok(columnNames.includes('yard_id'));
  assert.ok(columnNames.includes('vehicle_make'));
  assert.ok(columnNames.includes('vehicle_model'));
  assert.ok(columnNames.includes('vehicle_status'));
  assert.ok(columnNames.includes('session_id'));
});

test('the lookup index covers new databases and populated upgrades without enforcing uniqueness', async () => {
  const checkIndex = async () => {
    const indexes = await all(db, "PRAGMA index_list('vehicles')");
    const matches = indexes.filter((index) => index.name === 'idx_vehicles_lookup');
    assert.equal(matches.length, 1);
    assert.equal(matches[0].unique, 0);
    const columns = await all(db, "PRAGMA index_info('idx_vehicles_lookup')");
    assert.deepEqual(columns.map((column) => column.name),
      ['yard_id', 'vehicle_make', 'vehicle_model', 'vehicle_year', 'row_number']);
  };

  await checkIndex();
  await all(db, 'DROP INDEX idx_vehicles_lookup');
  await all(db, `INSERT INTO vehicles
    (yard_id, vehicle_make, vehicle_model, vehicle_year, row_number, vehicle_status, session_id)
    VALUES (1020, 'BMW', '328I', 2005, 7, 'ACTIVE', '20260101'),
           (1020, 'BMW', '328I', 2005, 7, 'INACTIVE', '20251201')`);
  const rows = () => all(db, 'SELECT * FROM vehicles ORDER BY id');
  const before = await rows();
  await setupDatabase();
  await setupDatabase();
  await checkIndex();
  assert.deepEqual(await rows(), before);
});

test('saved_searches table includes username and yard_name columns', async () => {
  const columns = await all(db, "PRAGMA table_info('saved_searches');");
  const columnNames = columns.map((column) => column.name);

  assert.ok(columnNames.includes('username'));
  assert.ok(columnNames.includes('yard_name'));
});

test('scheduled_job_runs stores one durable result per job and inventory session', async () => {
  const columns = await all(db, "PRAGMA table_info('scheduled_job_runs');");
  const columnNames = columns.map((column) => column.name);

  assert.deepEqual(columnNames, [
    'job_name',
    'session_id',
    'status',
    'started_at',
    'completed_at',
    'summary',
    'attempt_id',
  ]);
  assert.deepEqual(
    columns.filter((column) => column.pk > 0).map((column) => column.name),
    ['job_name', 'session_id']
  );
});

test('setupDatabase is idempotent when the schema is already current', async () => {
  await setupDatabase();

  const savedSearchColumns = await all(
    db,
    "PRAGMA table_info('saved_searches');"
  );
  const columnNames = savedSearchColumns.map((column) => column.name);
  const tables = await all(
    db,
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('vehicles', 'saved_searches') ORDER BY name;"
  );

  assert.equal(columnNames.filter((name) => name === 'username').length, 1);
  assert.equal(columnNames.filter((name) => name === 'yard_name').length, 1);
  assert.deepEqual(tables, [{ name: 'saved_searches' }, { name: 'vehicles' }]);
});

test('setupDatabase redacts errors while preserving the rejection', async () => {
  const privateErrorDetails = 'private SQL value /home/kc/private-inventory.db';
  const originalRun = db.run;

  db.run = function failRun(_sql, _params, callback) {
    callback.call(this, new TypeError(privateErrorDetails));
    return this;
  };

  try {
    const consoleCalls = await captureConsole(async () => {
      await assert.rejects(setupDatabase(), {
        name: 'TypeError',
        message: privateErrorDetails,
      });
    });

    assert.match(joinedConsoleText(consoleCalls), /Database setup failed: TypeError/);
    assert.equal(joinedConsoleText(consoleCalls).includes(privateErrorDetails), false);
  } finally {
    db.run = originalRun;
  }
});
