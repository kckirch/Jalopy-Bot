const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { promisify } = require('node:util');
const sqlite3 = require('sqlite3').verbose();
const { PUBLIC_VEHICLE_COLUMNS, PUBLIC_VEHICLE_FIELDS } = require('./publicInventoryFields');

const VEHICLE_COLUMNS_SQL = PUBLIC_VEHICLE_FIELDS.join(', ');
const VEHICLE_SCHEMA_SQL = Object.entries(PUBLIC_VEHICLE_COLUMNS)
  .map(([name, type]) => `${name} ${type}`).join(', ');

function openDatabase(databasePath, mode) {
  return new Promise((resolve, reject) => {
    const database = new sqlite3.Database(databasePath, mode, (error) => {
      if (error) {
        reject(error);
        return;
      }
      resolve(database);
    });
  });
}

function closeDatabase(database) {
  return promisify(database.close).call(database);
}

function run(database, sql, params = []) {
  return new Promise((resolve, reject) => {
    database.run(sql, params, function onRun(error) {
      if (error) {
        reject(error);
        return;
      }
      resolve(this);
    });
  });
}

function exec(database, sql) {
  return promisify(database.exec).call(database, sql);
}

function get(database, sql, params = []) {
  return promisify(database.get).call(database, sql, params);
}

function all(database, sql, params = []) {
  return promisify(database.all).call(database, sql, params);
}

function resolveSnapshotPaths(sourcePath, destinationPath) {
  const resolvedSourcePath = path.resolve(sourcePath);
  const resolvedDestinationPath = path.resolve(destinationPath);
  if (resolvedSourcePath === resolvedDestinationPath) {
    throw new Error('Public inventory snapshot path must differ from the private runtime database path.');
  }
  return { resolvedSourcePath, resolvedDestinationPath };
}

function createReadOnlyDatabaseUri(databasePath) {
  const databaseUri = pathToFileURL(databasePath);
  databaseUri.searchParams.set('mode', 'ro');
  return databaseUri.href;
}

async function assertQuickCheck(database, sql, errorPrefix) {
  const row = await get(database, sql);
  const result = row && Object.values(row)[0];
  if (result !== 'ok') {
    throw new Error(`${errorPrefix}: ${result || 'unknown error'}`);
  }
}

async function copyVehicleData(database) {
  await exec(database, `CREATE TABLE main.vehicles (${VEHICLE_SCHEMA_SQL});`);
  await run(database, `INSERT INTO main.vehicles (${VEHICLE_COLUMNS_SQL})
    SELECT ${VEHICLE_COLUMNS_SQL} FROM source.vehicles;`);
  await exec(database, 'CREATE INDEX idx_vehicles_make_model ON vehicles(vehicle_make, vehicle_model);');
}

async function verifyVehicleCount(database) {
  const sourceCount = await get(
    database,
    'SELECT COUNT(*) AS count FROM source.vehicles;'
  );
  const snapshotCount = await get(
    database,
    'SELECT COUNT(*) AS count FROM main.vehicles;'
  );
  if (sourceCount.count !== snapshotCount.count) {
    throw new Error(
      `Public inventory snapshot row count mismatch: source=${sourceCount.count}, snapshot=${snapshotCount.count}`
    );
  }
  return snapshotCount.count;
}

async function verifyPublicSnapshot(database) {
  const publicTables = await all(
    database,
    `SELECT name
     FROM main.sqlite_master
     WHERE type = 'table' AND name NOT LIKE 'sqlite_%'
     ORDER BY name;`
  );
  if (publicTables.length !== 1 || publicTables[0].name !== 'vehicles') {
    throw new Error('Public inventory snapshot contains an unexpected user table.');
  }
  await assertQuickCheck(
    database,
    'PRAGMA main.quick_check;',
    'Public inventory snapshot failed quick_check'
  );
}

async function cleanupFailedBuild({
  database,
  sourceAttached,
  transactionStarted,
  temporaryPath,
}) {
  if (database) {
    if (transactionStarted) {
      await exec(database, 'ROLLBACK;').catch(() => {});
    }
    if (sourceAttached) {
      await run(database, 'DETACH DATABASE source;').catch(() => {});
    }
    await closeDatabase(database).catch(() => {});
  }
  await fs.promises.rm(temporaryPath, { force: true }).catch(() => {});
}

async function publishSnapshot(temporaryPath, destinationPath) {
  await fs.promises.chmod(temporaryPath, 0o600);
  await fs.promises.rename(temporaryPath, destinationPath);
  return fs.promises.stat(destinationPath);
}

async function buildPublicInventorySnapshot(sourcePath, destinationPath) {
  const { resolvedSourcePath, resolvedDestinationPath } = resolveSnapshotPaths(
    sourcePath,
    destinationPath
  );
  await fs.promises.mkdir(path.dirname(resolvedDestinationPath), {
    recursive: true,
    mode: 0o700,
  });

  const temporaryPath = `${resolvedDestinationPath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  let database;
  let sourceAttached = false;
  let transactionStarted = false;

  try {
    database = await openDatabase(
      temporaryPath,
      sqlite3.OPEN_READWRITE | sqlite3.OPEN_CREATE | sqlite3.OPEN_URI
    );
    await run(database, 'ATTACH DATABASE ? AS source;', [
      createReadOnlyDatabaseUri(resolvedSourcePath),
    ]);
    sourceAttached = true;

    await exec(database, 'BEGIN TRANSACTION;');
    transactionStarted = true;
    await assertQuickCheck(
      database,
      'PRAGMA source.quick_check;',
      'Private runtime database failed quick_check'
    );
    await copyVehicleData(database);
    const vehicleCount = await verifyVehicleCount(database);

    await exec(database, 'COMMIT;');
    transactionStarted = false;
    await verifyPublicSnapshot(database);

    await run(database, 'DETACH DATABASE source;');
    sourceAttached = false;
    await closeDatabase(database);
    database = null;

    const stat = await publishSnapshot(temporaryPath, resolvedDestinationPath);
    return { path: resolvedDestinationPath, stat, vehicleCount };
  } catch (error) {
    await cleanupFailedBuild({
      database,
      sourceAttached,
      transactionStarted,
      temporaryPath,
    });
    throw error;
  }
}

module.exports = { buildPublicInventorySnapshot };
