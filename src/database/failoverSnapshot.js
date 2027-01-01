'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const requiredTables = [
  'vehicles', 'inventory_refreshes', 'saved_searches',
  'notification_deliveries', 'scheduled_job_runs',
];
const databaseName = 'vehicles.db';
const manifestName = 'manifest.json';

function fileHash(file) {
  const hash = createHash('sha256');
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  const fd = fs.openSync(file, 'r');
  try {
    let n;
    while ((n = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) {
      hash.update(buffer.subarray(0, n));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

function localFile(file) {
  if (!path.isAbsolute(file) || !fs.lstatSync(file).isFile()) {
    throw Error('Expected an absolute, ordinary file.');
  }
  return file;
}

function localDirectory(dir) {
  if (!path.isAbsolute(dir) || !fs.lstatSync(dir).isDirectory()) {
    throw Error('Expected an existing absolute private directory.');
  }
  return dir;
}

function inspectDatabase(file) {
  const db = new DatabaseSync(localFile(file), { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 10000');
    const check = db.prepare('PRAGMA quick_check').all();
    if (check.length !== 1 || check[0].quick_check !== 'ok') {
      throw Error('SQLite integrity check failed.');
    }
    const tables = db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table' ORDER BY name").all();
    if (!requiredTables.every(name => tables.some(table => table.name === name))) {
      throw Error('Required state tables are missing.');
    }
    const counts = Object.fromEntries(requiredTables.map(name => [
      name, db.prepare('SELECT count(*) AS n FROM ' + name).get().n,
    ]));
    return {
      counts, tableCount: tables.length,
      schemaSha256: createHash('sha256').update(JSON.stringify(tables)).digest('hex'),
    };
  } finally {
    db.close();
  }
}

function validateCoverage(coverage, source, expected) {
  if (!['full', 'inventory-only'].includes(coverage) ||
      typeof source !== 'string' || !/^[a-zA-Z0-9_-]{1,48}$/.test(source)) {
    throw Error('Explicit coverage and source authority label required.');
  }
  if (coverage === 'full' && (!Number.isSafeInteger(expected) || expected < 0)) {
    throw Error('Full snapshots require an authoritative saved-search count.');
  }
}

function makeSnapshot({ database, output, coverage, source, expectedSavedSearches }) {
  validateCoverage(coverage, source, expectedSavedSearches);
  const parent = localDirectory(output);
  localFile(database);
  const pending = fs.mkdtempSync(path.join(parent, '.jalopy-state-'));
  try {
    fs.chmodSync(pending, 0o700);
    const copy = path.join(pending, databaseName);
    const db = new DatabaseSync(database, { readOnly: true });
    try {
      db.exec('PRAGMA busy_timeout = 10000');
      // VACUUM INTO is a coherent read transaction including committed WAL data.
      db.prepare('VACUUM INTO ?').run(copy);
    } finally {
      db.close();
    }
    fs.chmodSync(copy, 0o600);
    const state = inspectDatabase(copy);
    if (coverage === 'full' && state.counts.saved_searches !== expectedSavedSearches) {
      throw Error('Saved-search count disagrees with the authority; snapshot not published.');
    }
    const manifest = {
      format: 1, coverage, source, createdAt: new Date().toISOString(),
      database: databaseName, bytes: fs.statSync(copy).size,
      sha256: fileHash(copy), ...state,
    };
    fs.writeFileSync(path.join(pending, manifestName), JSON.stringify(manifest, null, 2), {
      flag: 'wx', mode: 0o600,
    });
    verifySnapshot(pending, { requireFull: coverage === 'full' });
    const name = 'jalopy-' + coverage + '-' + manifest.createdAt.replace(/[:.]/g, '-') + '-' + randomUUID() + '.jalopy-state';
    const published = path.join(parent, name);
    fs.renameSync(pending, published);
    return { directory: published, manifest };
  } catch (error) {
    // Only the directory created by this invocation is ours to remove.
    // A rejected snapshot must never leave an unsealed database behind.
    try {
      if (path.dirname(path.resolve(pending)) !== path.resolve(parent) ||
          !path.basename(pending).startsWith('.jalopy-state-')) {
        throw Error('Refusing to clean an unexpected staging directory.', { cause: error });
      }
      fs.rmSync(pending, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], 'Snapshot rejected and staging cleanup failed.', { cause: cleanupError });
    }
    throw error;
  }
}

function readManifest(dir) {
  const file = localFile(path.join(localDirectory(dir), manifestName));
  if (fs.statSync(file).size > 65536) throw Error('Invalid backup manifest.');
  const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (manifest.format !== 1 || manifest.database !== databaseName ||
      !Number.isSafeInteger(manifest.bytes) || manifest.bytes <= 0 ||
      !/^[a-f0-9]{64}$/.test(manifest.sha256 || '') ||
      !Number.isFinite(Date.parse(manifest.createdAt))) {
    throw Error('Invalid backup manifest.');
  }
  validateCoverage(manifest.coverage, manifest.source, manifest.counts?.saved_searches);
  return manifest;
}

function checkPolicy(manifest, { requireFull = false, maxAgeHours, expectedSource, now = Date.now() }) {
  if (requireFull && manifest.coverage !== 'full') throw Error('Inventory-only snapshot is not a full backup.');
  if (expectedSource && manifest.source !== expectedSource) throw Error('Snapshot source mismatch.');
  const age = now - Date.parse(manifest.createdAt);
  if (age < -300000) throw Error('Snapshot timestamp is in the future.');
  if (maxAgeHours !== undefined &&
      (!Number.isFinite(maxAgeHours) || maxAgeHours <= 0 || age > maxAgeHours * 3600000)) {
    throw Error('Snapshot exceeds permitted age.');
  }
}

function checkContents(file, manifest) {
  if (fs.statSync(file).size !== manifest.bytes || fileHash(file) !== manifest.sha256) {
    throw Error('Snapshot checksum mismatch.');
  }
  const state = inspectDatabase(file);
  if (state.tableCount !== manifest.tableCount || state.schemaSha256 !== manifest.schemaSha256 ||
      !requiredTables.every(name => state.counts[name] === manifest.counts?.[name])) {
    throw Error('Snapshot metadata and SQLite contents disagree.');
  }
}

function verifySnapshot(dir, options = {}) {
  const manifest = readManifest(dir);
  checkPolicy(manifest, options);
  checkContents(localFile(path.join(dir, databaseName)), manifest);
  return manifest;
}

module.exports = {
  databaseName, manifestName, localFile, localDirectory, inspectDatabase,
  makeSnapshot, verifySnapshot,
};
