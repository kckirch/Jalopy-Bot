const { randomUUID } = require('node:crypto');

const schema = `
  CREATE TABLE IF NOT EXISTS yard_photo_owner (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    discord_id TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS yard_photo_requests (
    id TEXT PRIMARY KEY,
    vehicle_id INTEGER NOT NULL,
    yard_id INTEGER NOT NULL,
    first_seen TEXT NOT NULL,
    listing TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'requested',
    created_at TEXT NOT NULL,
    UNIQUE(vehicle_id, yard_id, first_seen)
  );
  CREATE TABLE IF NOT EXISTS yard_photos (
    id TEXT PRIMARY KEY,
    request_id TEXT NOT NULL REFERENCES yard_photo_requests(id),
    content_type TEXT,
    bytes INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_yard_photos_request ON yard_photos(request_id);
  CREATE TABLE IF NOT EXISTS yard_photo_notifications (
    request_id TEXT NOT NULL REFERENCES yard_photo_requests(id),
    event TEXT NOT NULL CHECK (event IN ('requested','submitted')),
    outcome TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY(request_id, event)
  );
  CREATE TRIGGER IF NOT EXISTS yard_photo_notify_requested
  AFTER INSERT ON yard_photo_requests
  BEGIN
    INSERT INTO yard_photo_notifications(request_id, event, outcome) VALUES (NEW.id, 'requested', 'pending');
  END;
  CREATE TRIGGER IF NOT EXISTS yard_photo_notify_submitted
  AFTER UPDATE OF status ON yard_photo_requests
  WHEN OLD.status = 'requested' AND NEW.status = 'submitted'
  BEGIN
    INSERT INTO yard_photo_notifications(request_id, event, outcome) VALUES (NEW.id, 'submitted', 'pending');
  END;
`;

function createYardPhotoBetaStore(db, owner) {
  db.exec(schema);
  db.prepare('INSERT OR IGNORE INTO yard_photo_owner VALUES (1, ?)').run(owner);
  if (db.prepare('SELECT discord_id FROM yard_photo_owner WHERE singleton = 1').get().discord_id !== owner) {
    throw new Error('Yard photo beta database belongs to a different owner');
  }
  const lookup = db.prepare('SELECT * FROM yard_photo_requests WHERE id = ?');
  const photos = db.prepare(`SELECT id, content_type AS contentType, bytes FROM yard_photos
    WHERE request_id = ? AND content_type IS NOT NULL ORDER BY rowid`);
  const decorate = (row) => row && ({
    id: row.id,
    listing: JSON.parse(row.listing),
    status: row.status,
    createdAt: row.created_at,
    photos: photos.all(row.id).map((photo) => ({
      ...photo,
      key: objectKey(row.id, photo.id),
    })),
  });
  const get = (id) => decorate(lookup.get(id));

  return {
    get,
    list: () => db.prepare('SELECT * FROM yard_photo_requests ORDER BY rowid DESC LIMIT 100').all().map(decorate),
    create: (listing) => createRequest(db, listing, get),
    allocate: (id) => allocatePhoto(db, id),
    release: (requestId, id) => db.prepare(`DELETE FROM yard_photos
      WHERE request_id = ? AND id = ? AND content_type IS NULL`).run(requestId, id).changes !== 0,
    commit: (id, photoId, upload) => commitPhoto(db, id, photoId, upload, get),
    claimNotification: (id, event) => db.prepare(`UPDATE yard_photo_notifications SET outcome = 'sending',
      updated_at = CURRENT_TIMESTAMP WHERE request_id = ? AND event = ? AND outcome = 'pending'`).run(id, event).changes !== 0,
    finishNotification: (id, event, outcome) => db.prepare(`UPDATE yard_photo_notifications SET outcome = ?,
      updated_at = CURRENT_TIMESTAMP WHERE request_id = ? AND event = ? AND outcome = 'sending'`).run(outcome, id, event),
    review: (id, decision) => reviewRequest(db, id, decision, get),
  };
}

function objectKey(requestId, photoId) {
  return `yard-photo-beta/${requestId}/${photoId}`;
}

function createRequest(db, listing, get) {
  const { vehicleId, yardId, firstSeen } = listing;
  const existing = db.prepare(`SELECT id FROM yard_photo_requests
    WHERE vehicle_id = ? AND yard_id = ? AND first_seen = ?`).get(vehicleId, yardId, firstSeen);
  if (existing) return { created: false, request: get(existing.id) };

  const now = new Date();
  const oneDayAgo = new Date(now.getTime() - 86_400_000).toISOString();
  if (db.prepare('SELECT COUNT(*) AS n FROM yard_photo_requests WHERE created_at > ?').get(oneDayAgo).n >= 20) {
    return { limited: true };
  }
  const id = randomUUID();
  db.prepare(`INSERT INTO yard_photo_requests
    (id, vehicle_id, yard_id, first_seen, listing, created_at) VALUES (?, ?, ?, ?, ?, ?)`)
    .run(id, vehicleId, yardId, firstSeen, JSON.stringify(listing), now.toISOString());
  return { created: true, request: get(id) };
}

function allocatePhoto(db, requestId) {
  const id = randomUUID();
  const result = db.prepare(`INSERT INTO yard_photos (id, request_id)
    SELECT ?, id FROM yard_photo_requests
    WHERE id = ? AND status IN ('requested','submitted')
      AND (SELECT COUNT(*) FROM yard_photos WHERE request_id = ?) < 3`).run(id, requestId, requestId);
  return result.changes ? { id, key: objectKey(requestId, id) } : null;
}

function commitPhoto(db, requestId, photoId, { contentType, bytes }, get) {
  const previous = db.prepare(`SELECT content_type, bytes FROM yard_photos
    WHERE id = ? AND request_id = ?`).get(photoId, requestId);
  if (!previous) return null;
  if (previous.content_type !== null) {
    return previous.content_type === contentType && previous.bytes === bytes ? get(requestId) : null;
  }

  db.exec('BEGIN IMMEDIATE');
  try {
    const result = db.prepare(`UPDATE yard_photo_requests SET status = 'submitted'
      WHERE id = ? AND status IN ('requested','submitted')`).run(requestId);
    if (result.changes) {
      db.prepare('UPDATE yard_photos SET content_type = ?, bytes = ? WHERE id = ?')
        .run(contentType, bytes, photoId);
    }
    db.exec('COMMIT');
    return result.changes ? get(requestId) : null;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function reviewRequest(db, id, decision, get) {
  const status = decision === 'approve' ? 'approved' : 'rejected';
  const result = db.prepare(`UPDATE yard_photo_requests SET status = ?
    WHERE id = ? AND status = 'submitted'`).run(status, id);
  const request = get(id);
  return result.changes || request?.status === status ? request : null;
}

module.exports = { createYardPhotoBetaStore };
