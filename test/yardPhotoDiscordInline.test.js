const test = require('node:test');
const assert = require('node:assert/strict');
const { createYardPhotoReviewHandler } = require('../src/bot/handlers/yardPhotoReviewHandler');
const { fixture, discordFixture, runDiscordInteraction, discordReviewKey, discordMessageId,
  owner, key, identity } = require('../test-support/yardPhotoBetaFixtures');

test('Discord uploads actual images to the original private review message and keeps exact decision binding', async (t) => {
  const { derivePreviewKey } = require('../src/api/yardPhotoDiscordMedia');
  const bytes = Buffer.from('524946461a000000574542505650384c0d0000002f000000000710fd8ffe0700000000', 'hex');
  const ids = new Set();
  let id;
  let reads = 0;
  const roles = [{ permissions: '1024' }];
  const discord = discordFixture({
    roles,
    configuration: { YARD_PHOTO_BETA_KEY: key, YARD_PHOTO_BETA_DISCORD_REVIEW_KEY: discordReviewKey,
      YARD_PHOTO_BETA_OWNER_DISCORD_ID: owner },
    drift: (route, value) => route === `/channels/${discord.submitted}` ? {
      ...value, permission_overwrites: value.permission_overwrites.map((rule) =>
        rule.type === 1 ? { ...rule, allow: '1166352' } : rule),
    } : value,
    inlineMedia: async (target, options) => {
      assert.ok(ids.has(target.pathname.split('/').at(-1)));
      assert.equal(target.pathname, `/api/yard-photo-beta/requests/${id}/photos/${target.pathname.split('/').at(-1)}`);
      assert.equal(options.headers['X-Yard-Photo-Preview-Key'], derivePreviewKey(key));
      assert.equal(options.redirect, 'error');
      reads++;
      return new Response(bytes, { headers: { 'Content-Type': 'image/webp' } });
    },
  });
  const { call, port } = await fixture(t, true, discord);
  ({ request: { id } } = await (await call('', identity)).json());
  async function commitPhoto() {
    const { photo } = await (await call(`/${id}/photos`, {})).json();
    ids.add(photo.id);
    const commit = () => call(`/${id}/photos/${photo.id}/commit`, { contentType: 'image/webp', bytes: bytes.length });
    assert.equal((await commit()).status, 200);
    return commit;
  }
  roles.push({ permissions: '8' });
  await commitPhoto();
  assert.equal(reads, 0);
  assert.equal(discord.posts[1].files, undefined);
  roles.pop();
  const handler = createYardPhotoReviewHandler({
    env: { ...discord.env, YARD_PHOTO_BETA_PREVIEW_KEY: derivePreviewKey(key), INVENTORY_API_PORT: String(port) },
    fetcher: (url, options) => url.startsWith('http://127.0.0.1:') ? fetch(url, options) : discord.fetcher(url, options),
  });
  const ui = { handler, discord, bytes, payload: discord.posts[1].payload };
  assert.match(await runDiscordInteraction(ui, `inspect:${id}`), /attached to the original review post/);
  const retry = await commitPhoto();
  assert.equal((await retry()).status, 200);
  assert.equal(discord.posts.length, 2);
  assert.equal(discord.posts[0].files, undefined);
  assert.equal(discord.edits.length, 1);
  const edit = discord.edits[0];
  assert.equal(edit.route, `/channels/${discord.submitted}/messages/${discordMessageId}`);
  assert.deepEqual(edit.files, [bytes, bytes]);
  assert.deepEqual(edit.payload.embeds.map(({ image }) => image.url),
    ['attachment://yard-photo-1.webp', 'attachment://yard-photo-2.webp']);
  assert.match(await runDiscordInteraction(ui, `approve:${id}:1`), /submission may have changed/);
  ui.payload = edit.payload;
  assert.equal(await runDiscordInteraction(ui, `approve:${id}:2`), 'Photos accepted. They remain private.');
  assert.deepEqual(ui.payload.attachments, []);
  assert.deepEqual(ui.payload.components, []);
  assert.equal(ui.payload.embeds[0].image, undefined);
});

test('inline review posts actual WebP on the first safe notification', async (t) => {
  const bytes = Buffer.from('RIFF0000WEBPfixture');
  const discord = discordFixture({
    roles: [{ permissions: '1024' }],
    configuration: { YARD_PHOTO_BETA_KEY: key, YARD_PHOTO_BETA_DISCORD_REVIEW_KEY: discordReviewKey },
    drift: (route, value) => route === `/channels/${discord.submitted}` ? {
      ...value, permission_overwrites: value.permission_overwrites.map((rule) =>
        rule.type === 1 ? { ...rule, allow: '1166352' } : rule),
    } : value,
    inlineMedia: () => new Response(bytes, { headers: { 'Content-Type': 'image/webp' } }),
  });
  const { call } = await fixture(t, true, discord);
  const { request: { id } } = await (await call('', identity)).json();
  const { photo } = await (await call(`/${id}/photos`, {})).json();
  assert.equal((await call(`/${id}/photos/${photo.id}/commit`, { contentType: 'image/webp', bytes: bytes.length })).status, 200);
  const post = discord.posts[1];
  assert.equal(post.route, `/channels/${discord.submitted}/messages`);
  assert.deepEqual(post.files, [bytes]);
  assert.equal(post.payload.embeds[0].image.url, 'attachment://yard-photo-1.webp');
  assert.deepEqual(post.payload.components[0].components.map(({ label }) => label), ['Review photos', 'Accept', 'Reject']);
});
