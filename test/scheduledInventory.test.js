const test = require('node:test');
const assert = require('node:assert/strict');
const { promisify } = require('node:util');
const execFile = promisify(require('node:child_process').execFile);
const { YARDS } = require('../src/config/yards');
const { createScheduledFixture } = require('../test-support/scheduledFixture');

const sessionID = '20261215';
const due = { sessionID, retries: 0, retryDelayMs: 0 };
const arrivals = ['ALL', 'ANY', 'ANY', 'ANY', 'NEW'];

test('only a complete reconciled refresh across every yard can trigger delivery', async (t) => {
  const fixture = await createScheduledFixture(t);
  for (const yard of YARDS) {
    for (const row of fixture.rows) {
      await fixture.inventory.insertOrUpdateVehicle(yard.id, 'HONDA', 'CIVIC', 2005, row, '', '20261214');
    }
  }
  await fixture.run(`INSERT INTO saved_searches (user_id, yard_id, make, status)
                     VALUES ('reader', 'ALL', 'HONDA', 'NEW')`);

  fixture.rows = [1];
  await assert.rejects(fixture.scheduler.runMissedMorningJobs(due), /Max retries/);
  assert.equal((await fixture.query(...arrivals)).length, 2 * YARDS.length);
  assert.equal(await fixture.ready({ sessionID }), false);
  await fixture.restart();
  assert.equal(await fixture.ready({ sessionID }), false);
  const { withScrapeLock } = require('../src/scraping/scrapeLock');
  await withScrapeLock('other', async () => {
    await assert.rejects(fixture.scheduler.runMissedMorningJobs(due), /Max retries/);
  });

  // A different third on a retry still fails the large-drop guard.
  fixture.rows = [2];
  await assert.rejects(fixture.scheduler.runMissedMorningJobs(due), /Max retries/);
  fixture.rows = [1, 2, 3, 4];
  fixture.onReconciled = async (options) => {
    assert.equal(await fixture.ready({ sessionID }), false);
    if (!options.hasMultipleLocations) throw new Error('interrupted before publication');
  };
  await assert.rejects(fixture.scheduler.runMissedMorningJobs(due), /Max retries/);
  assert.equal(fixture.posts.length, 0);
  assert.equal(fixture.dms.length, 0);
  await fixture.restart();
  assert.equal(await fixture.ready({ sessionID }), false);
  fixture.onReconciled = null;
  fixture.rows = [1, 2, 3, 5];
  // A manual write and an out-of-scope listing must not enter the digest.
  await fixture.inventory.insertOrUpdateVehicle(1020, 'HONDA', 'CIVIC', 2005, 9, '', sessionID);
  await fixture.inventory.insertOrUpdateVehicle(8888, 'HONDA', 'CIVIC', 2005, 8, '', '20261214');
  const { status, summary } = await fixture.scheduler.runMissedMorningJobs(due);
  assert.equal(status, 'completed');
  assert.equal(await fixture.ready({ sessionID }), true);
  assert.equal(summary.newVehicleCount, YARDS.length);
  assert.equal(fixture.posts.length, 1);
  assert.equal(fixture.dms.length, 1);
  const observed = await fixture.query(...arrivals, sessionID);
  assert.deepEqual(observed.map((row) => row.row_number), YARDS.map(() => 5));
  assert.equal((await fixture.query(...arrivals)).length, YARDS.length + 1);
  const count = fixture.calls.length;
  await fixture.restart();
  assert.equal((await fixture.scheduler.runMissedMorningJobs(due)).status, 'already-completed');
  assert.equal(fixture.calls.length, count);
  assert.equal(fixture.posts.length, 1);
  assert.equal(fixture.dms.length, 1);
});

test('separate incomplete attempts cannot combine to cover a missing yard', async (t) => {
  const fixture = await createScheduledFixture(t);
  for (const yard of ['1020', '1021']) {
    fixture.missingYard = yard;
    await assert.rejects(fixture.scheduler.runDailyNotificationJob(sessionID, due), /Max retries/);
    await fixture.restart();
    assert.equal(await fixture.ready({ sessionID }), false);
    assert.equal(await fixture.ready({ sessionID, expectedYardIds: [yard] }), false);
    assert.equal(fixture.posts.length, 0);
  }
  fixture.missingYard = null;
  const { status } = await fixture.scheduler.runDailyNotificationJob(sessionID, due);
  assert.equal(status, 'completed');
  assert.equal(fixture.posts.length, 1);
});

test('manual observations preserve evening arrivals and cannot replace the next scheduled refresh', async (t) => {
  const fixture = await createScheduledFixture(t);
  const { getSessionID } = require('../src/utils/sessionId');
  const timezone = 'Etc/GMT+7';
  const evening = getSessionID(new Date('2026-12-15T01:00:00Z'), timezone);
  const morning = getSessionID(new Date('2026-12-15T07:01:00Z'), timezone);
  for (const { id } of YARDS) {
    const observe = (day) => fixture.inventory.insertOrUpdateVehicle(id, 'HONDA', 'CIVIC', 2005, 1, '', day);
    await observe('20261214');
    assert.equal((await observe(evening)).status, 'NEW');
  }
  assert.equal((await fixture.query(...arrivals)).length, YARDS.length);
  assert.equal(await fixture.ready({ sessionID }), false);
  for (const { id } of YARDS) {
    await fixture.inventory.insertOrUpdateVehicle(id, 'HONDA', 'CIVIC', 2005, 1, '', morning);
    await fixture.inventory.markInactiveVehicles(morning, { yardIds: [id] });
  }
  assert.equal(await fixture.ready({ sessionID }), false);
  const recover = (clock) => fixture.scheduler.recoverDueScheduledJobs({
    now: new Date(`2026-12-15T${clock}:00Z`), timezone, retries: 0,
  });
  fixture.rows = [1, 2];
  assert.equal((await recover('11:59')).status, 'not-due');
  assert.equal(fixture.calls.length, 0);
  assert.equal((await recover('12:00')).status, 'inventory-ready');
  assert.equal(fixture.calls.length, 2);
  assert.equal(await fixture.ready({ sessionID }), true);
  assert.equal(fixture.posts.length, 0);
  await fixture.restart();
  assert.equal((await recover('12:45')).summary.newVehicleCount, YARDS.length);
  assert.equal(fixture.calls.length, 2);
  assert.equal(fixture.posts.length, 1);
  assert.deepEqual((await fixture.query(...arrivals)).map((r) => r.row_number), YARDS.map(() => 2));
});

