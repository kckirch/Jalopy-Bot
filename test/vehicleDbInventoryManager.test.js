const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { captureConsole, joinedConsoleText } = require('../test-support/consoleCapture');

const repoRoot = path.resolve(__dirname, '..');
const dbPathModulePath = path.join(repoRoot, 'src/database/dbPath.js');
const databasePath = path.join(repoRoot, 'src/database/database.js');
const managerPath = path.join(repoRoot, 'src/database/vehicleDbInventoryManager.js');

function run(db, sql, params = []) {
  return new Promise((resolve, reject) => {
    db.run(sql, params, function onRun(err) {
      if (err) return reject(err);
      resolve(this);
    });
  });
}

function get(db, sql, params = []) {
  return new Promise((resolve, reject) => {
    db.get(sql, params, (err, row) => {
      if (err) return reject(err);
      resolve(row);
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

async function waitFor(check, timeoutMs = 2500, intervalMs = 20) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error('Timed out waiting for condition.');
}

async function withDbMethodOverrides(overrides, runTest) {
  const previousGet = db.get;
  const previousRun = db.run;

  if (overrides.get) db.get = overrides.get;
  if (overrides.run) db.run = overrides.run;

  try {
    await runTest();
  } finally {
    db.get = previousGet;
    db.run = previousRun;
  }
}

let tempDir;
let originalCwd;
let previousDbPathEnv;
let db;
let setupDatabase;
let insertOrUpdateVehicle;
let markInactiveVehicles;

test.before(async () => {
  originalCwd = process.cwd();
  previousDbPathEnv = process.env.VEHICLE_DB_PATH;
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jalopy-vehicle-db-manager-test-'));
  process.chdir(tempDir);
  process.env.VEHICLE_DB_PATH = path.join(tempDir, 'vehicleInventory.db');

  delete require.cache[dbPathModulePath];
  delete require.cache[databasePath];
  delete require.cache[managerPath];

  ({ db, setupDatabase } = require(databasePath));
  ({ insertOrUpdateVehicle, markInactiveVehicles } = require(managerPath));

  await setupDatabase();
});

test.beforeEach(async () => {
  await run(db, 'DELETE FROM vehicles;');
});

test.after(async () => {
  await close(db);
  delete require.cache[dbPathModulePath];
  delete require.cache[databasePath];
  delete require.cache[managerPath];
  if (typeof previousDbPathEnv === 'string') {
    process.env.VEHICLE_DB_PATH = previousDbPathEnv;
  } else {
    delete process.env.VEHICLE_DB_PATH;
  }
  process.chdir(originalCwd);
  fs.rmSync(tempDir, { recursive: true, force: true });
});

test('insertOrUpdateVehicle inserts new vehicle as NEW with mapped yard name', async () => {
  const result = await insertOrUpdateVehicle(
    1020,
    'TOYOTA',
    'CAMRY',
    2005,
    11,
    'test note',
    '20260101'
  );

  const row = await get(
    db,
    `SELECT id, yard_id, yard_name, vehicle_make, vehicle_model, vehicle_year, row_number, vehicle_status, notes, session_id
     FROM vehicles
     WHERE yard_id = 1020 AND vehicle_make = 'TOYOTA' AND vehicle_model = 'CAMRY';`
  );

  assert.equal(row.yard_id, 1020);
  assert.equal(row.yard_name, 'BOISE');
  assert.equal(row.vehicle_year, 2005);
  assert.equal(row.row_number, 11);
  assert.equal(row.vehicle_status, 'NEW');
  assert.equal(row.notes, 'test note');
  assert.equal(row.session_id, '20260101');
  assert.deepEqual(result, {
    action: 'inserted',
    id: row.id,
    status: 'NEW',
  });
  assert.equal(Number.isInteger(result.id), true);
});

test('insertOrUpdateVehicle updates existing vehicle and moves status to ACTIVE for later session', async () => {
  const inserted = await insertOrUpdateVehicle(
    1022,
    'HONDA',
    'CIVIC',
    2008,
    44,
    '',
    '20260101'
  );
  const updatedResult = await insertOrUpdateVehicle(
    1022,
    'HONDA',
    'CIVIC',
    2008,
    44,
    '',
    '20260102'
  );

  const updated = await get(
    db,
    "SELECT vehicle_status, session_id FROM vehicles WHERE vehicle_make = 'HONDA' AND vehicle_model = 'CIVIC';"
  );
  assert.equal(updated.vehicle_status, 'ACTIVE');
  assert.equal(updated.session_id, '20260102');
  assert.deepEqual(updatedResult, {
    action: 'updated',
    id: inserted.id,
    status: 'ACTIVE',
  });
});

test('the indexed lookup reactivates the same row and leaves duplicate history for reconciliation', async () => {
  const key = [1020, 'BMW', '328I', 2005, 7];
  const first = await insertOrUpdateVehicle(...key, '', '20251201');
  await run(db, "UPDATE vehicles SET vehicle_status = 'INACTIVE' WHERE id = ?", [first.id]);
  const duplicate = await run(db, `INSERT INTO vehicles
    (yard_id, vehicle_make, vehicle_model, vehicle_year, row_number, vehicle_status, session_id)
    VALUES (?, ?, ?, ?, ?, 'ACTIVE', '20260101')`, key);

  let lookup;
  const original = db.get;
  await withDbMethodOverrides({
    get(sql, params, callback) {
      lookup = sql;
      return original.call(this, sql, params, callback);
    },
  }, async () => {
    const result = await insertOrUpdateVehicle(...key, '', '20260102');
    assert.deepEqual(result, { action: 'updated', id: first.id, status: 'ACTIVE' });
  });
  const plan = await get(db, 'EXPLAIN QUERY PLAN ' + lookup, key);
  assert.match(plan.detail, /SEARCH vehicles USING INDEX idx_vehicles_lookup/);
  const current = await get(db, lookup, key);
  assert.deepEqual(current, {
    id: first.id, vehicle_status: 'ACTIVE', session_id: '20260102', discovery_session_id: '20251201',
  });
  const other = [...key.slice(0, 4), 8];
  assert.equal(await get(db, lookup, other), undefined);
  const arrival = await insertOrUpdateVehicle(...other, '', '20260102');
  assert.equal(arrival.action, 'inserted');
  assert.equal(await markInactiveVehicles('20260102', { yardIds: [1020] }), 1);
  assert.deepEqual(await get(db, lookup, key), current);
  const history = await get(db, 'SELECT vehicle_status, session_id FROM vehicles WHERE id = ?', [duplicate.lastID]);
  assert.deepEqual(history, { vehicle_status: 'INACTIVE', session_id: '20260101' });
});

test('insertOrUpdateVehicle keeps an existing first-seen session NEW', async () => {
  const inserted = await run(
    db,
    `INSERT INTO vehicles (
      yard_id, yard_name, vehicle_make, vehicle_model, vehicle_year, row_number,
      first_seen, last_seen, vehicle_status, date_added, last_updated, notes, session_id
    ) VALUES (
      1020, 'BOISE', 'MAZDA', 'MIATA', 2004, 12,
      '2026-01-01 08:00:00', '2026-01-01 08:00:00', 'NEW',
      '2026-01-01 08:00:00', '2026-01-01 08:00:00', 'keep me', '20260101'
    );`
  );

  const result = await insertOrUpdateVehicle(
    1020,
    'MAZDA',
    'MIATA',
    2004,
    12,
    'replacement note',
    '20260101'
  );
  const row = await get(
    db,
    `SELECT first_seen, vehicle_status, notes, session_id
     FROM vehicles
     WHERE id = ?;`,
    [inserted.lastID]
  );

  assert.deepEqual(result, {
    action: 'updated',
    id: inserted.lastID,
    status: 'NEW',
  });
  assert.equal(row.first_seen, '2026-01-01 08:00:00');
  assert.equal(row.vehicle_status, 'NEW');
  assert.equal(row.notes, 'keep me');
  assert.equal(row.session_id, '20260101');
});

test('late-night catch-up retries keep arrivals NEW in their original session', async () => {
  const inserted = await run(db, `INSERT INTO vehicles (
    yard_id, yard_name, vehicle_make, vehicle_model, vehicle_year, row_number,
    first_seen, date_added, vehicle_status, notes, session_id
  ) VALUES (1020, 'BOISE', 'MAZDA', 'MIATA', 2004, 12,
    '2026-10-09 01:29:41', '2026-10-09 01:29:41', 'NEW', 'keep me', '20261008');`);

  // The UTC timestamp is already October 9, but this is the October 8 catch-up.
  for (let retry = 0; retry < 2; retry += 1) {
    const result = await insertOrUpdateVehicle(
      1020, 'MAZDA', 'MIATA', 2004, 12, '', '20261008'
    );
    assert.deepEqual(result, { action: 'updated', id: inserted.lastID, status: 'NEW' });
  }

  const row = await get(db, 'SELECT first_seen, date_added, notes, session_id FROM vehicles WHERE id = ?;', [inserted.lastID]);
  assert.equal(row.first_seen, '2026-10-09 01:29:41');
  assert.equal(row.date_added, '2026-10-09 01:29:41');
  assert.equal(row.notes, 'keep me');
  assert.equal(row.session_id, '20261008');
  assert.equal((await get(db, 'SELECT COUNT(*) AS count FROM vehicles;')).count, 1);
});

test('next-morning scrape and retries do not repost or duplicate catch-up arrivals', async () => {
  const inserted = await run(db, `INSERT INTO vehicles (
    yard_id, yard_name, vehicle_make, vehicle_model, vehicle_year, row_number,
    first_seen, date_added, vehicle_status, notes, session_id
  ) VALUES (1020, 'BOISE', 'MAZDA', 'MIATA', 2004, 12,
    '2026-10-09 01:29:41', '2026-10-09 01:29:41', 'NEW', 'keep me', '20261008');`);

  for (let retry = 0; retry < 2; retry += 1) {
    const result = await insertOrUpdateVehicle(
      1020, 'MAZDA', 'MIATA', 2004, 12, '', '20261009'
    );
    assert.deepEqual(result, { action: 'updated', id: inserted.lastID, status: 'ACTIVE' });
  }
  const newArrival = await insertOrUpdateVehicle(
    1020, 'TOYOTA', 'CAMRY', 2005, 11, '', '20261009'
  );
  const arrivalRetry = await insertOrUpdateVehicle(
    1020, 'TOYOTA', 'CAMRY', 2005, 11, '', '20261009'
  );
  assert.deepEqual(arrivalRetry, { action: 'updated', id: newArrival.id, status: 'NEW' });

  const row = await get(db, 'SELECT first_seen, date_added, notes, session_id FROM vehicles WHERE id = ?;', [inserted.lastID]);
  assert.equal(row.first_seen, '2026-10-09 01:29:41');
  assert.equal(row.date_added, '2026-10-09 01:29:41');
  assert.equal(row.notes, 'keep me');
  assert.equal(row.session_id, '20261009');
  assert.equal((await get(db, 'SELECT COUNT(*) AS count FROM vehicles;')).count, 2);
  const notificationRows = await get(db, "SELECT COUNT(*) AS count, MIN(id) AS id FROM vehicles WHERE vehicle_status = 'NEW';");
  assert.deepEqual(notificationRows, { count: 1, id: newArrival.id });
});

test('insertOrUpdateVehicle stores an unknown yard without logging the unchecked yard value', async () => {
  const privateYardValue = 'private-yard /home/kc/private-file';
  const previousLogMode = process.env.SCRAPE_LOG_MODE;
  process.env.SCRAPE_LOG_MODE = 'summary';

  try {
    const consoleCalls = await captureConsole(async () => {
      await insertOrUpdateVehicle(
        privateYardValue,
        'UNKNOWN',
        'TEST',
        2001,
        1,
        '',
        '20260101'
      );
    });

    const row = await get(
      db,
      "SELECT yard_name FROM vehicles WHERE vehicle_make = 'UNKNOWN' AND vehicle_model = 'TEST';"
    );
    const logOutput = joinedConsoleText(consoleCalls);

    assert.equal(row.yard_name, 'Unknown Yard');
    assert.match(logOutput, /Yard name not found for provided yard ID/);
    assert.equal(logOutput.includes(privateYardValue), false);
  } finally {
    if (typeof previousLogMode === 'string') {
      process.env.SCRAPE_LOG_MODE = previousLogMode;
    } else {
      delete process.env.SCRAPE_LOG_MODE;
    }
  }
});

test('markInactiveVehicles marks only non-current session rows as INACTIVE within scoped yards', async () => {
  await run(
    db,
    `INSERT INTO vehicles (
      yard_id, yard_name, vehicle_make, vehicle_model, vehicle_year, row_number,
      first_seen, last_seen, vehicle_status, date_added, last_updated, notes, session_id
    ) VALUES
    (1020, 'BOISE', 'FORD', 'F-150', 2010, 7, datetime('now'), datetime('now'), 'ACTIVE', datetime('now'), datetime('now'), '', '20260101'),
    (1020, 'BOISE', 'FORD', 'ESCAPE', 2011, 9, datetime('now'), datetime('now'), 'ACTIVE', datetime('now'), datetime('now'), '', '20260102'),
    (1021, 'CALDWELL', 'TOYOTA', 'TACOMA', 2012, 8, datetime('now'), datetime('now'), 'NEW', datetime('now'), datetime('now'), '', '20260102');`
  );

  await markInactiveVehicles('20260102', { yardIds: [1020, 1021] });

  await waitFor(async () => {
    const row = await get(db, "SELECT vehicle_status FROM vehicles WHERE vehicle_make = 'FORD' AND vehicle_model = 'F-150';");
    return row && row.vehicle_status === 'INACTIVE';
  });

  const inactiveRow = await get(
    db,
    "SELECT vehicle_status FROM vehicles WHERE vehicle_make = 'FORD' AND vehicle_model = 'F-150';"
  );
  const currentRow = await get(
    db,
    "SELECT vehicle_status FROM vehicles WHERE vehicle_make = 'TOYOTA' AND vehicle_model = 'TACOMA';"
  );

  assert.equal(inactiveRow.vehicle_status, 'INACTIVE');
  assert.equal(currentRow.vehicle_status, 'NEW');
});

test('markInactiveVehicles skips updates when called without scoped yard IDs', async () => {
  await run(
    db,
    `INSERT INTO vehicles (
      yard_id, yard_name, vehicle_make, vehicle_model, vehicle_year, row_number,
      first_seen, last_seen, vehicle_status, date_added, last_updated, notes, session_id
    ) VALUES
    (1020, 'BOISE', 'MAZDA', '3', 2009, 2, datetime('now'), datetime('now'), 'ACTIVE', datetime('now'), datetime('now'), '', '20260101');`
  );

  await markInactiveVehicles('20260102');

  const row = await get(
    db,
    "SELECT vehicle_status FROM vehicles WHERE vehicle_make = 'MAZDA' AND vehicle_model = '3';"
  );
  assert.equal(row.vehicle_status, 'ACTIVE');
});

test('markInactiveVehicles rejects without logging SQLite error details', async () => {
  const privateErrorDetails = 'private-user /home/kc/private-file';

  await run(
    db,
    `INSERT INTO vehicles (
      yard_id, yard_name, vehicle_make, vehicle_model, vehicle_year, row_number,
      first_seen, last_seen, vehicle_status, date_added, last_updated, notes, session_id
    ) VALUES
    (1020, 'BOISE', 'TOYOTA', 'CAMRY', 2005, 11, datetime('now'), datetime('now'), 'ACTIVE', datetime('now'), datetime('now'), '', '20260102');`
  );

  const consoleCalls = await captureConsole(async () => {
    await withDbMethodOverrides(
      {
        run(_sql, _params, callback) {
          callback(new Error(privateErrorDetails));
          return this;
        },
      },
      async () => {
        await assert.rejects(
          () => markInactiveVehicles('20260102', { yardIds: [1020] }),
          (error) => error.message === privateErrorDetails
        );
      }
    );
  });

  assert.match(joinedConsoleText(consoleCalls), /Error marking vehicles as INACTIVE: Error/);
  assert.equal(joinedConsoleText(consoleCalls).includes(privateErrorDetails), false);
});

test('markInactiveVehicles blocks a sharp per-yard coverage drop without changing statuses', async () => {
  await run(
    db,
    `INSERT INTO vehicles (
      yard_id, yard_name, vehicle_make, vehicle_model, vehicle_year, row_number,
      first_seen, last_seen, vehicle_status, date_added, last_updated, notes, session_id
    ) VALUES
    (1020, 'BOISE', 'CURRENT', 'ONE', 2001, 1, datetime('now'), datetime('now'), 'ACTIVE', datetime('now'), datetime('now'), '', '20260102'),
    (1020, 'BOISE', 'STALE', 'ONE', 2001, 2, datetime('now'), datetime('now'), 'ACTIVE', datetime('now'), datetime('now'), '', '20260101'),
    (1020, 'BOISE', 'STALE', 'TWO', 2001, 3, datetime('now'), datetime('now'), 'ACTIVE', datetime('now'), datetime('now'), '', '20260101');`
  );

  await assert.rejects(
    markInactiveVehicles('20260102', { yardIds: [1020] }),
    /coverage dropped below the safety threshold/
  );

  const stale = await get(
    db,
    "SELECT COUNT(*) AS count FROM vehicles WHERE vehicle_make = 'STALE' AND vehicle_status = 'ACTIVE';"
  );
  assert.equal(stale.count, 2);
});

test('insertOrUpdateVehicle rejects without logging lookup or write error details', async () => {
  const privateErrorDetails = 'private-user /home/kc/private-file';

  const consoleCalls = await captureConsole(async () => {
    await withDbMethodOverrides(
      {
        get(_sql, _params, callback) {
          callback(new Error(privateErrorDetails));
          return this;
        },
      },
      async () => {
        await assert.rejects(
          () => insertOrUpdateVehicle(1020, 'TOYOTA', 'CAMRY', 2005, 11, '', '20260101'),
          (error) => error.message === privateErrorDetails
        );
      }
    );

    await withDbMethodOverrides(
      {
        get(_sql, _params, callback) {
          callback(null, null);
          return this;
        },
        run(_sql, _params, callback) {
          callback(new Error(privateErrorDetails));
          return this;
        },
      },
      async () => {
        await assert.rejects(
          () => insertOrUpdateVehicle(1020, 'TOYOTA', 'CAMRY', 2005, 11, '', '20260101'),
          (error) => error.message === privateErrorDetails
        );
      }
    );

    await withDbMethodOverrides(
      {
        get(_sql, _params, callback) {
          callback(null, { id: 42, vehicle_status: 'NEW', session_id: '20260101' });
          return this;
        },
        run(_sql, _params, callback) {
          callback(new Error(privateErrorDetails));
          return this;
        },
      },
      async () => {
        await assert.rejects(
          () => insertOrUpdateVehicle(1020, 'TOYOTA', 'CAMRY', 2005, 11, '', '20260101'),
          (error) => error.message === privateErrorDetails
        );
      }
    );
  });

  const logOutput = joinedConsoleText(consoleCalls);
  assert.match(logOutput, /Error searching for existing vehicle: Error/);
  assert.match(logOutput, /Error inserting new vehicle: Error/);
  assert.match(logOutput, /Error updating existing vehicle: Error/);
  assert.equal(logOutput.includes(privateErrorDetails), false);
});
