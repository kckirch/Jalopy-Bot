'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { makeSnapshot, verifySnapshot } = require('../src/database/failoverSnapshot');
const { initKey, seal, restore } = require('../src/database/backupEncryption');

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jalopy-state-test-'));
  const file = path.join(dir, 'live.db');
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA journal_mode=WAL;
    CREATE TABLE vehicles(id INTEGER PRIMARY KEY, model TEXT);
    CREATE TABLE inventory_refreshes(session_id TEXT, yard_id INT);
    CREATE TABLE saved_searches(id INTEGER PRIMARY KEY AUTOINCREMENT,user_id TEXT,notes TEXT);
    CREATE TABLE notification_deliveries(session_id TEXT,search_id INT,state TEXT,confirmed_parts INT);
    CREATE TABLE scheduled_job_runs(session_id TEXT,status TEXT);
    CREATE TABLE future_private_state(id INT, value TEXT);
    INSERT INTO vehicles VALUES(1,'Example');
    INSERT INTO inventory_refreshes VALUES('20990101',1);
    INSERT INTO saved_searches VALUES(7,'SYNTHETIC_USER','SENSITIVE_SYNTHETIC_NOTE_12345');
    INSERT INTO notification_deliveries VALUES('20990101',7,'unresolved',1),('20990101',0,'sent',4);
    INSERT INTO scheduled_job_runs VALUES('20990101','running');
    INSERT INTO future_private_state VALUES(1,'future column retained');
  `);
  t.after(() => {
    db.close();
    assert.equal(path.dirname(dir), path.resolve(os.tmpdir()));
    assert.ok(path.basename(dir).startsWith('jalopy-state-test-'));
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  const keyFile = path.join(dir, 'secret.jalopy.key');
  initKey(keyFile);
  return { dir, file, db, keyFile };
}

function snapshot(fixture, overrides = {}) {
  return makeSnapshot({
    database: fixture.file, output: fixture.dir, coverage: 'full',
    source: 'test-authority', expectedSavedSearches: 1, ...overrides,
  });
}

test('coherent full snapshot includes committed WAL, private IDs, receipts and unknown tables', t => {
  const f = setup(t);
  f.db.exec("BEGIN IMMEDIATE; INSERT INTO saved_searches VALUES(8,'pending','uncommitted')");
  const result = snapshot(f);
  f.db.exec('ROLLBACK');
  const state = verifySnapshot(result.directory, { requireFull: true, expectedSource: 'test-authority' });
  assert.equal(state.counts.saved_searches, 1);
  assert.equal(state.counts.notification_deliveries, 2);
  assert.equal(state.counts.scheduled_job_runs, 1);
  const copy = new DatabaseSync(path.join(result.directory, 'vehicles.db'), { readOnly: true });
  try {
    assert.equal(copy.prepare('SELECT id FROM saved_searches').get().id, 7);
    assert.equal(copy.prepare('SELECT state FROM notification_deliveries WHERE search_id=7').get().state, 'unresolved');
    assert.equal(copy.prepare('SELECT value FROM future_private_state').get().value, 'future column retained');
  } finally {
    copy.close();
  }
});

test('a partial emergency snapshot cannot be declared full by missing or mismatched counts', t => {
  const f = setup(t);
  assert.throws(() => snapshot(f, { expectedSavedSearches: undefined }), /authoritative/);
  assert.throws(() => snapshot(f, { expectedSavedSearches: 2 }), /disagrees/);
  const partial = snapshot(f, { coverage: 'inventory-only', expectedSavedSearches: undefined });
  assert.throws(() => verifySnapshot(partial.directory, { requireFull: true }), /not a full backup/);
  assert.throws(() => verifySnapshot(partial.directory, { expectedSource: 'other' }), /source mismatch/);
  assert.throws(() => verifySnapshot(partial.directory, { maxAgeHours: 1, now: Date.now() + 7200000 }), /age/);
  assert.equal(verifySnapshot(partial.directory).coverage, 'inventory-only');
});

test('failed snapshot removes only its own staging and preserves the prior generation', t => {
  const f = setup(t);
  const good = snapshot(f);
  const old = fs.mkdtempSync(path.join(f.dir, '.jalopy-state-'));
  fs.writeFileSync(path.join(old, 'sentinel'), 'pre-existing stage');
  const before = fs.readdirSync(f.dir).sort();
  assert.throws(() => snapshot(f, { expectedSavedSearches: 2 }), /disagrees/);
  assert.deepEqual(fs.readdirSync(f.dir).sort(), before);
  assert.equal(f.db.prepare('SELECT id FROM saved_searches').get().id, 7);
  assert.equal(verifySnapshot(good.directory, { requireFull: true }).sha256, good.manifest.sha256);
  assert.equal(fs.readFileSync(path.join(old, 'sentinel'), 'utf8'), 'pre-existing stage');
  f.db.exec('DROP TABLE notification_deliveries');
  const afterDrop = fs.readdirSync(f.dir).sort();
  assert.throws(() => snapshot(f), /missing/);
  assert.deepEqual(fs.readdirSync(f.dir).sort(), afterDrop);
  assert.equal(verifySnapshot(good.directory, { requireFull: true }).sha256, good.manifest.sha256);
});
test('modified backup fails verification and cannot be sealed', async t => {
  const f = setup(t);
  const s = snapshot(f);
  fs.appendFileSync(path.join(s.directory, 'vehicles.db'), 'changed');
  assert.throws(() => verifySnapshot(s.directory), /checksum/);
  await assert.rejects(seal({ snapshot: s.directory, keyFile: f.keyFile, output: path.join(f.dir, 'bad.jalopy.aes') }), /checksum/);
});

test('authenticated backup restores exact full SQLite bytes; ciphertext hides test private data', async t => {
  const f = setup(t);
  const s = snapshot(f);
  const ciphertext = path.join(f.dir, 'test.jalopy.aes');
  await seal({ snapshot: s.directory, keyFile: f.keyFile, output: ciphertext, requireFull: true });
  assert.equal(fs.readFileSync(ciphertext).includes(Buffer.from('SENSITIVE_SYNTHETIC_NOTE_12345')), false);
  assert.equal(fs.readFileSync(ciphertext).includes(Buffer.from('SQLite format')), false);
  assert.equal(fs.readFileSync(ciphertext).includes(fs.readFileSync(f.keyFile)), false);
  const restored = await restore({ ciphertext, keyFile: f.keyFile, output: f.dir, expectedSource: 'test-authority' });
  assert.equal(restored.manifest.sha256, s.manifest.sha256);
  assert.equal(restored.manifest.counts.saved_searches, 1);
  assert.equal(restored.manifest.counts.notification_deliveries, 2);
  await assert.rejects(seal({ snapshot: s.directory, keyFile: f.keyFile, output: ciphertext }), /overwrite/);
  assert.throws(() => initKey(f.keyFile), /EEXIST/);
});

test('wrong key, corruption and truncation fail closed without publishing plaintext restores', async t => {
  const f = setup(t);
  const s = snapshot(f);
  const ciphertext = path.join(f.dir, 'test.jalopy.aes');
  await seal({ snapshot: s.directory, keyFile: f.keyFile, output: ciphertext });
  const wrong = path.join(f.dir, 'wrong.jalopy.key');
  initKey(wrong);
  await assert.rejects(restore({ ciphertext, keyFile: wrong, output: f.dir }));
  const data = fs.readFileSync(ciphertext);
  const corrupt = path.join(f.dir, 'corrupt.jalopy.aes');
  data[Math.floor(data.length / 2)] ^= 0x40;
  fs.writeFileSync(corrupt, data);
  await assert.rejects(restore({ ciphertext: corrupt, keyFile: f.keyFile, output: f.dir }));
  const truncated = path.join(f.dir, 'truncated.jalopy.aes');
  fs.writeFileSync(truncated, data.subarray(0, 10));
  await assert.rejects(restore({ ciphertext: truncated, keyFile: f.keyFile, output: f.dir }), /Truncated/);
  assert.equal(fs.readdirSync(f.dir).some(n => n.startsWith('restored-') || n.startsWith('.jalopy-state-')), false);
});

test('inventory-only encrypted snapshot cannot silently become full recovery state', async t => {
  const f = setup(t);
  const s = snapshot(f, { coverage: 'inventory-only', expectedSavedSearches: undefined });
  const ciphertext = path.join(f.dir, 'inventory.jalopy.aes');
  await seal({ snapshot: s.directory, keyFile: f.keyFile, output: ciphertext });
  await assert.rejects(restore({ ciphertext, keyFile: f.keyFile, output: f.dir }), /not a full backup/);
  const restored = await restore({ ciphertext, keyFile: f.keyFile, output: f.dir, requireFull: false });
  assert.equal(restored.manifest.coverage, 'inventory-only');
});

test('CLI round-trip verifies source and rejects invalid options', async t => {
  const { run } = require('../scripts/backup-state');
  const f = setup(t);
  const newKey = path.join(f.dir, 'cli.jalopy.key');
  assert.equal((await run(['init-key', '--key-file', newKey])).status, 'key-created');
  const s = await run(['snapshot', '--database', f.file, '--output', f.dir,
    '--coverage', 'full', '--source', 'primary', '--expected-searches', '1']);
  const m = await run(['verify', '--snapshot', s.directory, '--require-full', '--expected-source', 'primary', '--max-age-hours', '1']);
  assert.equal(m.counts.saved_searches, 1);
  const encrypted = path.join(f.dir, 'cli.jalopy.aes');
  await run(['seal', '--snapshot', s.directory, '--key-file', newKey, '--output', encrypted, '--require-full']);
  const r = await run(['restore', '--ciphertext', encrypted, '--key-file', newKey, '--output', f.dir, '--expected-source', 'primary']);
  assert.equal(r.manifest.sha256, m.sha256);
  await assert.rejects(run(['snapshot', '--database', f.file, '--output', f.dir, '--coverage', 'full', '--source', 'primary', '--expected-searches', '']), /integer/);
  await assert.rejects(run(['verify', '--snapshot', s.directory, '--max-age-hours', 'no']), /age/);
  await assert.rejects(run(['unknown']), /Unknown/);
  await assert.rejects(run([]), /one backup operation/);
});

test('wrong schema or manifest metadata cannot pass the restore gate', t => {
  const f = setup(t);
  const s = snapshot(f);
  const manifestFile = path.join(s.directory, 'manifest.json');
  const m = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
  m.counts.saved_searches = 2;
  fs.writeFileSync(manifestFile, JSON.stringify(m));
  assert.throws(() => verifySnapshot(s.directory), /disagree/);
  f.db.exec('DROP TABLE notification_deliveries');
  assert.throws(() => snapshot(f), /missing/);
});
