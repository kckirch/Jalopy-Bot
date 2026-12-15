const test = require('node:test');
const assert = require('node:assert/strict');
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
