const fs = require('node:fs');
const path = require('node:path');
const { createYardPhotoBetaRouter } = require('./yardPhotoBetaRouter');
const { createYardPhotoBetaStore } = require('./yardPhotoBetaStore');
const { reviewKey } = require('./yardPhotoDiscordReviewPolicy');
const { createYardPhotoDiscordNotifier } = require('./yardPhotoDiscord');

function openPrivateFile(dbPath, vehicleDbPath) {
  const inventory = fs.statSync(vehicleDbPath);
  const fd = fs.openSync(dbPath, fs.constants.O_CREAT | fs.constants.O_RDWR | fs.constants.O_NOFOLLOW, 0o600);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || (stat.mode & 0o077) !== 0 ||
      (stat.ino === inventory.ino && stat.dev === inventory.dev)) {
      throw new Error('Yard photo beta requires a separate private database file');
    }
  } finally {
    fs.closeSync(fd);
  }
}

function anonymousKey(env, key, apiKey) {
  const value = env.YARD_PHOTO_BETA_SUBMISSION_KEY;
  if (typeof value !== 'string' || value.length < 32 || value === key || value === apiKey) return undefined;
  return value;
}

function openYardPhotoBeta({ inventoryDb, vehicleDbPath, apiKey, env = process.env }) {
  if (env.YARD_PHOTO_BETA_ENABLED !== 'true') return null;
  const key = env.YARD_PHOTO_BETA_KEY;
  const owner = env.YARD_PHOTO_BETA_OWNER_DISCORD_ID;
  const dbPath = env.YARD_PHOTO_BETA_DB_PATH;
  if (typeof key !== 'string' || key.length < 32 || key === apiKey ||
    !/^\d{17,20}$/.test(owner || '') || !path.isAbsolute(dbPath || '')) {
    throw new Error('Yard photo beta requires a distinct key, owner ID, and absolute DB path');
  }
  openPrivateFile(dbPath, vehicleDbPath);
  const { DatabaseSync } = require('node:sqlite');
  const database = new DatabaseSync(dbPath);
  try {
    const store = createYardPhotoBetaStore(database, owner);
    return {
      router: createYardPhotoBetaRouter({
        key, store, inventoryDb, submissionKey: anonymousKey(env, key, apiKey),
        discordReviewKey: reviewKey(env, apiKey),
        notify: createYardPhotoDiscordNotifier({ env, owner, apiKey, store }),
      }),
      close: () => database.close(),
    };
  } catch (error) {
    database.close();
    throw error;
  }
}

module.exports = { openYardPhotoBeta };
