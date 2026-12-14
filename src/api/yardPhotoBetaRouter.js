const { timingSafeEqual } = require('node:crypto');
const { promisify } = require('node:util');
const { summarizeError } = require('../utils/errorSummary');

const { IDS, UUID, decisions, finalStatuses } = require('./yardPhotoDiscordReviewPolicy');

const PREFIX = '/api/private/yard-photo-beta';
const REQUESTS = `${PREFIX}/requests`;
const ACTION = /^\/([a-f0-9-]{36})(?:\/(photos)(?:\/([a-f0-9-]{36})(\/commit)?)?)?$/;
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
  return Boolean(key) && typeof value === 'string' && Buffer.byteLength(value) === key.length &&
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

function sendRequest(response, code, request, client) {
  return send(response, code, { request: client ? { id: request.id } : request });
}

async function create({ store, lookup, notify, request, response, client }, contribution = false) {
  const body = await readObject(request);
  if (!hasFields(body, ['vehicleId', 'yardId', 'firstSeen']) || !validIdentity(body)) {
    return error(response, 400, 'Invalid listing identity');
  }
  const listing = await lookup(body);
  if (!listing) return error(response, 409, 'This listing is no longer active');
  const result = store.create(listing, client, { contribution });
  if (result.limited) return error(response, 429, 'Beta request limit reached');
  if (contribution && !['requested', 'submitted'].includes(result.request.status)) {
    return error(response, 409, 'The listing’s photo review is closed');
  }
  if (contribution) return send(response, result.created ? 201 : 200, { mode: 'upload-only-v1', request: { id: result.request.id } });
  await notify(result.request.id, 'requested');
  return sendRequest(response, result.created ? 201 : 200, result.request, client);
}

async function photoAction({ store, lookup, notify, current, photoId, request, response, client }) {
  const body = await readObject(request);
  if (!body) return error(response, 400, 'Invalid photo input');
  const { contentType, bytes } = body;
  if (photoId && (!hasFields(body, ['contentType', 'bytes']) || !TYPES.has(contentType) ||
    !Number.isSafeInteger(bytes) || bytes <= 0 || bytes > LIMIT)) {
    return error(response, 400, 'Invalid photo metadata');
  }
  if (!photoId && !hasFields(body, [])) return error(response, 400, 'Invalid photo input');
  if (!(await lookup(current.listing))) return error(response, 409, 'This listing is no longer active');

  if (!photoId) return reservePhoto(store, response, current.id, client);
  const updated = store.commit(current.id, photoId, body, client);
  if (!updated) return error(response, 409, 'Photo reservation is unavailable');
  await notify(updated.id, 'submitted');
  return sendRequest(response, 200, updated, client);
}

function reservePhoto(store, response, id, client) {
  const photo = store.allocate(id, client);
  if (photo?.limited) return error(response, 429, 'Beta upload limit reached');
  return photo ? send(response, 201, { photo }) : error(response, 409, 'Request closed or photo limit reached');
}

async function route(context) {
  const { pathname, request, response, store, client } = context;
  if (client && !submissionRoute(pathname, request.method)) return error(response, 404, 'Not found');
  if (pathname === REQUESTS) {
    if (request.method === 'GET') return send(response, 200, { requests: store.list() });
    if (request.method === 'POST') return create(context);
  }

  if (pathname === REQUESTS + '/contribution' && request.method === 'POST') {
    // This is not a public-submission-key action; only the server can start
    // an upload-only contribution after checking its signed-in session.
    const scopedClient = request.headers['x-yard-photo-beta-client'];
    if (client || typeof scopedClient !== 'string' || !/^[a-f0-9]{64}$/.test(scopedClient))
      return error(response, 404, 'Not found');
    return create({ ...context, client: scopedClient }, true);
  }
  const match = pathname.startsWith(REQUESTS) && ACTION.exec(pathname.slice(REQUESTS.length));
  if (!match) return error(response, 404, 'Not found');
  const [, id, action, photoId, commit] = match;
  return routeRecord(context, { id, action, photoId, commit });
}