test('an arrival missing from a failed retry is still new when the final refresh finds it', async (t) => {
  const f = await createScheduledFixture(t);
  await f.run(`INSERT INTO saved_searches (user_id, yard_id, make, status)
               VALUES ('reader', 'ALL', 'HONDA', 'NEW')`);
  f.onReconciled = async (options) => {
    if (!options.hasMultipleLocations) throw new Error('source interrupted');
  };
  for (const rows of [[1, 2], [1]]) {
    f.rows = rows;
    await assert.rejects(f.scheduler.runMissedMorningJobs(due), /Max retries/);
    assert.equal(await f.ready({ sessionID }), false);
    assert.equal(f.posts.length + f.dms.length, 0);
    await f.restart();
  }
  assert.equal((await f.query('ALL', 'ANY', 'ANY', 'ANY', 'INACTIVE')).length, YARDS.length);
  f.onReconciled = null;
  f.rows = [1, 2];
  const result = await f.scheduler.runMissedMorningJobs(due);
  assert.equal(result.status, 'completed');
  assert.equal(result.summary.newVehicleCount, 2 * YARDS.length);
  for (const message of [f.posts[0], f.dms[0].payload]) {
    const matches = message.embeds.filter((card) => card.data.description.includes('Row 2'));
    assert.equal(matches.length, YARDS.length);
  }
  assert.equal((await f.scheduler.runDailyNotificationJob('20261216', due)).summary.newVehicleCount, 0);
  assert.equal(f.dms.length, 1);
});

test('a second process cannot scrape over a running refresh or replace a completed one', async (t) => {
  const f = await createScheduledFixture(t);
  const worker = `
    const { withScrapeLock } = require('./src/scraping/scrapeLock');
    withScrapeLock('scheduled:20261215', async () => console.log('started'))
      .catch(error => console.log(error.code));
  `;
  f.rows = [1];
  let observed;
  f.onReconciled = async (options) => {
    if (options.hasMultipleLocations) {
      const result = await execFile(process.execPath, ['-e', worker], { timeout: 15000 });
      observed = result.stdout.trim();
    }
  };
  await f.scheduler.ensureCurrentInventorySession(sessionID, due);
  assert.equal(observed, 'SCRAPE_IN_PROGRESS');
  assert.equal(await f.ready({ sessionID }), true);
  const ids = async () => (await f.query(...arrivals, sessionID)).map((v) => v.id);
  const published = await ids();
  assert.equal(published.length, YARDS.length);
  await f.run(`INSERT INTO saved_searches (user_id, yard_id, make, status)
               VALUES ('reader', 'ALL', 'HONDA', 'NEW')`);
  const count = f.calls.length;
  // A second worker had observed an incomplete session before the first finished.
  await f.restart();
  f.onReconciled = null;
  f.rows = [2];
  await f.scheduler.scrapeAllJunkyards(sessionID);
  assert.equal(f.calls.length, count);
  assert.deepEqual(await ids(), published);
  assert.equal((await f.scheduler.runMissedMorningJobs(due)).summary.newVehicleCount, YARDS.length);
  assert.equal(f.posts.length, 1);
  assert.equal(f.dms.length, 1);
  assert.equal(f.dms[0].payload.embeds.length, YARDS.length);
});

test('legacy arrivals survive a missed attempt without promoting older active vehicles', async (t) => {
  const f = await createScheduledFixture(t);
  await f.run('ALTER TABLE vehicles DROP COLUMN discovery_session_id');
  const insert = (row, status) => f.run(`
    INSERT INTO vehicles (yard_id, vehicle_make, vehicle_model, vehicle_year,
      row_number, vehicle_status, session_id)
    VALUES (1020, 'HONDA', 'CIVIC', 2005, ?, ?, ?)`, [row, status, sessionID]);
  await insert(1, 'NEW');
  await insert(2, 'ACTIVE');
  await f.restart();
  const observe = (row) => f.inventory.insertOrUpdateVehicle(
    1020, 'HONDA', 'CIVIC', 2005, row, '', sessionID, 'retry'
  );
  await observe(3);
  await observe(4);
  await f.inventory.markInactiveVehicles(sessionID, { yardIds: [1020], refreshID: 'retry' });
  assert.equal((await f.query('ALL', 'ANY', 'ANY', 'ANY', 'INACTIVE')).length, 2);
  await f.restart();
  assert.equal((await observe(1)).status, 'NEW');
  assert.equal((await observe(2)).status, 'ACTIVE');
});

test('exiting during a scrape releases the reservation for the next process', async (t) => {
  const f = await createScheduledFixture(t);
  const worker = `
    const { withScrapeLock } = require('./src/scraping/scrapeLock');
    withScrapeLock('scheduled:20261215', () => process.exit(0));
  `;
  await execFile(process.execPath, ['-e', worker], { timeout: 15000 });
  await f.scheduler.ensureCurrentInventorySession(sessionID, due);
  assert.equal(await f.ready({ sessionID }), true);
});
