const { promisify } = require('node:util');
const sqlite3 = require('sqlite3');
const { VEHICLE_DB_PATH } = require('../database/dbPath');

let activeScrapePromise = null;
let activeScrapeLabel = null;

function createScrapeInProgressError(label) {
  const suffix = label ? ` (${label})` : '';
  const error = new Error(`A scrape is already in progress${suffix}.`);
  error.code = 'SCRAPE_IN_PROGRESS';
  error.activeScrapeLabel = label || null;
  return error;
}

// Hold a SQLite write reservation on a separate file so normal inventory reads
// and writes can continue. Closing the connection or exiting releases the lock.
async function runWithSharedLock(operation) {
  const lock = await new Promise((resolve, reject) => {
    const connection = new sqlite3.Database(`${VEHICLE_DB_PATH}.scrape.sqlite`, (error) => {
      if (error) reject(error);
      else resolve(connection);
    });
  });
  try {
    lock.configure('busyTimeout', 0);
    try {
      await promisify(lock.run).call(lock, 'BEGIN IMMEDIATE');
    } catch (error) {
      if (error.code === 'SQLITE_BUSY') throw createScrapeInProgressError();
      throw error;
    }
    return await operation();
  } finally {
    await promisify(lock.close).call(lock);
  }
}

async function withScrapeLock(label, operation) {
  if (typeof operation !== 'function') {
    throw new TypeError('withScrapeLock requires an async operation function.');
  }

  if (activeScrapePromise) {
    throw createScrapeInProgressError(activeScrapeLabel);
  }

  activeScrapeLabel = String(label || 'unknown');
  const lockedPromise = runWithSharedLock(operation);
  activeScrapePromise = lockedPromise;

  try {
    return await lockedPromise;
  } finally {
    if (activeScrapePromise === lockedPromise) {
      activeScrapePromise = null;
      activeScrapeLabel = null;
    }
  }
}

function isScrapeRunning() {
  return activeScrapePromise !== null;
}

function getActiveScrapeLabel() {
  return activeScrapeLabel;
}

function resetScrapeLockForTests() {
  activeScrapePromise = null;
  activeScrapeLabel = null;
}

module.exports = {
  withScrapeLock,
  isScrapeRunning,
  getActiveScrapeLabel,
  __testables: {
    resetScrapeLockForTests,
  },
};

