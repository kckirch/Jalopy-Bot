const { randomBytes } = require('node:crypto');

const limits = Object.freeze({
  'garage-alert-groups/v1': 65536,
  'garage-yard-activity/v1': 280000,
  'garage-yard-checklist/v1': 240 * 1024,
  'garage-yard-plan/v1': 240 * 1024,
  'garage-contribution-confirmed/v1': 255000,
});
const keys = Object.keys(limits);
const revision = () => randomBytes(32).toString('base64url');
const isRevision = value => typeof value === 'string' && /^(?:[A-Za-z0-9_-]{43})?$/.test(value);
const invalid = { status: 400, error: 'invalid' };
const stale = { status: 409, error: 'stale' };
const pending = { status: 503, error: 'not-imported' };

function validValue(kind, value) {
  if (!Object.hasOwn(limits, kind) || typeof value !== 'string' || Buffer.byteLength(value) > limits[kind]) return false;
  try {
    const decoded = JSON.parse(value);
    return decoded !== null && typeof decoded === 'object' && !Array.isArray(decoded);
  } catch { return false; }
}

// One row for each collection, including explicitly absent legacy records.
// Import is one transaction, never a lazy read of Blob for every missing key.
function createGaragePrivateRecords(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS garage_private_records_v1 (
    owner TEXT NOT NULL, kind TEXT NOT NULL, value TEXT, revision TEXT NOT NULL,
    PRIMARY KEY(owner, kind)
  )`);
  const read = db.prepare('SELECT value, revision FROM garage_private_records_v1 WHERE owner=? AND kind=?');
  const count = db.prepare('SELECT count(*) AS total FROM garage_private_records_v1 WHERE owner=?');
  const insert = db.prepare('INSERT INTO garage_private_records_v1(owner, kind, value, revision) VALUES(?,?,?,?)');
  const update = db.prepare('UPDATE garage_private_records_v1 SET value=?, revision=? WHERE owner=? AND kind=? AND revision=?');
  const snapshot = owner => Object.fromEntries(keys.map(kind => {
    const row = read.get(owner, kind);
    return [kind, row ? { value: row.value, revision: row.revision } : null];
  }));

  return {
    handle(owner, input) {
      if (!input || typeof input !== 'object' || Array.isArray(input)) return invalid;
      if (input.op === 'status' && Object.keys(input).length === 1) {
        return { status: 200, ready: count.get(owner).total === keys.length };
      }
      if (input.op === 'seed' && Object.keys(input).length === 2) {
        const records = input.records;
        if (!records || typeof records !== 'object' || Array.isArray(records) ||
            Object.keys(records).length !== keys.length ||
            !keys.every(kind => Object.hasOwn(records, kind) && (records[kind] === null || validValue(kind, records[kind])))) return invalid;
        db.exec('BEGIN IMMEDIATE');
        let committed = false;
        try {
          if (count.get(owner).total !== 0) return stale;
          for (const kind of keys) {
            const value = records[kind];
            insert.run(owner, kind, value, value === null ? '' : revision());
          }
          db.exec('COMMIT');
          committed = true;
          return { status: 200, records: snapshot(owner) };
        } finally { if (!committed) db.exec('ROLLBACK'); }
      }
      if (!Object.hasOwn(limits, input.kind)) return invalid;
      if (count.get(owner).total !== keys.length) return pending;
      if (input.op === 'read' && Object.keys(input).length === 2) {
        const row = read.get(owner, input.kind);
        return row ? { status: 200, value: row.value, revision: row.revision } : pending;
      }
      if (input.op !== 'write' || Object.keys(input).length !== 4 ||
          !isRevision(input.expected) || !validValue(input.kind, input.value)) return invalid;
      const next = revision();
      const result = update.run(input.value, next, owner, input.kind, input.expected);
      return result.changes === 1 ? { status: 200, revision: next } : stale;
    },
  };
}

module.exports = { createGaragePrivateRecords };
