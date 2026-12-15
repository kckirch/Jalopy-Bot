const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { promisify } = require('node:util');
const { createRouteFetch, inventoryPage, ok } = require('./httpInventoryScrapeHarness');

function fixtureFetch(options, fixture) {
  const yardOptions = options.hasMultipleLocations
    ? Object.keys(options.locationMapping).filter((id) => id !== fixture.missingYard)
    : [options.yardId];
  const page = { yardOptions, makeOptions: ['HONDA'] };
  return createRouteFetch({
    'GET /': inventoryPage(page),
    'POST /Home/GetMakes': ok([{ makeName: 'HONDA' }]),
    'POST /Home/GetModels': ok([{ model: 'CIVIC' }]),
    'POST /': () => inventoryPage({
      ...page,
      rows: fixture.rows.map((rowNumber) => ({
        year: 2005, make: 'HONDA', model: 'CIVIC', rowNumber,
      })),
    }),
  });
}

async function createScheduledFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scheduled-test-'));
  const previous = {
    VEHICLE_DB_PATH: process.env.VEHICLE_DB_PATH,
    NEW_VEHICLES_CHANNEL_ID: process.env.NEW_VEHICLES_CHANNEL_ID,
  };
  process.env.VEHICLE_DB_PATH = path.join(dir, 'inventory.db');
  process.env.NEW_VEHICLES_CHANNEL_ID = '1'.repeat(17);
  const channel = {
    messages: { fetch: async () => fixture.history ?? fixture.posts },
    send: async (payload) => fixture.posts.push(payload),
  };
  const client = {
    isReady: () => true,
    channels: { fetch: async () => channel },
    users: {
      async fetch(user) {
        await fixture.lookup?.(user);
        return { send: (payload) => fixture.send(user, payload) };
      },
    },
  };
  const fixture = {
    posts: [], dms: [], rows: [1, 2, 3], calls: [],
    send: async (user, payload) => fixture.dms.push({ user, payload }),
  };
  const src = path.resolve(__dirname, '../src') + path.sep;
  const unload = async () => {
    if (fixture.db) await promisify(fixture.db.close).call(fixture.db);
    for (const file of Object.keys(require.cache)) {
      if (file.startsWith(src)) delete require.cache[file];
    }
  };
  t.after(async () => {
    await unload();
    for (const name of ['VEHICLE_DB_PATH', 'NEW_VEHICLES_CHANNEL_ID']) {
      if (previous[name] === undefined) delete process.env[name];
      else process.env[name] = previous[name];
    }
    fs.rmSync(dir, { recursive: true });
  });
  fixture.restart = async () => {
    await unload();
    const { db, setupDatabase } = require('../src/database/database');
    fixture.db = db;
    await setupDatabase();
    fixture.run = promisify(db.run).bind(db);
    fixture.all = promisify(db.all).bind(db);
    fixture.inventory = require('../src/database/vehicleDbInventoryManager');
    fixture.ready = require('../src/notifications/sessionCheck').checkSessionUpdates;
    fixture.query = require('../src/database/vehicleQueryManager').queryVehicles;
    const http = require('../src/scraping/httpInventoryScrape');
    const scrape = http.scrapeWithHttp;
    http.scrapeWithHttp = async (options) => {
      fixture.calls.push(options);
      await scrape(options, { fetch: fixtureFetch(options, fixture) });
      await fixture.onReconciled?.(options);
    };
    require('../src/bot/utils/client').client = client;
    fixture.scheduler = require('../src/notifications/scheduler');
  };
  await fixture.restart();
  return fixture;
}

module.exports = { createScheduledFixture };
