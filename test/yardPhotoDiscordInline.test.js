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
  const adminRole = '2'.repeat(18);
  const unrelatedBot = '8'.repeat(18);
  const roles = [{ id: adminRole, permissions: '8' }];
  let members = [{ user: { id: unrelatedBot, bot: true }, roles: [adminRole] }];
  const discord = discordFixture({
    roles, members: () => members,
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
  await commitPhoto();
  assert.equal(reads, 0);
  assert.equal(discord.posts[1].files, undefined);
  members = [{ user: { id: owner }, roles: [adminRole] }];
  const handler = createYardPhotoReviewHandler({
    env: { ...discord.env, YARD_PHOTO_BETA_PREVIEW_KEY: derivePreviewKey(key), INVENTORY_API_PORT: String(port) },
    fetcher: (url, options) => url.startsWith('http://127.0.0.1:') ? fetch(url, options) : discord.fetcher(url, options),
  });
  const ui = { handler, discord, bytes, payload: discord.posts[1].payload };
  assert.match(await runDiscordInteraction(ui, `inspect:${id}`), /attached to the original review post/);
  assert.deepEqual(ui.payload.components[0].components.map(({ label }) => label), ['Accept', 'Reject']);
  const retry = await commitPhoto();
  assert.equal((await retry()).status, 200);
  assert.equal(discord.posts.length, 2);
  assert.equal(discord.posts[0].files, undefined);
  assert.equal(discord.edits.length, 2);
  const edit = discord.edits[0];
  assert.equal(edit.route, `/channels/${discord.submitted}/messages/${discordMessageId}`);
  assert.deepEqual(edit.files, [bytes, bytes]);
  assert.deepEqual(edit.payload.embeds.map(({ image }) => image.url),
    ['attachment://yard-photo-1.webp', 'attachment://yard-photo-2.webp']);
  members.push({ user: { id: unrelatedBot, bot: true }, roles: [adminRole] });
  assert.equal((await retry()).status, 200);
  const decisions = discord.edits[1];
  assert.deepEqual(Object.keys(decisions.payload), ['components']);
  assert.deepEqual(decisions.payload.components[0].components.map(({ label }) => label), ['Accept', 'Reject']);
  const withdrawn = discord.edits[2];
  assert.equal(withdrawn.route, edit.route);
  assert.deepEqual(withdrawn.payload.attachments, []);
  assert.deepEqual(withdrawn.payload.components[0].components.map(({ label }) => label), ['Review photos']);
  members.pop();
  assert.equal((await retry()).status, 200);
  assert.deepEqual(discord.edits[3].files, [bytes, bytes]);
  assert.match(await runDiscordInteraction(ui, `approve:${id}:1`), /submission may have changed/);
  ui.payload = { ...edit.payload, ...decisions.payload };
  assert.equal(await runDiscordInteraction(ui, `approve:${id}:2`), 'Photos accepted. They remain private.');
  assert.deepEqual(ui.payload.attachments, []);
  assert.deepEqual(ui.payload.components, []);
  assert.equal(ui.payload.embeds[0].image, undefined);
});

for (const dropInline of [false, true]) test(`inline review hides Review photos only when Discord confirms the first WebP: ${!dropInline}`, async (t) => {
  const bytes = Buffer.from('RIFF0000WEBPfixture');
  const discord = discordFixture({
    dropInline,
    roles: [{ id: '2'.repeat(18), permissions: '1024' }],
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
  assert.deepEqual(post.payload.components[0].components.map(({ label }) => label), ['Review photos']);
  if (dropInline) {
    assert.equal(discord.edits.length, 0);
  } else {
    assert.equal(discord.edits.length, 1);
    const edit = discord.edits[0];
    assert.deepEqual(Object.keys(edit.payload), ['components']);
    assert.deepEqual(edit.payload.components[0].components.map(({ label }) => label), ['Accept', 'Reject']);
  }
});

test('administrator check follows pagination and fails closed on incomplete or inaccessible membership', async () => {
  const { readConfig, verifiedTarget } = require('../src/api/yardPhotoDiscord');
  const adminRole = '2'.repeat(18);
  const firstPage = Array.from({ length: 1000 }, (_, index) => ({
    user: { id: String(10000000000000000n + BigInt(index)) },
    roles: [],
  }));
  const end = firstPage.at(-1).user.id;
  let mode = 'owner';
  let reads = 0;
  const discord = discordFixture({
    roles: [{ id: adminRole, permissions: '8' }],
    members: (query) => {
      reads++;
      assert.equal(query.get('limit'), '1000');
      if (query.get('after') === '0') return firstPage;
      assert.equal(query.get('after'), end);
      if (mode === 'inaccessible') throw new Error('Guild Members access denied');
      if (mode === 'incomplete') return firstPage;
      return [{ user: { id: mode === 'owner' ? owner : '8'.repeat(18) }, roles: [adminRole] }];
    },
    drift: (route, value) => route === `/channels/${discord.submitted}` ? {
      ...value, permission_overwrites: value.permission_overwrites.map((rule) =>
        rule.type === 1 ? { ...rule, allow: '1166352' } : rule),
    } : value,
  });
  const config = readConfig(discord.env, owner);
  const verified = () => verifiedTarget(discord.fetcher, config, discord.submitted, true);
  assert.equal(await verified(), true);
  assert.equal(reads, 2);
  for (mode of ['other', 'incomplete', 'inaccessible']) assert.equal(await verified(), false);
});

test('Carl-bot exception is opt-in for the exact server and review channel and cannot match a spoofed name', async () => {
  const { readConfig, verifiedTarget } = require('../src/api/yardPhotoDiscord');
  const carl = '235148962103951360';
  const admin = '2'.repeat(18);
  let members = [{ user: { id: carl, bot: true }, roles: [admin] }];
  const discord = discordFixture({
    roles: [{ id: admin, permissions: '8' }],
    members: () => members,
    drift: (route, value) => route === `/channels/${discord.submitted}` ? {
      ...value, permission_overwrites: value.permission_overwrites.map((rule) =>
        rule.type === 1 ? { ...rule, allow: '1166352' } : rule),
    } : value,
  });
  const verified = (optIn) => verifiedTarget(discord.fetcher, readConfig({
    ...discord.env, YARD_PHOTO_BETA_DISCORD_INLINE_ADMIN_READER: optIn,
  }, owner), discord.submitted, true);
  const approved = `${discord.guild}/${discord.submitted}/${carl}`;
  assert.equal(await verified(undefined), false);
  assert.equal(await verified(`${discord.guild}/${discord.requested}/${carl}`), false);
  assert.equal(await verified(`${discord.guild}/${discord.submitted}/${'8'.repeat(18)}`), false);
  assert.equal(await verified(approved), true);
  members.push({ user: { id: '8'.repeat(18) }, roles: [admin] });
  assert.equal(await verified(approved), false);
  members = [{ user: { id: '8'.repeat(18), username: 'Carl-bot', bot: true }, roles: [admin] }];
  assert.equal(await verified(approved), false);
  members = [{ user: { id: carl }, roles: [admin] }];
  assert.equal(await verified(approved), false);
});
