const { createHash } = require('node:crypto');
const { promisify } = require('node:util');
const { gzip } = require('node:zlib');

// Keep the projection equivalent to the fields the existing public website reads.
const FIELDS = [
  'id', 'yard_id', 'yard_name', 'vehicle_make', 'vehicle_model', 'vehicle_year',
  'row_number', 'first_seen', 'last_seen', 'vehicle_status', 'date_added', 'last_updated',
];
const MEDIA_TYPE = 'application/vnd.jalopy.inventory+gzip';

function createCompactInventoryFeed(db) {
  const get = promisify(db.get).bind(db);
  const all = promisify(db.all).bind(db);
  const compress = promisify(gzip);
  let cached = null;
  let pending = null;

  return async function getFeed() {
    const { data_version: version } = await get('PRAGMA data_version;');
    if (cached?.version === version) return cached;
    if (pending?.version === version) return pending.promise;

    const promise = (async () => {
      const rows = await all(`SELECT ${FIELDS.join(', ')} FROM vehicles ORDER BY id;`);
      const bytes = await compress(JSON.stringify({
        version: 1,
        rows: rows.map((row) => FIELDS.map((field) => row[field])),
      }));
      const etag = `W/"${createHash('sha256').update(bytes).digest('hex')}"`;
      return { version, bytes, etag };
    })();
    pending = { version, promise };
    try {
      const result = await promise;
      if (pending?.promise === promise) cached = result;
      return result;
    } finally {
      if (pending?.promise === promise) pending = null;
    }
  };
}

module.exports = { createCompactInventoryFeed, MEDIA_TYPE };
