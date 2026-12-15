const { createHash } = require('node:crypto');
const { promisify } = require('node:util');
const { db } = require('./database');
const { JOB_NAME } = require('./notificationRunLedger');

const get = promisify(db.get).bind(db);

// Leave a part unresolved if the process exits or the send outcome is ambiguous.
// Only a definite rejection can return that part to automatic recovery.
async function reservePart(key, hash, total, confirmed, attemptID) {
  const row = await get(`
    INSERT INTO notification_deliveries (session_id, search_id, plan_hash, total_parts, state)
    SELECT ?, ?, ?, ?, 'unresolved' FROM scheduled_job_runs
    WHERE job_name = ? AND session_id = ? AND attempt_id = ? AND status = 'running'
    ON CONFLICT(session_id, search_id) DO UPDATE SET
      state = 'unresolved', updated_at = CURRENT_TIMESTAMP,
      plan_hash = excluded.plan_hash, total_parts = excluded.total_parts
    WHERE state = 'ready' AND confirmed_parts = ?
      AND (confirmed_parts = 0 OR plan_hash = excluded.plan_hash)
    RETURNING confirmed_parts`, [...key, hash, total, JOB_NAME, key[0], attemptID, confirmed]);
  if (!row) throw new Error('Notification part needs review before delivery.');
}

async function recordResult(key, hash, confirmed, sent) {
  const next = confirmed + Number(sent);
  const row = await get(`
    UPDATE notification_deliveries
    SET confirmed_parts = ?, state = CASE WHEN total_parts = ? THEN 'sent' ELSE 'ready' END,
        updated_at = CURRENT_TIMESTAMP
    WHERE session_id = ? AND search_id = ? AND plan_hash = ?
      AND confirmed_parts = ? AND state = 'unresolved'
    RETURNING state`, [next, next, ...key, hash, confirmed]);
  if (!row) throw new Error('Notification receipt could not be recorded.');
}

function isDefiniteRejection(error) {
  return error?.status >= 400 && error.status < 500 && error.status !== 408;
}

function createDeliveryTracker(sessionID, attemptID) {
  return {
    async sent(searchId) {
      const row = await get(`SELECT state FROM notification_deliveries
        WHERE session_id = ? AND search_id = ?`, [sessionID, searchId]);
      return row?.state === 'sent';
    },
    async deliver(searchId, chunks, send) {
      const key = [sessionID, searchId];
      const receipt = await get(`
        SELECT confirmed_parts, state, plan_hash FROM notification_deliveries
        WHERE session_id = ? AND search_id = ?`, key);
      if (receipt?.state === 'sent') return;
      if (receipt?.state === 'unresolved') throw new Error('Notification outcome is unresolved.');

      // Keep a single counter because messages are sent and acknowledged in order.
      // A changed inventory must never shift a previously sent chunk into the next one.
      const plan = JSON.stringify(chunks, (name, value) => name === 'timestamp' ? undefined : value);
      const hash = createHash('sha256').update(plan).digest('hex');
      if (receipt?.confirmed_parts && receipt.plan_hash !== hash) {
        throw new Error('The partially delivered notification changed. Review before continuing.');
      }
      for (let part = receipt?.confirmed_parts ?? 0; part < chunks.length; part += 1) {
        await reservePart(key, hash, chunks.length, part, attemptID);
        try {
          await send(part);
        } catch (error) {
          if (isDefiniteRejection(error)) {
            await recordResult(key, hash, part, false);
          }
          throw error;
        }
        await recordResult(key, hash, part, true);
      }
    },
    async unresolvedCount() {
      const row = await get(`
        SELECT COUNT(*) AS count FROM notification_deliveries
        WHERE session_id = ? AND state = 'unresolved'`, [sessionID]);
      return row.count;
    },
  };
}

module.exports = { createDeliveryTracker };
