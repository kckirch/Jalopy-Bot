const { db } = require('./database');
const { summarizeError } = require('../utils/errorSummary');
const { YARDS } = require('../config/yards');

const MIN_RECONCILIATION_COVERAGE_RATIO = 0.5;

const YARD_NAMES = Object.freeze(
  Object.fromEntries(YARDS.map((yard) => [yard.id, yard.databaseName]))
);

const FIND_VEHICLE_SQL = `
  SELECT id, vehicle_status, session_id, discovery_session_id
  FROM vehicles
  WHERE yard_id = ?
    AND vehicle_make = ?
    AND vehicle_model = ?
    AND vehicle_year = ?
    AND row_number = ?
`;

const UPDATE_VEHICLE_SQL = `
  UPDATE vehicles
  SET vehicle_status = ?,
      last_seen = datetime('now'),
      last_updated = datetime('now'),
      session_id = ?,
      refresh_id = COALESCE(?, refresh_id)
  WHERE id = ?;
`;

const INSERT_VEHICLE_SQL = `
  INSERT INTO vehicles (
    yard_id,
    yard_name,
    vehicle_make,
    vehicle_model,
    vehicle_year,
    row_number,
    first_seen,
    last_seen,
    vehicle_status,
    notes,
    date_added,
    last_updated,
    session_id,
    discovery_session_id,
    refresh_id
  )
  VALUES (?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'), 'NEW', ?, datetime('now'), datetime('now'), ?, ?, ?)
`;

function resolveScrapeLogMode() {
  const value = String(process.env.SCRAPE_LOG_MODE || 'summary')
    .trim()
    .toLowerCase();
  return value === 'full' ? 'full' : 'summary';
}

function isFullScrapeLoggingEnabled() {
  return resolveScrapeLogMode() === 'full';
}

function logFullScrapeDetails(...args) {
  if (isFullScrapeLoggingEnabled()) {
    console.log(...args);
  }
}

function getYardNameById(yardId) {
  return YARD_NAMES[yardId] || 'Unknown Yard';
}

function normalizeYardIds(yardIds) {
  if (!Array.isArray(yardIds)) {
    return [];
  }

  return [...new Set(
    yardIds
      .map((id) => parseInt(id, 10))
      .filter((id) => !Number.isNaN(id))
  )];
}

function getReconciliationCoverage(sessionID, scopedYardIds, refreshID) {
  const column = refreshID ? 'refresh_id' : 'session_id';
  const key = refreshID || sessionID;
  const placeholders = scopedYardIds.map(() => '?').join(', ');
  const sql = `
    SELECT
      yard_id,
      SUM(CASE WHEN ${column} = ? THEN 1 ELSE 0 END) AS current_count,
      SUM(
        CASE
          WHEN vehicle_status != 'INACTIVE' OR ${column} = ? THEN 1
          ELSE 0
        END
      ) AS comparable_count
    FROM vehicles
    WHERE yard_id IN (${placeholders})
    GROUP BY yard_id;
  `;

  return new Promise((resolve, reject) => {
    db.all(
      sql,
      [key, key, ...scopedYardIds],
      (error, rows) => {
        if (error) {
          console.error(
            'Error validating inactive reconciliation coverage:',
            summarizeError(error)
          );
          reject(error);
          return;
        }
        resolve(rows || []);
      }
    );
  });
}

async function validateReconciliationCoverage(sessionID, scopedYardIds, refreshID) {
  const rows = await getReconciliationCoverage(sessionID, scopedYardIds, refreshID);
  const coverageByYard = new Map(rows.map((row) => [row.yard_id, row]));
  const hasUnsafeYard = scopedYardIds.some((yardId) => {
    const coverage = coverageByYard.get(yardId);
    if (!coverage || coverage.current_count < 1) return true;
    return (
      coverage.current_count / coverage.comparable_count <
      MIN_RECONCILIATION_COVERAGE_RATIO
    );
  });

  if (hasUnsafeYard) {
    throw new Error(
      'Inactive reconciliation blocked because current yard coverage dropped below the safety threshold.'
    );
  }
}

