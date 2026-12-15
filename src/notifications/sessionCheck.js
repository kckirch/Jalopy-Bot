const { promisify } = require('node:util');
const { db } = require('../database/database');
const { YARDS } = require('../config/yards');
const { getSessionID } = require('../utils/sessionId');

const DEFAULT_EXPECTED_YARD_IDS = Object.freeze(YARDS.map((yard) => yard.id));

function normalizeYardIds(yardIds) {
  if (!Array.isArray(yardIds)) return [];

  return [...new Set(yardIds.map(Number).filter(Number.isInteger))];
}

function checkSessionUpdates({
  database = db,
  sessionID = getSessionID(),
  expectedYardIds = DEFAULT_EXPECTED_YARD_IDS,
} = {}) {
  const yardIds = normalizeYardIds(expectedYardIds);
  if (!sessionID || yardIds.length === 0) return Promise.resolve(false);

  const placeholders = yardIds.map(() => '?').join(', ');
  const sql = `
    SELECT COUNT(DISTINCT yard_id) AS coveredYardCount
    FROM inventory_refreshes
    WHERE session_id = ?
      AND yard_id IN (${placeholders})
    HAVING COUNT(DISTINCT refresh_id) = 1
  `;

  return new Promise((resolve, reject) => {
    database.get(sql, [String(sessionID), ...yardIds], (error, result) => {
      if (error) {
        reject(error);
        return;
      }

      resolve(Number(result?.coveredYardCount) === yardIds.length);
    });
  });
}

async function beginRefresh(sessionID) {
  // Another worker may have published the day before we acquired the scrape lock.
  if (await checkSessionUpdates({ sessionID })) return false;
  await promisify(db.run).call(db,
    'DELETE FROM inventory_refreshes WHERE session_id = ?', [sessionID]);
  return true;
}

// Only the scheduler publishes a batch, after all sources have reconciled.
function publishRefresh(sessionID, refreshID) {
  return promisify(db.run).call(db, `
    INSERT INTO inventory_refreshes (session_id, yard_id, refresh_id)
    SELECT DISTINCT session_id, yard_id, refresh_id FROM vehicles
    WHERE session_id = ? AND refresh_id = ?`, [sessionID, refreshID]);
}

module.exports = {
  beginRefresh,
  checkSessionUpdates,
  publishRefresh,
};
