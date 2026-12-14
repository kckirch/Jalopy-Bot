const { createHash } = require('node:crypto');
const { YARDS } = require('../config/yards');
const { convertYardIdToLocation } = require('../bot/utils/locationUtils');
const { normalizeSearchCriteria, validateSearchCriteria } = require('../bot/utils/searchCriteria');
const { canonicalizeYardIdForSavedSearch, matchesSavedSearchCriteria } = require('../database/savedSearchCriteria');

const { checkPilotMutation, notesMarker, pilotEditable } = require('./garageAlertPilot');
const { buildVehicleQuery, finishVehicleQuery } = require('../database/vehicleSearchQuery');

const statuses = ['create', 'edit', 'pause', 'resume', 'delete', 'preview'];
const yards = Object.fromEntries(YARDS.map((yard) => [yard.id, yard.displayName]));

function revision(row) {
  return createHash('sha256').update(JSON.stringify([
    row.id, row.yard_id, row.make, row.model, row.year_range,
    row.status, row.frequency, row.update_date,
  ])).digest('base64url');
}

function display(row, pilotOnly) {
  return {
    id: row.id, yard: row.yard_name, yardIds: row.yard_id,
    make: row.make, model: row.model, years: row.year_range,
    status: row.status, frequency: row.frequency, revision: revision(row),
    ...(pilotOnly ? { pilotEditable: pilotEditable(row) } : {}),
  };
}

function filters(body) {
  if (!Array.isArray(body.yards) || body.yards.length < 1 || body.yards.length > YARDS.length ||
      !body.yards.every((id) => Number.isSafeInteger(id) && Object.hasOwn(yards, id)) ||
      !['make', 'model', 'yearRange', 'status'].every((key) => typeof body[key] === 'string' && body[key].length <= 100)) return null;
  const criteria = normalizeSearchCriteria({ ...body, make: body.make.trim(), model: body.model.trim(),
    yearRange: body.yearRange.replace(/[–—]/g, '-') });
  const problem = validateSearchCriteria(criteria);
  if (problem) return { problem: problem.message.split(' Use Edit Search')[0] };
  const yardId = canonicalizeYardIdForSavedSearch(body.yards);
  return { ...criteria, yardId, yardName: convertYardIdToLocation(yardId) };
}

function hasRevision({ id, revision: expected }) {
  return Number.isSafeInteger(id) && id > 0 && typeof expected === 'string' && /^[\w-]{43}$/.test(expected);
}

function parseMutation(body) {
  if (!body || !statuses.includes(body.action)) return { status: 400, error: 'invalid' };
  const created = body.action === 'create';
  const preview = body.action === 'preview';
  if (!created && !preview && !hasRevision(body)) {
    return { status: 400, error: 'invalid' };
  }
  const needsFilters = created || preview || body.action === 'edit';
  const criteria = needsFilters ? filters(body) : null;
  if (needsFilters && (!criteria || criteria.problem)) {
    return { status: 400, error: 'invalid', message: criteria?.problem };
  }
  return { created, preview, criteria };
}

function previewMatches(db, criteria) {
  const { yardId, make, model, yearRange, status } = criteria;
  const { sql, params, group } = buildVehicleQuery(yardId, make, model, yearRange, status);
  // Restrict projection to public inventory fields. The Discord query still
  // determines matching make aliases, model families, years, yards and status.
  const projection = 'SELECT yard_id, vehicle_year, vehicle_make, vehicle_model, row_number FROM';
  const rows = finishVehicleQuery(db.prepare(sql.replace('SELECT * FROM', projection)).all(...params), group);
  return { status: 200, count: rows.length, matches: rows.slice(0, 8).map((row) => ({
    yard: yards[row.yard_id] || 'Yard not specified', year: row.vehicle_year, make: row.vehicle_make,
    model: row.vehicle_model, row: row.row_number,
  })) };
}

function createGarageAlertStore(db, { pilotOnly = false } = {}) {
  const find = db.prepare('SELECT * FROM saved_searches WHERE user_id = ? ORDER BY id');
  const add = db.prepare('INSERT INTO saved_searches (user_id, yard_id, yard_name, make, model, year_range, status, notes, frequency) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
  const edit = db.prepare(`UPDATE saved_searches SET yard_id = ?, yard_name = ?, make = ?, model = ?, year_range = ?, status = ?,
    update_date = CURRENT_TIMESTAMP WHERE user_id = ? AND id = ?`);
  const frequency = db.prepare('UPDATE saved_searches SET frequency = ?, update_date = CURRENT_TIMESTAMP WHERE user_id = ? AND id = ?');
  const remove = db.prepare('DELETE FROM saved_searches WHERE user_id = ? AND id = ?');
  const list = (userId) => find.all(userId).map((row) => display(row, pilotOnly));

  function mutate(userId, body) {
    const request = parseMutation(body);
    if (request.error) return request;
    const { created, preview, criteria } = request;
    if (preview) return previewMatches(db, criteria);
    return save(userId, body, created, criteria);
  }

  function save(userId, body, created, criteria) {
    // The standalone service uses the bot's SQLite file. Hold the writer lock
    // across duplicate detection and the revision check.
    db.exec('BEGIN IMMEDIATE');
    let committed = false;
    try {
      const rows = find.all(userId);
      const existing = created ? null : rows.find((row) => row.id === body.id);
      if (!created && !existing) return { status: 404, error: 'missing' };
      if (existing && revision(existing) !== body.revision) return { status: 409, error: 'stale' };
      if (pilotOnly) {
        const denied = checkPilotMutation({
          action: body.action, rows, existing, criteria,
          countMatches: (filter) => previewMatches(db, filter).count,
        });
        if (denied) return denied;
      }
      if (criteria && rows.some((row) => (created || row.id !== body.id) && matchesSavedSearchCriteria(row, criteria))) {
        return { status: 409, error: 'duplicate' };
      }
      apply(userId, body, created, criteria);
      db.exec('COMMIT');
      committed = true;
      return { status: 200, alerts: list(userId) };
    } finally {
      if (!committed) db.exec('ROLLBACK');
    }
  }

  function apply(userId, body, created, criteria) {
    if (criteria) {
      const { yardId, yardName, make, model, yearRange, status } = criteria;
      const args = [yardId, yardName, make, model, yearRange, status];
      if (created) add.run(userId, ...args, pilotOnly ? notesMarker : '', pilotOnly ? 'paused' : 'daily');
      else edit.run(...args, userId, body.id);
    } else if (body.action === 'delete') {
      remove.run(userId, body.id);
    } else {
      frequency.run(body.action === 'pause' ? 'paused' : 'daily', userId, body.id);
    }
  }

  return { list, mutate, pilotOnly };
}

module.exports = { createGarageAlertStore, yards };
