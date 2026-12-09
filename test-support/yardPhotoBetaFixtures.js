const assert = require('node:assert/strict');
const http = require('node:http');
const { DatabaseSync } = require('node:sqlite');
const { createInventoryApiRequestHandler } = require('../src/api/inventoryApiRouter');
const { createYardPhotoBetaRouter } = require('../src/api/yardPhotoBetaRouter');
const { createYardPhotoBetaStore } = require('../src/api/yardPhotoBetaStore');
const { createYardPhotoDiscordNotifier } = require('../src/api/yardPhotoDiscord');
const { MessagePayload, MessageFlags } = require('discord.js');

const previewKey = 'a'.repeat(64);
const discordReviewKey = 'unique-fixture-discord-private-review-only-key';
const discordMessageId = '9'.repeat(18);
const owner = '1'.repeat(18);
const apiKey = 'public-inventory-key';
const key = 'only-available-to-the-authenticated-site-server';
const submissionKey = 'different-fixture-submission-header-value';
const base = '/api/private/yard-photo-beta/requests';
const identity = { vehicleId: 2, yardId: 4, firstSeen: '2026-12-08 04:03:02' };

function createInventoryDb() {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE vehicles (id INTEGER PRIMARY KEY, yard_id INTEGER, first_seen TEXT,
    yard_name TEXT, vehicle_year INTEGER, vehicle_make TEXT, vehicle_model TEXT,
    row_number INTEGER, vehicle_status TEXT);
    INSERT INTO vehicles VALUES (2,4,'2026-12-08 04:03:02','Nampa',2003,'VW','GOLF',35,'NEW'),
      (3,4,'2026-12-08 04:03:02','Nampa',2003,'VW','GOLF',35,'INACTIVE');`);
  return db;
}

async function fixture(t, enabled = true, discord) {
  const db = createInventoryDb();
  const photoDb = new DatabaseSync(':memory:');
  const inventoryDb = {
    get(sql, args, callback) {
      try {
        callback(null, db.prepare(sql).get(...args));
      } catch (error) {
        callback(error);
      }
    },
  };
  const store = createYardPhotoBetaStore(photoDb, owner);
  const notify = discord && createYardPhotoDiscordNotifier({ store, owner, ...discord });
  const yardPhotoBeta = enabled && createYardPhotoBetaRouter({ key, submissionKey, discordReviewKey: discord?.env.YARD_PHOTO_BETA_DISCORD_REVIEW_KEY, store, inventoryDb, notify });
  const server = http.createServer(createInventoryApiRequestHandler({
    db: inventoryDb, allowedOrigins: ['*'], apiKey, yardPhotoBeta,
  }));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.close();
    db.close();
    photoDb.close();
  });
  const call = (suffix = '', body, options = {}) => fetch(
    `http://127.0.0.1:${server.address().port}${base}${suffix}`,
    {
      method: body === undefined ? 'GET' : 'POST',
      body: body === undefined ? undefined : JSON.stringify(body),
      headers: { 'Content-Type': 'application/json', 'X-Yard-Photo-Beta-Key': key },
      ...options,
    }
  );
  return { db, photoDb, call, port: server.address().port };
}

