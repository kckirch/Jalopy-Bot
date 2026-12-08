const crypto = require('node:crypto');
const fs = require('node:fs');
const { pipeline } = require('node:stream/promises');
const { summarizeError } = require('../utils/errorSummary');
const { createCompactInventoryFeed, MEDIA_TYPE } = require('./compactInventoryFeed');
const { buildVehicleQuery } = require('./inventoryApiQuery');
const { isYardPhotoBetaPath } = require('./yardPhotoBetaRouter');

function buildCorsHeaders(origin, allowedOrigins) {
  const headers = {
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers':
      'Content-Type, X-API-Key, If-None-Match, If-Modified-Since',
  };

  if (allowedOrigins.length === 0 || allowedOrigins.includes('*')) {
    headers['Access-Control-Allow-Origin'] = '*';
    return headers;
  }

  if (origin && allowedOrigins.includes(origin)) {
    headers['Access-Control-Allow-Origin'] = origin;
    headers.Vary = 'Origin';
  }
  return headers;
}

function writeJson(response, statusCode, payload, extraHeaders = {}) {
  response.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    ...extraHeaders,
  });
  response.end(JSON.stringify(payload));
}

function isAuthorized(request, apiKey) {
  const providedApiKey = request.headers['x-api-key'];
  if (
    typeof apiKey !== 'string' ||
    apiKey.length === 0 ||
    typeof providedApiKey !== 'string'
  ) {
    return false;
  }

  const expected = Buffer.from(apiKey);
  const provided = Buffer.from(providedApiKey);
  return expected.length === provided.length && crypto.timingSafeEqual(expected, provided);
}

function buildDbEtag(stat) {
  return `W/"${stat.size}-${Math.floor(stat.mtimeMs)}"`;
}

function isNotModified(request, etag, lastModifiedMillis) {
  const ifNoneMatch = String(request.headers['if-none-match'] || '').trim();
  if (ifNoneMatch) {
    const candidates = ifNoneMatch.split(',').map((item) => item.trim());
    return candidates.includes('*') || candidates.includes(etag);
  }

  const ifModifiedSince = request.headers['if-modified-since'];
  if (ifModifiedSince) {
    const sinceMillis = Date.parse(ifModifiedSince);
    if (
      !Number.isNaN(sinceMillis) &&
      sinceMillis >= Math.floor(lastModifiedMillis / 1000) * 1000
    ) {
      return true;
    }
  }
  return false;
}

function parseRequestUrl(requestUrl) {
  if (typeof requestUrl !== 'string') return null;

  try {
    return new URL(requestUrl, 'http://localhost');
  } catch {
    return null;
  }
}

async function sendVehicleDbFile(
  request,
  response,
  corsHeaders,
  dbCacheSeconds,
  snapshotProvider,
  dependencies = {}
) {
  const openFile = dependencies.openFile || fs.promises.open;
  const streamPipeline = dependencies.pipeline || pipeline;
  let fileHandle;

  try {
    const snapshot = await snapshotProvider.getSnapshot();
    fileHandle = await openFile(snapshot.path, 'r');
    const stat = await fileHandle.stat();
    const etag = buildDbEtag(stat);
    const lastModified = new Date(stat.mtimeMs).toUTCString();
    const sharedHeaders = {
      ...corsHeaders,
      ETag: etag,
      'Last-Modified': lastModified,
      'Cache-Control': `public, max-age=${dbCacheSeconds}, stale-while-revalidate=${dbCacheSeconds * 2}`,
    };

    if (isNotModified(request, etag, stat.mtimeMs)) {
      response.writeHead(304, sharedHeaders);
      response.end();
      return;
    }

    response.writeHead(200, {
      ...sharedHeaders,
      'Content-Type': 'application/vnd.sqlite3',
      'Content-Length': stat.size,
      'X-Inventory-Snapshot': 'public-vehicles-only',
    });

    if (request.method === 'HEAD') {
      response.end();
      return;
    }

    const stream = fileHandle.createReadStream({ autoClose: false });
    await streamPipeline(stream, response);
  } catch (error) {
    console.error(
      response.headersSent
        ? '[inventory-api] failed to stream public vehicle snapshot:'
        : '[inventory-api] failed to build public vehicle snapshot:',
      summarizeError(error)
    );
    if (!response.headersSent) {
      writeJson(
        response,
        500,
        { error: 'Database snapshot not available' },
        corsHeaders
      );
    } else {
      response.destroy(error);
    }
  } finally {
    if (fileHandle) {
      await fileHandle.close().catch((closeError) => {
        console.error(
          '[inventory-api] failed to close public snapshot file:',
          summarizeError(closeError)
        );
      });
    }
  }
}

