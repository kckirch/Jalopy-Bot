const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const repoRoot = path.resolve(__dirname, '..');
const dbPathModulePath = path.join(repoRoot, 'src/database/dbPath.js');
const databasePath = path.join(repoRoot, 'src/database/database.js');
const ledgerPath = path.join(repoRoot, 'src/database/notificationRunLedger.js');

function run(db, sql) {
  return new Promise((resolve, reject) => {
    db.run(sql, (error) => error ? reject(error) : resolve());
  });
}

function close(db) {
  return new Promise((resolve, reject) => {
    db.close((error) => error ? reject(error) : resolve());
  });
}

let tempDirectory;
let previousDbPath;
let db;
let ledger;

test.before(async () => {
  previousDbPath = process.env.VEHICLE_DB_PATH;
  tempDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'jalopy-notification-ledger-'));
  process.env.VEHICLE_DB_PATH = path.join(tempDirectory, 'inventory.db');
  delete require.cache[dbPathModulePath];
  delete require.cache[databasePath];
  delete require.cache[ledgerPath];
  const database = require(databasePath);
  db = database.db;
  await database.setupDatabase();
  ledger = require(ledgerPath);
});

test.beforeEach(() => run(db, 'DELETE FROM scheduled_job_runs;'));

test.after(async () => {
  await close(db);
  delete require.cache[dbPathModulePath];
  delete require.cache[databasePath];
  delete require.cache[ledgerPath];
  if (previousDbPath === undefined) delete process.env.VEHICLE_DB_PATH;
  else process.env.VEHICLE_DB_PATH = previousDbPath;
  fs.rmSync(tempDirectory, { recursive: true, force: true });
});

test('a notification run is claimed and completed exactly once', async () => {
  const attempt = await ledger.claimNotificationRun('20260810');
  assert.ok(attempt);
  assert.equal(await ledger.finishNotificationRun('20260810', attempt, 'completed', {
    newVehicleCount: 12,
  }), true);
  const row = await ledger.getNotificationRun('20260810');
  assert.equal(row.status, 'completed');
  assert.deepEqual(row.summary, { newVehicleCount: 12 });
  assert.equal(await ledger.claimNotificationRun('20260810'), false);
});

async function secondWorker(t) {
  const save = [databasePath, ledgerPath].map((file) => require.cache[file]);
  delete require.cache[databasePath];
  delete require.cache[ledgerPath];
  const second = require(databasePath);
  const worker = require(ledgerPath);
  [require.cache[databasePath], require.cache[ledgerPath]] = save;
  t.after(() => close(second.db));
  await second.setupDatabase();
  return worker;
}

for (const outcome of ['completed', 'failed']) {
  test(`a replacement worker owns its ${outcome} result despite both late writes`, async (t) => {
    const session = '20260810';
    const other = await secondWorker(t);
    const first = await ledger.claimNotificationRun(session);
    assert.ok(first);
    assert.equal(await other.claimNotificationRun(session), false);
    await run(db, "UPDATE scheduled_job_runs SET started_at = datetime('now', '-31 minutes')");
    const second = await other.claimNotificationRun(session);
    assert.ok(second);
    assert.notEqual(first, second);
    const current = await other.getNotificationRun(session);
    assert.equal(current.attempt_id, second);
    assert.equal(current.status, 'running');
    assert.equal(await ledger.finishNotificationRun(session, first, 'completed', { late: true }), false);
    assert.deepEqual(await other.getNotificationRun(session), current);
    assert.equal(await ledger.failNotificationRun(session, first), false);
    assert.deepEqual(await other.getNotificationRun(session), current);

    const tracker = require('../src/database/notificationDeliveries').createDeliveryTracker(session, first);
    let sent = false;
    await assert.rejects(tracker.deliver(7, [['part']], async () => { sent = true; }), /needs review/);
    assert.equal(sent, false);

    const summary = { savedSearchNotificationsSent: 2 };
    if (outcome === 'completed') {
      assert.equal(await other.finishNotificationRun(session, second, 'completed', summary), true);
    } else {
      assert.equal(await other.failNotificationRun(session, second, summary), true);
    }
    const result = await ledger.getNotificationRun(session);
    assert.equal(result.status, outcome);
    assert.deepEqual(result.summary, summary);
    assert.ok(result.completed_at);
    assert.equal(await ledger.failNotificationRun(session, first), false);
    assert.deepEqual(await other.getNotificationRun(session), result);
    const next = await ledger.claimNotificationRun(session);
    if (outcome === 'completed') {
      assert.equal(next, false);
      assert.deepEqual(await other.getNotificationRun(session), result);
    } else {
      assert.ok(next);
      assert.notEqual(next, second);
    }
  });
}

test('an existing database reopens with completed rows and stale claims preserved', async (t) => {
  await run(db, 'ALTER TABLE scheduled_job_runs DROP COLUMN attempt_id');
  await run(db, `INSERT INTO scheduled_job_runs (job_name,session_id,status,summary,started_at)
    VALUES ('daily-notifications','20260809','completed','{"newVehicleCount":4}',CURRENT_TIMESTAMP),
           ('daily-notifications','20260810','running',NULL,datetime('now', '-31 minutes'))`);
  const worker = await secondWorker(t);
  assert.equal(await worker.claimNotificationRun('20260809'), false);
  assert.deepEqual((await worker.getNotificationRun('20260809')).summary, { newVehicleCount: 4 });
  assert.ok(await worker.claimNotificationRun('20260810'));
  const reopened = await secondWorker(t);
  assert.equal(await reopened.claimNotificationRun('20260810'), false);
  assert.equal((await reopened.getNotificationRun('20260809')).status, 'completed');
});

test('notification session IDs and terminal states are validated', async () => {
  await assert.rejects(ledger.claimNotificationRun('not-a-date'), /invalid/);
  const attempt = await ledger.claimNotificationRun('20260810');
  await assert.rejects(
    ledger.finishNotificationRun('20260810', attempt, 'unknown', {}),
    /terminal status is invalid/
  );
});
