// A common ordered allowlist for the public rows-v1 and legacy SQLite formats.
const PUBLIC_VEHICLE_COLUMNS = Object.freeze({
  id: 'INTEGER PRIMARY KEY',
  yard_id: 'INTEGER',
  yard_name: 'TEXT',
  vehicle_make: 'TEXT',
  vehicle_model: 'TEXT',
  vehicle_year: 'INTEGER',
  row_number: 'INTEGER',
  first_seen: 'TEXT',
  last_seen: 'TEXT',
  vehicle_status: 'TEXT',
  date_added: 'TEXT',
  last_updated: 'TEXT',
});
const PUBLIC_VEHICLE_FIELDS = Object.freeze(Object.keys(PUBLIC_VEHICLE_COLUMNS));

module.exports = { PUBLIC_VEHICLE_COLUMNS, PUBLIC_VEHICLE_FIELDS };
