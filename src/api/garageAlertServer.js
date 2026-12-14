const { createServer } = require('node:http');
const { timingSafeEqual } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { existsSync } = require('node:fs');
const { isAbsolute } = require('node:path');
const { createGarageAlertStore, yards } = require('./garageAlertStore');

const idPattern = /^[1-9]\d{16,19}$/;
const tokenPattern = /^[A-Za-z0-9_-]{43}$/;
const route = '/api/private/garage-alerts';
const maxBody = 8192;

function equal(a, b) {
  return a.length === b.length && timingSafeEqual(a, b);
}

async function readJson(req) {
  if (req.headers['content-type']?.split(';')[0] !== 'application/json') return null;
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBody) return null;
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    return null;
  }
}

function createGarageAlertServer({ store, token, allowedIds, canWrite = false }) {
  if (!tokenPattern.test(token || '') || !allowedIds?.size || ![...allowedIds].every((id) => idPattern.test(id))) {
    throw Error('Invalid Garage alert service configuration.');
  }
  if (store.pilotOnly && allowedIds.size !== 1) throw Error('The Garage alert pilot requires one owner.');
  const authorization = Buffer.from('Bearer ' + token);
  function reply(res, status, payload) {
    res.writeHead(status, { 'Cache-Control': 'private, no-store', 'Content-Type': 'application/json' });
    res.end(JSON.stringify(payload));
  }
  return createServer({ requestTimeout: 5000 }, async (req, res) => {
    const userId = req.headers['x-garage-discord-id'];
    if (req.url !== route || typeof userId !== 'string' || !allowedIds.has(userId) ||
        !equal(authorization, Buffer.from(req.headers.authorization || ''))) {
      reply(res, 404, { error: 'not-found' });
      return;
    }
    try {
      if (req.method === 'GET') {
        reply(res, 200, { alerts: store.list(userId), yards, canManage: canWrite, pilotOnly: canWrite && store.pilotOnly });
      } else if (req.method === 'POST' && canWrite) {
        const { status, ...result } = store.mutate(userId, await readJson(req));
        reply(res, status, result);
      } else {
        reply(res, 405, { error: 'method' });
      }
    } catch {
      reply(res, 503, { error: 'unavailable' });
    }
  });
}

if (require.main === module) {
  const { VEHICLE_DB_PATH: path, GARAGE_ALERTS_KEY, GARAGE_ADMIN_DISCORD_ID,
    GARAGE_ALERTS_PORT = '8791', GARAGE_ALERTS_WRITE_ENABLED, GARAGE_ALERTS_WRITE_MODE } = process.env;
  if (!path || !isAbsolute(path) || !existsSync(path)) throw Error('An existing absolute VEHICLE_DB_PATH is required.');
  const port = Number(GARAGE_ALERTS_PORT);
  if (!Number.isSafeInteger(port) || port < 1024 || port > 65535) throw Error('Invalid Garage alert port.');
  const canWrite = GARAGE_ALERTS_WRITE_ENABLED === 'true' && GARAGE_ALERTS_WRITE_MODE === 'pilot';
  const db = new DatabaseSync(path, { readOnly: !canWrite });
  db.exec('PRAGMA busy_timeout = 1000');
  createGarageAlertServer({
    store: createGarageAlertStore(db, { pilotOnly: canWrite }), token: GARAGE_ALERTS_KEY,
    allowedIds: new Set([GARAGE_ADMIN_DISCORD_ID]), canWrite,
  }).listen(port, '127.0.0.1', () => console.log('Garage alerts ready on loopback.'));
}

module.exports = { createGarageAlertServer };
