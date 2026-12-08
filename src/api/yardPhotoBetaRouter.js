const { timingSafeEqual } = require('node:crypto');
const { promisify } = require('node:util');
const { summarizeError } = require('../utils/errorSummary');

const PREFIX = '/api/private/yard-photo-beta';
const REQUESTS = `${PREFIX}/requests`;
const ACTION = /^\/([a-f0-9-]{36})(?:\/(photos|review)(?:\/([a-f0-9-]{36})(\/commit)?)?)?$/;
const TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const LIMIT = 5 * 1024 * 1024;

function send(response, status, body) {
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  response.end(JSON.stringify(body));
}

function error(response, status, message) {
  return send(response, status, { error: message });
}

function authorized(request, key) {
  const value = request.headers['x-yard-photo-beta-key'];
  return typeof value === 'string' && Buffer.byteLength(value) === key.length &&
    timingSafeEqual(Buffer.from(value), key);
}

async function readObject(request) {
  if (request.headers['content-type']?.split(';')[0].trim() !== 'application/json') return null;
  if (Number(request.headers['content-length']) > 2048) return null;
  const chunks = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > 2048) return null;
    chunks.push(chunk);
  }
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    return body && typeof body === 'object' && !Array.isArray(body) ? body : null;
  } catch {
    return null;
  }
}

function validIdentity({ vehicleId, yardId, firstSeen }) {
  return Number.isSafeInteger(vehicleId) && vehicleId > 0 &&
    Number.isSafeInteger(yardId) && yardId > 0 &&
    typeof firstSeen === 'string' && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(firstSeen);
}

function hasFields(body, fields) {
  return body && Object.keys(body).length === fields.length && fields.every((field) => Object.hasOwn(body, field));
}

function findListing(db, { vehicleId, yardId, firstSeen }) {
  return promisify(db.get).call(db, `SELECT id AS vehicleId, yard_id AS yardId,
    first_seen AS firstSeen, yard_name AS yardName, vehicle_year AS year,
    vehicle_make AS make, vehicle_model AS model, row_number AS rowNumber
    FROM vehicles WHERE id = ? AND yard_id = ? AND first_seen = ?
      AND vehicle_status IN ('NEW','ACTIVE')`, [vehicleId, yardId, firstSeen]);
}

async function create({ store, lookup, notify, request, response }) {
  const body = await readObject(request);
  if (!hasFields(body, ['vehicleId', 'yardId', 'firstSeen']) || !validIdentity(body)) {
    return error(response, 400, 'Invalid listing identity');
  }
  const listing = await lookup(body);
  if (!listing) return error(response, 409, 'This listing is no longer active');
  const result = store.create(listing);
  if (result.limited) return error(response, 429, 'Beta request limit reached');
  await notify(result.request.id, 'requested');
  return send(response, result.created ? 201 : 200, { request: result.request });
}

async function photoAction({ store, lookup, notify, current, photoId, request, response }) {
  const body = await readObject(request);
  if (!body) return error(response, 400, 'Invalid photo input');
  const { contentType, bytes } = body;
  if (photoId && (!hasFields(body, ['contentType', 'bytes']) || !TYPES.has(contentType) ||
    !Number.isSafeInteger(bytes) || bytes <= 0 || bytes > LIMIT)) {
    return error(response, 400, 'Invalid photo metadata');
  }
  if (!photoId && !hasFields(body, [])) return error(response, 400, 'Invalid photo input');
  if (!(await lookup(current.listing))) return error(response, 409, 'This listing is no longer active');

  if (!photoId) {
    const photo = store.allocate(current.id);
    return photo ? send(response, 201, { photo }) : error(response, 409, 'Request closed or photo limit reached');
  }
  const updated = store.commit(current.id, photoId, body);
  if (!updated) return error(response, 409, 'Photo reservation is unavailable');
  await notify(updated.id, 'submitted');
  return send(response, 200, { request: updated });
}

async function review({ store, current, request, response }) {
  const body = await readObject(request);
  if (!hasFields(body, ['decision']) || !['approve', 'reject'].includes(body.decision)) {
    return error(response, 400, 'Invalid review decision');
  }
  const updated = store.review(current.id, body.decision);
  return updated ? send(response, 200, { request: updated }) : error(response, 409, 'No submitted photo to review or request already reviewed');
}

async function route({ pathname, request, response, store, lookup, notify }) {
  if (pathname === REQUESTS) {
    if (request.method === 'GET') return send(response, 200, { requests: store.list() });
    if (request.method === 'POST') return create({ store, lookup, notify, request, response });
  }

  const match = pathname.startsWith(REQUESTS) && ACTION.exec(pathname.slice(REQUESTS.length));
  if (!match) return error(response, 404, 'Not found');
  const [, id, action, photoId, commit] = match;
  if (action === 'review' && photoId) return error(response, 404, 'Not found');
  const current = store.get(id);
  if (!current) return error(response, 404, 'Not found');
  if (request.method === 'GET' && !action) return send(response, 200, { request: current });
  if (action === 'photos') return dispatchPhotos({ store, lookup, notify, current, photoId, commit, request, response });
  if (request.method === 'POST' && action === 'review') {
    return review({ store, current, request, response });
  }
  return error(response, 405, 'Method not allowed');
}

function dispatchPhotos(context) {
  const { request, response, store, current, photoId, commit } = context;
  if (request.method === 'DELETE' && photoId && !commit) {
    return store.release(current.id, photoId) ?
      send(response, 200, { ok: true }) : error(response, 409, 'Reservation cannot be released');
  }
  if (request.method === 'POST' && (!photoId || commit)) return photoAction(context);
  return error(response, 405, 'Method not allowed');
}

function createYardPhotoBetaRouter({ key, store, inventoryDb, notify = async () => {} }) {
  const keyBytes = Buffer.from(key);
  const lookup = (listing) => findListing(inventoryDb, listing);
  return (request, response, pathname) => {
    if (!authorized(request, keyBytes)) return error(response, 404, 'Not found');
    return route({ pathname, request, response, store, lookup, notify }).catch((cause) => {
      console.error('[yard-photo-beta] request failed:', summarizeError(cause));
      return error(response, 500, 'Request failed');
    });
  };
}

function isYardPhotoBetaPath(pathname) {
  return pathname === PREFIX || pathname.startsWith(`${PREFIX}/`);
}

module.exports = { createYardPhotoBetaRouter, isYardPhotoBetaPath };
