const { createHash } = require('node:crypto');

// Both clients must compare the same fields. Timestamps alone have second precision.
const fields = ['id', 'yard_id', 'make', 'model', 'year_range', 'status', 'frequency', 'update_date'];

function revisionValues(row) {
  return fields.map(field => row[field]);
}

function revision(row) {
  return createHash('sha256').update(JSON.stringify(revisionValues(row))).digest('base64url');
}

// IS also compares nullable legacy filters. Only fixed column names enter the SQL.
const revisionCondition = fields.map(field => `${field} IS ?`).join(' AND ');

module.exports = { revision, revisionValues, revisionCondition };