async function sendCompactFeed(request, response, corsHeaders, getFeed) {
  const headers = { ...corsHeaders, 'Cache-Control': 'private, no-store' };
  try {
    const { bytes, etag } = await getFeed();
    const candidates = String(request.headers['if-none-match'] || '').split(',').map((item) => item.trim());
    if (candidates.includes('*') || candidates.includes(etag)) {
      response.writeHead(304, { ...headers, ETag: etag });
      response.end();
      return;
    }
    response.writeHead(200, {
      ...headers, ETag: etag, 'Content-Type': MEDIA_TYPE, 'Content-Length': bytes.length,
    });
    response.end(request.method === 'HEAD' ? undefined : bytes);
  } catch (error) {
    console.error('[inventory-api] compact inventory unavailable:', summarizeError(error));
    writeJson(response, 500, { error: 'Compact inventory unavailable' }, headers);
  }
}

function sendVehicleQuery(response, corsHeaders, db, searchParams) {
  const { sql, params, limit } = buildVehicleQuery(searchParams);
  db.all(sql, params, (error, rows) => {
    if (error) {
      console.error('[inventory-api] query failed:', summarizeError(error));
      writeJson(response, 500, { error: 'Query failed' }, corsHeaders);
      return;
    }

    writeJson(
      response,
      200,
      {
        count: rows.length,
        limit,
        rows,
        fetchedAt: new Date().toISOString(),
      },
      corsHeaders
    );
  });
}

function createInventoryApiRequestHandler({
  allowedOrigins,
  apiKey,
  db,
  dbCacheSeconds,
  snapshotProvider,
  yardPhotoBeta,
}) {
  let getCompactFeed;
  const serveSnapshot = (request, response, url, corsHeaders) => {
    if (url.searchParams.get('format') === 'rows-v1') {
      getCompactFeed ||= createCompactInventoryFeed(db);
      return sendCompactFeed(request, response, corsHeaders, getCompactFeed);
    }
    return sendVehicleDbFile(request, response, corsHeaders, dbCacheSeconds, snapshotProvider);
  };

  const handlePublic = (request, response, url) => {
    const origin = request.headers.origin || '';
    const corsHeaders = buildCorsHeaders(origin, allowedOrigins);

    if (request.method === 'OPTIONS') {
      response.writeHead(204, corsHeaders);
      response.end();
      return;
    }

    if (!url) {
      writeJson(response, 400, { error: 'Bad request' }, corsHeaders);
      return;
    }

    if (
      url.pathname === '/health' &&
      (request.method === 'GET' || request.method === 'HEAD')
    ) {
      writeJson(
        response,
        200,
        { ok: true, service: 'inventory-api', snapshotReady: true },
        corsHeaders
      );
      return;
    }

    if (
      url.pathname === '/api/vehicle-db' &&
      (request.method === 'GET' || request.method === 'HEAD')
    ) {
      if (!isAuthorized(request, apiKey)) {
        writeJson(response, 401, { error: 'Unauthorized' }, corsHeaders);
        return;
      }
      serveSnapshot(request, response, url, corsHeaders);
      return;
    }

    if (url.pathname === '/api/vehicles' && request.method === 'GET') {
      if (!isAuthorized(request, apiKey)) {
        writeJson(response, 401, { error: 'Unauthorized' }, corsHeaders);
        return;
      }
      sendVehicleQuery(response, corsHeaders, db, url.searchParams);
      return;
    }

    writeJson(response, 404, { error: 'Not found' }, corsHeaders);
  };

  return (request, response) => {
    const url = parseRequestUrl(request.url);
    if (url && isYardPhotoBetaPath(url.pathname)) {
      if (yardPhotoBeta) return yardPhotoBeta(request, response, url.pathname);
      return writeJson(response, 404, { error: 'Not found' }, { 'Cache-Control': 'private, no-store' });
    }
    return handlePublic(request, response, url);
  };
}

module.exports = {
  createInventoryApiRequestHandler,
  sendVehicleDbFile,
};