function routeRecord(context, { id, action, photoId, commit }) {
  const { request, response, store } = context;
  const current = store.get(id);
  if (!current) return error(response, 404, 'Not found');
  if (request.method === 'GET' && !action) return send(response, 200, { request: current });
  if (action === 'photos') return dispatchPhotos({ ...context, current, photoId, commit });
  return error(response, 405, 'Method not allowed');
}

function dispatchPhotos(context) {
  const { request, response, store, current, photoId, commit, client } = context;
  if (request.method === 'DELETE' && photoId && !commit) {
    return store.release(current.id, photoId, client) ?
      send(response, 200, { ok: true }) : error(response, 409, 'Reservation cannot be released');
  }
  if (request.method === 'POST' && (!photoId || commit)) return photoAction(context);
  return error(response, 405, 'Method not allowed');
}

function submissionRoute(pathname, method) {
  if (pathname === REQUESTS) return method === 'POST';
  if (!pathname.startsWith(REQUESTS)) return false;
  const match = ACTION.exec(pathname.slice(REQUESTS.length));
  return match?.[2] === 'photos' && (method === 'POST' || method === 'DELETE');
}

function authenticate(request, ownerKey, submissionKey) {
  if (authorized(request, ownerKey)) return {};
  if (!authorized(request, submissionKey)) return null;
  const client = request.headers['x-yard-photo-beta-client'];
  return typeof client === 'string' && /^[a-f0-9]{64}$/.test(client) ? { client } : null;
}

function validateDiscordReview(body) {
  const inspect = body?.decision === 'inspect';
  const fields = inspect ? ['decision', 'messageId'] : ['decision', 'messageId', 'photoCount'];
  if (!hasFields(body, fields) || typeof body.messageId !== 'string' || !IDS.test(body.messageId)) return false;
  return inspect || (decisions.includes(body.decision) && Number.isInteger(body.photoCount) &&
    body.photoCount >= 1 && body.photoCount <= 3);
}

async function discordReview({ request, response, id, store }) {
  const body = await readObject(request);
  if (!UUID.test(id) || !validateDiscordReview(body)) return error(response, 400, 'Invalid Discord review');
  const result = store.reviewDiscord(id, body.messageId, body.decision, body.photoCount);
  if (finalStatuses.has(result?.status)) {
    return send(response, 200, { status: result.status, photoCount: result.photos.length });
  }
  if (body.decision === 'inspect' && result?.status === 'submitted') {
    return send(response, 200, { status: result.status, photos: result.photos.map(({ id, bytes }) => ({ id, bytes })) });
  }
  return error(response, 409, 'This review message is no longer current');
}

function createYardPhotoBetaRouter({ key, submissionKey, discordReviewKey, store, inventoryDb, notify = async () => {} }) {
  const keyBytes = Buffer.from(key);
  const submissionBytes = submissionKey ? Buffer.from(submissionKey) : null;
  const discordBytes = discordReviewKey ? Buffer.from(discordReviewKey) : null;
  const lookup = (listing) => findListing(inventoryDb, listing);
  return (request, response, pathname) => {
    const discordPath = /^\/api\/private\/yard-photo-beta\/requests\/([^/]+)\/discord-review$/.exec(pathname);
    if (discordPath) {
      if (request.method !== 'POST' || !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(request.socket.remoteAddress) ||
        !authorized(request, discordBytes)) return error(response, 404, 'Not found');
      return discordReview({ request, response, id: discordPath[1], store }).catch(() =>
        error(response, 500, 'Review failed'));
    }
    const auth = authenticate(request, keyBytes, submissionBytes);
    if (!auth) return error(response, 404, 'Not found');
    return route({ pathname, request, response, store, lookup, notify, ...auth }).catch((cause) => {
      console.error('[yard-photo-beta] request failed:', summarizeError(cause));
      return error(response, 500, 'Request failed');
    });
  };
}

function isYardPhotoBetaPath(pathname) {
  return pathname === PREFIX || pathname.startsWith(`${PREFIX}/`);
}

module.exports = { createYardPhotoBetaRouter, isYardPhotoBetaPath };
