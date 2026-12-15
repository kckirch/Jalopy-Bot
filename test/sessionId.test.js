const test = require('node:test');
const assert = require('node:assert/strict');

const { getSessionID } = require('../src/utils/sessionId');

const { getSchedulerContext, resolveSchedulerTimezone } = require('../src/notifications/schedulerTime');

test('manual and scheduled sessions advance at local midnight, including seasonal offsets', () => {
  assert.equal(resolveSchedulerTimezone({}), 'Etc/GMT+7');
  assert.equal(resolveSchedulerTimezone({ SCHEDULER_TIMEZONE: '  America/Boise  ' }), 'America/Boise');
  for (const [zone, month, midnight] of [
    ['Etc/GMT+7', '12', '07'], ['Etc/GMT+7', '07', '07'],
    ['America/Boise', '12', '07'], ['America/Boise', '07', '06'],
  ]) {
    const boundary = Date.parse(`2026-${month}-15T${midnight}:00:00Z`);
    for (const [instant, day] of [
      [`2026-${month}-14T23:59:59Z`, '14'], [`2026-${month}-15T00:00:00Z`, '14'],
      [boundary - 1, '14'], [boundary, '15'],
    ]) {
      const date = new Date(instant);
      assert.equal(getSessionID(date, zone), `2026${month}${day}`);
      assert.equal(getSessionID(date, zone), getSchedulerContext(date, zone).sessionID);
    }
  }
});
