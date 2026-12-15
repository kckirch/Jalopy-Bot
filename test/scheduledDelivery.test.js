const test = require('node:test');
const assert = require('node:assert/strict');
const { createScheduledFixture } = require('../test-support/scheduledFixture');

const sessionID = '20261215';

async function setup(t) {
  const f = await createScheduledFixture(t);
  f.notify = (day = sessionID) => f.scheduler.runDailyNotificationJob(day, { retries: 0 });
  f.subscribe = (user, frequency = 'daily') => f.run(`
    INSERT INTO saved_searches (user_id, yard_id, make, status, frequency)
    VALUES (?, 'ALL', 'HONDA', 'ACTIVE', ?)`, [user, frequency]);
  await f.subscribe('first');
  return f;
}

test('a failed final ledger update and a restart do not repeat either confirmed delivery', async (t) => {
  const f = await setup(t);
  await f.run(`CREATE TRIGGER fail_finish BEFORE UPDATE OF status ON scheduled_job_runs
               WHEN NEW.status = 'completed' BEGIN SELECT RAISE(ABORT, 'fixture'); END`);
  await assert.rejects(f.notify(), /fixture/);
  assert.equal(f.posts.length, 1);
  assert.equal(f.dms.length, 1);
  await f.restart();
  await f.run('DROP TRIGGER fail_finish');
  f.history = []; // The confirmed digest has already scrolled out of the recent messages.
  f.lookup = async () => { throw new Error('should not fetch a delivered subscription'); };
  const retry = await f.notify();
  assert.equal(retry.status, 'completed');
  f.lookup = null;
  assert.equal(retry.summary.savedSearchNotificationsSent, 0);
  assert.equal(retry.summary.channelMessagesSent, 0);
  assert.equal(f.posts.length, 1);
  assert.equal(f.dms.length, 1);
  assert.equal((await f.notify('20261216')).status, 'completed');
  assert.equal(f.posts.length, 2);
  assert.equal(f.dms.length, 2);
});

test('failures before and during send retry only unsent alerts and respect pauses', async (t) => {
  const f = await setup(t);
  await f.subscribe('lookup');
  await f.subscribe('rejected');
  await f.subscribe('paused', 'paused');
  f.lookup = async (user) => {
    if (user === 'lookup') throw new Error('before sending');
  };
  const send = f.send;
  f.send = async (user, message) => {
    if (user === 'rejected') throw Object.assign(new Error('rejected'), { status: 403 });
    return send(user, message);
  };
  const first = await f.notify();
  assert.equal(first.status, 'failed');
  assert.equal(first.summary.savedSearchFailures, 2);
  assert.equal(first.summary.savedSearchNotificationsSent, 1);
  assert.equal(first.summary.pausedSavedSearches, 1);
  await f.restart();
  f.lookup = null;
  f.send = send;
  const retry = await f.notify();
  assert.equal(retry.status, 'completed');
  assert.equal(retry.summary.savedSearchNotificationsSent, 2);
  assert.equal(retry.summary.pausedSavedSearches, 1);
  assert.equal(f.posts.length, 1);
  assert.deepEqual(f.dms.map(({ user }) => user), ['first', 'lookup', 'rejected']);
});

test('an interrupted receipt stays unresolved across restart, even when the alert is now paused', async (t) => {
  const f = await setup(t);
  await f.run(`CREATE TRIGGER lost_receipt BEFORE UPDATE ON notification_deliveries
               WHEN NEW.search_id > 0 AND NEW.state = 'sent' BEGIN SELECT RAISE(ABORT, 'lost'); END`);
  const first = await f.notify();
  assert.equal(first.status, 'failed');
  assert.equal(first.summary.unresolvedDeliveries, 1);
  assert.equal(f.dms.length, 1);
  await f.restart();
  await f.run('DROP TRIGGER lost_receipt');
  const retry = await f.notify();
  assert.equal(retry.status, 'failed');
  assert.equal(retry.summary.unresolvedDeliveries, 1);
  assert.equal(f.dms.length, 1);
  await f.run("UPDATE saved_searches SET frequency = 'paused'");
  assert.equal((await f.notify()).status, 'failed');
  assert.deepEqual(await f.all('SELECT state, confirmed_parts FROM notification_deliveries WHERE search_id > 0'),
    [{ state: 'unresolved', confirmed_parts: 0 }]);
  // Operator confirmed the single part arrived.
  await f.run("UPDATE notification_deliveries SET state = 'sent', confirmed_parts = 1 WHERE search_id = 1");
  assert.equal((await f.notify()).status, 'completed');
  assert.equal(f.dms.length, 1);
});

test('each subscription resumes at its next confirmed position after a multipart rejection', async (t) => {
  const f = await setup(t);
  f.rows = Array.from({ length: 24 }, (_, index) => index + 1);
  const send = f.send;
  f.send = async (user, message) => {
    if (f.dms.length === 1) throw Object.assign(new Error('rejected'), { status: 429 });
    return send(user, message);
  };
  assert.equal((await f.notify()).status, 'failed');
  assert.equal(f.dms.length, 1);
  const [progress] = await f.all(`SELECT * FROM notification_deliveries WHERE search_id = 1`);
  assert.equal(progress.confirmed_parts, 1);
  assert.ok(progress.total_parts > 1);
  assert.equal(progress.state, 'ready');
  const posts = f.posts.length;
  await f.restart();
  f.send = send;
  const retry = await f.notify();
  assert.equal(retry.status, 'completed');
  assert.equal(retry.summary.savedSearchNotificationsSent, 1);
  assert.equal(f.posts.length, posts);
  assert.equal(f.dms.length, progress.total_parts);
  assert.equal(f.dms.filter(({ payload }) => payload.content).length, 1);
  assert.equal(f.dms.filter(({ payload }) => payload.components).length, 1);
  const embeds = f.dms.flatMap(({ payload }) => payload.embeds);
  const footers = embeds.map((embed) => embed.data.footer.text);
  assert.equal(new Set(footers).size, footers.length);
});

test('partial sends never shift to a changed result set or blindly retry an ambiguous outcome', async (t) => {
  await createScheduledFixture(t);
  const { claimNotificationRun } = require('../src/database/notificationRunLedger');
  const { createDeliveryTracker } = require('../src/database/notificationDeliveries');
  const tracker = createDeliveryTracker(sessionID, await claimNotificationRun(sessionID));
  const parts = [['first'], ['second']];
  const sent = [];
  await assert.rejects(tracker.deliver(1, parts, async (index) => {
    if (index === 1) throw Object.assign(new Error('rejected'), { status: 400 });
    sent.push(index);
  }), /rejected/);
  const record = async (index) => sent.push(index);
  await assert.rejects(tracker.deliver(1, [['different']], record), /changed/);
  await tracker.deliver(1, parts, record);
  await tracker.deliver(1, parts, record);
  assert.deepEqual(sent, [0, 1]);
  await assert.rejects(tracker.deliver(2, parts, async () => {
    throw new Error('connection lost');
  }), /connection lost/);
  await assert.rejects(tracker.deliver(2, parts, record), /unresolved/);
  assert.equal(await tracker.unresolvedCount(), 1);
  assert.deepEqual(sent, [0, 1]);
});