function discordFixture({ drift, postResult, configuration, inlineMedia, roles, members, dropInline } = {}) {
  const guild = '3'.repeat(18);
  const category = '4'.repeat(18);
  const requested = '5'.repeat(18);
  const submitted = '6'.repeat(18);
  const bot = '7'.repeat(18);
  const env = {
    YARD_PHOTO_BETA_DISCORD_ENABLED: 'true',
    YARD_PHOTO_BETA_DISCORD_GUILD_ID: guild,
    YARD_PHOTO_BETA_DISCORD_CATEGORY_ID: category,
    YARD_PHOTO_BETA_DISCORD_REQUEST_CHANNEL_ID: requested,
    YARD_PHOTO_BETA_DISCORD_FULFILLMENT_CHANNEL_ID: submitted,
    YARD_PHOTO_BETA_DISCORD_BOT_USER_ID: bot,
    TOKEN: 'fixture-only',
    ...configuration,
  };
  const permission_overwrites = [
    { id: guild, type: 0, allow: '0', deny: '1049600' },
    { id: bot, type: 1, allow: '1133584', deny: '0' },
  ];
  const channel = (id, type, parent_id = null) => ({ id, guild_id: guild, type, parent_id, permission_overwrites });
  const routes = {
    '/users/@me': { id: bot, bot: true },
    [`/guilds/${guild}`]: { id: guild, owner_id: owner, roles },
    [`/channels/${category}`]: channel(category, 4),
    [`/channels/${requested}`]: channel(requested, 0, category),
    [`/channels/${submitted}`]: channel(submitted, 0, category),
  };
  const posts = [];
  const edits = [];
  const messages = new Map();
  const calls = [];
  const fetcher = async (url, options) => {
    const parsed = new URL(url);
    if (parsed.origin === 'https://www.jalopybot.com' && inlineMedia) return inlineMedia(parsed, options);
    assert.equal(parsed.origin, 'https://discord.com');
    assert.equal(options.headers.Authorization, 'Bot fixture-only');
    assert.equal(options.redirect, 'error');
    const route = parsed.pathname.replace(/^\/api\/v10/, '');
    calls.push(route);
    if (['POST', 'PATCH'].includes(options.method)) {
      const multipart = options.body instanceof FormData;
      const payload = JSON.parse(multipart ? options.body.get('payload_json') : options.body);
      const files = await Promise.all((multipart ? payload.attachments : []).map(async ({ id, filename }) => {
        const file = options.body.get(`files[${id}]`);
        assert.equal(file.name, filename);
        assert.equal(file.type, 'image/webp');
        return Buffer.from(await file.arrayBuffer());
      }));
      const details = { route, payload, ...(multipart ? { files } : {}) };
      (options.method === 'POST' ? posts : edits).push(details);
      if (postResult && options.method === 'POST') return postResult();
      const post = { ...(messages.get(route) ?? {}), ...payload, id: discordMessageId, channel_id: route.split('/')[2], author: { id: bot } };
      // Discord resolves inline attachment URLs into embed images and omits consumed files from attachments.
      if (multipart) resolveInlineEmbeds(post, payload, dropInline);
      messages.set(`/channels/${post.channel_id}/messages/${post.id}`, post);
      return Response.json(post, { status: options.method === 'POST' ? 201 : 200 });
    }
    if (messages.has(route)) return Response.json(messages.get(route));
    if (route === `/guilds/${guild}/members`) return Response.json(members(parsed.searchParams));
    const result = routes[route];
    return Response.json(drift ? drift(route, result) : result);
  };
  return { env, fetcher, calls, posts, edits, requested, submitted, guild, bot };
}

function resolveInlineEmbeds(post, payload, dropInline) {
  post.attachments = [];
  post.embeds = payload.embeds.map((embed) => embed.image && !dropInline ? {
    ...embed, image: { url: `https://cdn.discordapp.com/attachments/1/2/${embed.image.url.split('://')[1]}?synthetic=1` },
  } : { ...embed, image: undefined });
}

async function runDiscordInteraction(context, action, { user = owner, messageId = discordMessageId, channelId = context.discord.submitted, author = context.discord.bot, canAttach = true, stale = context.payload } = {}) {
  const { discord, handler, bytes } = context;
  const replies = [];
  await handler({
    isButton: () => true, guildId: discord.guild, channelId, user: { id: user },
    appPermissions: { has: () => canAttach },
    customId: `yard-photo-review:${action}`,
    reply: async ({ content, flags }) => { assert.equal(flags, MessageFlags.Ephemeral); replies.push(content); },
    deferReply: async ({ flags }) => assert.equal(flags, MessageFlags.Ephemeral),
    editReply: async (message) => {
      for (const file of message.files || []) assert.deepEqual(file.attachment, bytes);
      if (message.files?.length) assert.equal(message.embeds[0].image.url, 'attachment://yard-photo-1.webp');
      replies.push(message.content || message);
    },
    message: {
      id: messageId, channelId, author: { id: author, bot: true },
      components: stale.components.map((row) => ({ toJSON: () => structuredClone(row) })),
      embeds: stale.embeds.map((embed) => ({ toJSON: () => structuredClone(embed) })),
      edit: async (updated) => {
        for (const file of updated.files || []) assert.deepEqual(file.attachment, bytes);
        const wire = new MessagePayload({ client: { options: { jsonTransformer: (value) => value } } }, updated).resolveBody().body;
        if (updated.attachments || updated.files) assert.equal(wire.attachments.length, updated.files?.length || 0);
        context.payload = { ...context.payload, ...Object.fromEntries(Object.entries(wire).filter(([, value]) => value !== undefined)) };
        return { ...structuredClone(context.payload), id: messageId };
      },
    },
  });
  return replies[0];
}

module.exports = { fixture, discordFixture, runDiscordInteraction, previewKey, discordReviewKey,
  discordMessageId, owner, apiKey, key, submissionKey, identity };
