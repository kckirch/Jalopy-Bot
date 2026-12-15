const { db } = require('./database');
const { summarizeError } = require('../utils/errorSummary');
const { buildVehicleQuery, finishVehicleQuery } = require('./vehicleSearchQuery');
const {
  getMakeVariations,
  getModelFamilyNames,
  normalizeModelForLooseComparison,
  parseYardIds,
  scoreModelSuggestion,
} = require('./vehicleSearchNormalization');

function queryAll(sql, params, failureMessage) {
  return new Promise((resolve, reject) => {
    db.all(sql, params, (error, rows) => {
      if (error) {
        console.error(failureMessage, summarizeError(error));
        reject(error);
        return;
      }

      resolve(rows);
    });
  });
}

async function queryVehicles(yardId, make, model, yearInput, status, sessionID) {
  const query = buildVehicleQuery(yardId, make, model, yearInput, status);
  if (!query) return [];
  if (sessionID) {
    query.sql += ` AND session_id = ? AND EXISTS (
      SELECT 1 FROM inventory_refreshes r
      WHERE r.session_id = vehicles.session_id AND r.yard_id = vehicles.yard_id
        AND r.refresh_id = vehicles.refresh_id
    )`;
    query.params.push(sessionID);
  }
  const rows = await queryAll(query.sql, query.params, 'Failed to query vehicles:');
  return finishVehicleQuery(rows, query.group);
}

function getModelSuggestionsForNoResults(
  make = 'ANY',
  modelInput = '',
  yardId = 'ALL',
  limit = 8
) {
  const normalizedMake = String(make || 'ANY').trim().toUpperCase();
  const normalizedInput = normalizeModelForLooseComparison(modelInput);
  const upperInput = String(modelInput || '').trim().toUpperCase();
  const normalizedLimit =
    Number.isInteger(limit) && limit > 0 ? Math.min(limit, 25) : 8;
  const yardIds = parseYardIds(yardId);

  let sql = `
    SELECT vehicle_model AS model, COUNT(*) AS count
    FROM vehicles
    WHERE 1 = 1
  `;
  const params = [];

  if (normalizedMake !== 'ANY' && normalizedMake !== '') {
    const makes = getMakeVariations(normalizedMake);
    sql += ` AND (${makes.map(() => 'vehicle_make LIKE ?').join(' OR ')})`;
    params.push(...makes);
  }

  if (yardId !== 'ALL' && Array.isArray(yardIds) && yardIds.length > 0) {
    sql += ` AND yard_id IN (${yardIds.map(() => '?').join(', ')})`;
    params.push(...yardIds);
  }

  sql += `
    GROUP BY vehicle_model
    ORDER BY count DESC, vehicle_model ASC
  `;

  return queryAll(
    sql,
    params,
    'Failed to query no-result model suggestions:'
  ).then((rows) => {
    const rankedRows = [
      ...(rows || []),
      ...getModelFamilyNames(normalizedMake).map((model) => ({ model, count: 0 })),
    ]
      // Discord choice labels/values cannot exceed 100 characters. Never truncate a filter.
      .filter((row) => typeof row.model === 'string' && row.model.length <= 100 &&
        normalizeModelForLooseComparison(row.model) !== '')
      .map((row) => {
        const normalizedModel = normalizeModelForLooseComparison(row.model);
        return {
          model: row.model,
          count: row.count,
          score: scoreModelSuggestion(
            row.model,
            normalizedModel,
            upperInput,
            normalizedInput
          ),
        };
      })
      .filter((row) => row.score > 0)
      .sort(
        (left, right) =>
          right.score - left.score ||
          right.count - left.count ||
          String(left.model).localeCompare(String(right.model))
      );

    const uniqueModels = [];
    const seen = new Set();
    for (const row of rankedRows) {
      const key = normalizeModelForLooseComparison(row.model);
      if (seen.has(key)) {
        continue;
      }

      seen.add(key);
      uniqueModels.push(row.model);
      if (uniqueModels.length >= normalizedLimit) {
        break;
      }
    }

    return uniqueModels;
  });
}

function getModelSuggestions(make = 'ANY', partialModel = '', limit = 25) {
  // Historical models remain selectable even when no matching vehicle is active.
  return getModelSuggestionsForNoResults(make, partialModel, 'ALL', limit)
    .then((models) => models.map((model) => ({ model })));
}

module.exports = {
  db,
  getModelSuggestions,
  getModelSuggestionsForNoResults,
  queryVehicles,
};