async function markInactiveVehicles(sessionID, options = {}) {
  const scopedYardIds = normalizeYardIds(options.yardIds);

  if (scopedYardIds.length === 0) {
    console.warn('markInactiveVehicles skipped: no scoped yard IDs provided.');
    return;
  }

  const { refreshID } = options;
  await validateReconciliationCoverage(sessionID, scopedYardIds, refreshID);

  const placeholders = scopedYardIds.map(() => '?').join(', ');
  const sql = `
    UPDATE vehicles
    SET discovery_session_id = CASE
          WHEN vehicle_status = 'NEW' THEN session_id ELSE discovery_session_id END,
        vehicle_status = 'INACTIVE'
    WHERE ${refreshID ? 'refresh_id' : 'session_id'} IS NOT ?
      AND yard_id IN (${placeholders});
  `;

  return new Promise((resolve, reject) => {
    db.run(sql, [refreshID || sessionID, ...scopedYardIds], function onMarkInactive(error) {
      if (error) {
        console.error(
          'Error marking vehicles as INACTIVE:',
          summarizeError(error)
        );
        reject(error);
        return;
      }

      console.log(
        `Marked ${this.changes} vehicles as INACTIVE for session ${sessionID} in yards [${scopedYardIds.join(', ')}].`
      );
      resolve(this.changes);
    });
  });
}

function findExistingVehicle({ yardId, make, model, year, rowNumber }) {
  return new Promise((resolve, reject) => {
    db.get(
      FIND_VEHICLE_SQL,
      [yardId, make, model, year, rowNumber],
      (error, row) => {
        if (error) {
          console.error(
            'Error searching for existing vehicle:',
            summarizeError(error)
          );
          reject(error);
          return;
        }
        resolve(row);
      }
    );
  });
}

function updateExistingVehicle(row, sessionID, refreshID) {
  // Legacy NEW rows only have session_id. Reconciliation preserves it before
  // marking a missing row inactive, so a same-day return is still an arrival.
  const discovered = row.discovery_session_id ?? (row.vehicle_status === 'NEW' ? row.session_id : null);
  const finalStatus = discovered === sessionID ? 'NEW' : 'ACTIVE';
  return new Promise((resolve, reject) => {
    db.run(
      UPDATE_VEHICLE_SQL,
      [finalStatus, sessionID, refreshID, row.id],
      (error) => {
        if (error) {
          console.error(
            'Error updating existing vehicle:',
            summarizeError(error)
          );
          reject(error);
          return;
        }

        logFullScrapeDetails(
          `Updated existing vehicle with ID ${row.id} to status '${finalStatus}' and session ID ${sessionID}`
        );
        resolve({ action: 'updated', id: row.id, status: finalStatus });
      }
    );
  });
}

function insertNewVehicle(vehicle, yardName) {
  const { yardId, make, model, year, rowNumber, notes, sessionID } = vehicle;
  return new Promise((resolve, reject) => {
    db.run(
      INSERT_VEHICLE_SQL,
      [yardId, yardName, make, model, year, rowNumber, notes, sessionID, sessionID, vehicle.refreshID],
      function onInsertVehicle(error) {
        if (error) {
          console.error(
            'Error inserting new vehicle:',
            summarizeError(error)
          );
          reject(error);
          return;
        }

        logFullScrapeDetails(
          `🆕 Inserted new vehicle: Yard ID = ${yardId}, Make = ${make}, Model = ${model}, Year = ${year}, Row = ${rowNumber}, Session ID = ${sessionID} 🆕`
        );
        resolve({ action: 'inserted', id: this.lastID, status: 'NEW' });
      }
    );
  });
}

async function insertOrUpdateVehicle(
  yardId,
  make,
  model,
  year,
  rowNumber,
  notes,
  sessionID,
  refreshID = null
) {
  const vehicle = { yardId, make, model, year, rowNumber, notes, sessionID, refreshID };
  logFullScrapeDetails(
    `Processing vehicle: Yard ID = ${yardId}, Make = ${make}, Model = ${model}, Year = ${year}, Row = ${rowNumber}, Session ID = ${sessionID}`
  );
  logFullScrapeDetails(
    `Yard ID type: ${typeof yardId}, Yard ID value: ${yardId}`
  );

  const yardName = getYardNameById(yardId);
  if (yardName === 'Unknown Yard') {
    console.warn('Warning: Yard name not found for provided yard ID.');
  }

  const existingVehicle = await findExistingVehicle(vehicle);
  return existingVehicle
    ? updateExistingVehicle(existingVehicle, sessionID, refreshID)
    : insertNewVehicle(vehicle, yardName);
}

module.exports = {
  insertOrUpdateVehicle,
  markInactiveVehicles,
};
