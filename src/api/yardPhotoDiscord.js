const { yardEmbedStyle } = require('../config/yards');

const API = 'https://discord.com/api/v10';
const { IDS: ID, decisions, finalStatuses, reviewButton, reviewKey, decisionComponents } = require('./yardPhotoDiscordReviewPolicy');
// @everyone: View Channel + Connect. Bot: those plus scoped Manage Channels and text delivery.
const { derivePreviewKey, previewPhotos, imageEmbeds } = require('./yardPhotoDiscordMedia');

const EVERYONE_DENY = '1049600';
const BOT_ALLOW = '1133584';
const BOT_REVIEW_ALLOW = '1166352'; // Same exact grants plus Attach Files.
const CARL_BOT = '235148962103951360';

function readConfig(env, owner, apiKey) {
  if (env.YARD_PHOTO_BETA_DISCORD_ENABLED !== 'true') return null;
  const config = {
    guild: env.YARD_PHOTO_BETA_DISCORD_GUILD_ID,
    category: env.YARD_PHOTO_BETA_DISCORD_CATEGORY_ID,
    requested: env.YARD_PHOTO_BETA_DISCORD_REQUEST_CHANNEL_ID,
    submitted: env.YARD_PHOTO_BETA_DISCORD_FULFILLMENT_CHANNEL_ID,
    bot: env.YARD_PHOTO_BETA_DISCORD_BOT_USER_ID,
    owner,
  };
  if (!Object.values(config).every((id) => ID.test(id || '')) ||
    new Set(Object.values(config)).size !== 6 || typeof env.TOKEN !== 'string' || !env.TOKEN.trim()) return null;
  // Explicit opt-in for this one known Discord bot, limited to the configured guild and review channel.
  const approvedAdminBot = env.YARD_PHOTO_BETA_DISCORD_INLINE_ADMIN_READER === `${config.guild}/${config.submitted}/${CARL_BOT}`
    ? CARL_BOT : null;
  return { ...config, token: env.TOKEN, canReview: Boolean(reviewKey(env, apiKey)), approvedAdminBot };
}

function hasExactOverwrites(channel, { guild, bot }, allowAttachments = false) {
  const overwrites = channel.permission_overwrites;
  if (!Array.isArray(overwrites) || overwrites.length !== 2) return false;
  return overwrites.some((rule) =>
    rule.id === guild && rule.type === 0 && rule.allow === '0' && rule.deny === EVERYONE_DENY) &&
    overwrites.some((rule) =>
      rule.id === bot && rule.type === 1 && (rule.allow === BOT_ALLOW || (allowAttachments && rule.allow === BOT_REVIEW_ALLOW)) && rule.deny === '0');
}

function isExpectedChannel(channel, config, target) {
  return channel?.id === target && channel.guild_id === config.guild &&
    channel.type === 0 && channel.parent_id === config.category &&
    hasExactOverwrites(channel, config, target === config.submitted);
}

function isExpectedCategory(category, config) {
  return category?.id === config.category && category.guild_id === config.guild &&
    category.type === 4 && hasExactOverwrites(category, config);
}

function discordRequest(fetcher, config, path, payload, files, method = payload ? 'POST' : 'GET') {
  const headers = { Authorization: `Bot ${config.token}` };
  let body;
  if (files?.length) {
    body = new FormData();
    body.set('payload_json', JSON.stringify({ ...payload, attachments: files.map(({ name }, id) => ({ id, filename: name })) }));
    files.forEach(({ attachment, name }, id) => body.set(`files[${id}]`, new Blob([attachment], { type: 'image/webp' }), name));
  } else if (payload) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(payload);
  }
  return fetcher(`${API}${path}`, {
    method, headers, body,
    redirect: 'error',
    signal: AbortSignal.timeout(files?.length ? 4000 : 1800),
  });
}

async function getDiscord(fetcher, config, path) {
  const result = await discordRequest(fetcher, config, path);
  if (!result.ok) return null;
  return result.json();
}

function otherAdministratorRoles(guild, config) {
  if (!Array.isArray(guild.roles) || !guild.roles.length || !guild.roles.every((role) =>
    ID.test(role?.id || '') && /^\d+$/.test(role.permissions || ''))) return null;
  return new Set(guild.roles.filter((role) => (BigInt(role.permissions) & 8n) !== 0n &&
    !(role.managed === true && role.tags?.bot_id === config.bot)).map(({ id }) => id));
}

async function hasOnlyReviewAdministrators(fetcher, guild, config) {
  // Channel overwrites cannot deny a member with Administrator.
  const roles = otherAdministratorRoles(guild, config);
  if (!roles || roles.has(config.guild)) return false;
  if (!roles.size) return true;
  const route = `/guilds/${config.guild}/members?limit=1000`;
  let after = '0';
  for (let page = 0; page < 4; page++) {
    const members = await getDiscord(fetcher, config, `${route}&after=${after}`);
    if (!Array.isArray(members) || members.length > 1000 || !members.every(validMember)) return false;
    for (const { user, roles: memberRoles } of members) {
      if (memberRoles.some((role) => roles.has(role)) && !isExpectedAdministrator(user, config)) return false;
    }
    if (members.length < 1000) return true;
    const last = members.reduce((max, { user }) => BigInt(user.id) > BigInt(max) ? user.id : max, after);
    if (last === after) return false;
    after = last;
  }
  return false; // An incomplete membership check cannot establish privacy.
}

function isExpectedAdministrator(user, config) {
  return user.id === config.owner || user.id === config.bot ||
    (user.bot === true && user.id === config.approvedAdminBot);
}

function validMember(member) {
  return ID.test(member?.user?.id || '') && Array.isArray(member.roles) && member.roles.every((role) => ID.test(role));
}

async function verifiedTarget(fetcher, config, target, inline = false) {
  try {
    const [user, guild, category, channel] = await Promise.all([
      getDiscord(fetcher, config, '/users/@me'),
      getDiscord(fetcher, config, `/guilds/${config.guild}`),
      getDiscord(fetcher, config, `/channels/${config.category}`),
      getDiscord(fetcher, config, `/channels/${target}`),
    ]);
    return user?.id === config.bot && user.bot === true && guild?.id === config.guild &&
      guild.owner_id === config.owner && isExpectedCategory(category, config) &&
      isExpectedChannel(channel, config, target) && (!inline || (
        target === config.submitted &&
        channel.permission_overwrites.find((rule) => rule.id === config.bot)?.allow === BOT_REVIEW_ALLOW &&
        await hasOnlyReviewAdministrators(fetcher, guild, config)
      ));
  } catch {
    return false;
  }
}

function plain(value) {
  return String(value ?? '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, 90)
    .replace(/[\\\x60*_~|<>]/g, (character) => '\\' + character);
}

function message({ id, listing, photos, status }, event, canReview, files) {
  const requested = event === 'requested';
  const url = new URL('/yard-photo-beta', 'https://www.jalopybot.com');
  url.searchParams.set('requestId', id);
  const title = [listing.year, listing.make, listing.model].map(plain).filter(Boolean).join(' ').slice(0, 256);
  const yard = yardEmbedStyle(listing.yardName);
  const date = String(listing.firstSeen ?? '').replace(/^(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d)$/, '$1T$2Z');
  const seen = Math.floor(Date.parse(date) / 1000);
  const fields = [
    { name: 'Yard', value: plain(yard.name), inline: true },
    { name: 'Row', value: plain(listing.rowNumber) || 'Not listed', inline: true },
  ];
  if (Number.isFinite(seen)) fields.push({ name: 'First seen', value: '<t:' + seen + ':d>', inline: true });
  if (!requested) fields.push({ name: 'Photos', value: String(photos.length), inline: true });
  const finished = finalStatuses.has(status);
  if (finished) fields.push({ name: 'Review status', value: status === 'approved' ? 'Accepted' : 'Rejected', inline: true });
  const embed = {
    author: { name: requested ? 'Yard photo request' : 'Yard photos ready for review' },
    title: title || 'Vehicle listing',
    color: yard.color,
    fields,
    footer: { text: 'Listing #' + listing.vehicleId },
  };
  return {
    embeds: files?.length ? imageEmbeds(embed, files) : [embed],
    components: messageComponents(requested, url, id, canReview && !finished),
    allowed_mentions: { parse: [] },
  };
}

function messageComponents(requested, url, id, canReview) {
  if (requested) return [{ type: 1, components: [{ type: 2, style: 5, label: 'Add photos', url: url.href }] }];
  if (!canReview) return [];
  return [{ type: 1, components: [reviewButton(id, 'inspect')] }];
}

async function loadInline(fetcher, config, record) {
  if (!config.previewKey || !config.canReview ||
      !(await verifiedTarget(fetcher, config, config.submitted, true))) return null;
  try {
    const files = await previewPhotos(fetcher, config.previewKey, record.id, record.photos);
    return (await verifiedTarget(fetcher, config, config.submitted, true)) ? files : null;
  } catch {
    return null;
  }
}

const reviewPath = (config, id) => `/channels/${config.submitted}/messages/${id}`;

function postButtons(post, config, id, requestId) {
  if (!ID.test(id || '') || post?.id !== id || post.channel_id !== config.submitted || post.author?.id !== config.bot) return null;
  const buttons = Array.isArray(post.components)
    ? post.components.flatMap((row) => Array.isArray(row?.components) ? row.components : []) : [];
  return hasInspect(buttons, requestId) || [1, 2, 3].some((count) => hasDecisions(buttons, requestId, count))
    ? buttons : null;
}

async function deliver(fetcher, config, store, record, event) {
  const target = config[event];
  if (!(await verifiedTarget(fetcher, config, target))) return 'skipped_unverified';
  try {
    const files = event === 'submitted' ? await loadInline(fetcher, config, record) : null;
    if (!files && event === 'submitted' && config.canReview && config.previewKey &&
        !(await verifiedTarget(fetcher, config, target))) return 'skipped_unverified';
    const result = await discordRequest(fetcher, config, `/channels/${target}/messages`,
      message(record, event, config.canReview, files), files);
    if (result.ok) {
      if (event === 'submitted' && config.canReview && !await recordReview(fetcher, result, store, record.id, config, files?.length)) return 'uncertain';
      return 'sent';
    }
    return result.status >= 500 ? 'uncertain' : 'rejected';
  } catch {
    return 'uncertain';
  }
}

async function recordReview(fetcher, result, store, requestId, config, count) {
  const posted = await result.json();
  if (!ID.test(posted?.id || '') || posted.channel_id !== config.submitted || posted.author?.id !== config.bot) return false;
  store.recordDiscordReview(requestId, posted.id);
  if (count) {
    const route = reviewPath(config, posted.id);
    try {
      await finalizeInline(fetcher, config, store, requestId, route, posted, count);
    } finally {
      await clearResolved(fetcher, config, store.get(requestId), route);
    }
  }
  return true;
}

function inlinePhotoCount(posted) {
  // Discord does not list files referenced by embeds in the message's attachments array.
  return Math.max(posted?.attachments?.length ?? posted?.attachments?.size ?? 0, (posted?.embeds ?? []).filter(({ image }) =>
    typeof image?.url === 'string' && /(?:attachment:\/\/|\/)yard-photo-[1-3]\.webp(?:\?|$)/.test(image.url)).length);
}

function hasInspect(buttons, requestId) {
  return buttons.some((button) => button?.custom_id === reviewButton(requestId, 'inspect').custom_id);
}

function hasDecisions(buttons, requestId, count) {
  return decisions.every((action) => buttons.some((button) =>
    button?.custom_id === reviewButton(requestId, action, count).custom_id));
}

async function finalizeInline(fetcher, config, store, requestId, route, posted, count) {
  if (!postButtons(posted, config, route.split('/').at(-1), requestId) ||
      inlinePhotoCount(posted) !== count) return; // Keep Review photos if Discord did not confirm all files.
  const current = store.get(requestId);
  if (current?.status !== 'submitted' || current.photos.length !== count) return;
  await discordRequest(fetcher, config, route, { components: decisionComponents(requestId, count) }, null, 'PATCH');
}

async function refreshReview(fetcher, config, store, record) {
  if (!config.canReview || !config.previewKey || record.status !== 'submitted' ||
      !(await verifiedTarget(fetcher, config, config.submitted))) return;
  const id = store.discordReviewMessage(record.id);
  if (!id) return; // Never replace or duplicate an ambiguous initial send.
  const route = reviewPath(config, id);
  const posted = await getDiscord(fetcher, config, route);
  const buttons = postButtons(posted, config, id, record.id);
  if (!buttons) return;
  await syncReviewCard(fetcher, config, store, record, posted, route, buttons);
}

async function withdrawInline(fetcher, config, store, requestId, route) {
  const current = store.get(requestId);
  if (!current || !(await verifiedTarget(fetcher, config, config.submitted))) return;
  await discordRequest(fetcher, config, route,
    { ...message(current, 'submitted', true), attachments: [] }, null, 'PATCH');
}

async function syncReviewCard(fetcher, config, store, record, posted, route, buttons) {
  const count = record.photos.length;
  if (inlinePhotoCount(posted) === count) {
    if (!(await verifiedTarget(fetcher, config, config.submitted, true))) {
      await withdrawInline(fetcher, config, store, record.id, route);
    } else if (hasInspect(buttons, record.id) || !hasDecisions(buttons, record.id, count)) {
      await finalizeInline(fetcher, config, store, record.id, route, posted, count);
    }
    return;
  }
  const files = await loadInline(fetcher, config, record);
  if (!files && (inlinePhotoCount(posted) || !hasInspect(buttons, record.id))) {
    await withdrawInline(fetcher, config, store, record.id, route);
    return;
  }
  const latest = store.get(record.id);
  if (!files || latest?.status !== 'submitted' || latest.photos.length !== count) return;

  try {
    const edited = await discordRequest(fetcher, config, route, message(record, 'submitted', true, files), files, 'PATCH');
    if (edited.ok) await finalizeInline(fetcher, config, store, record.id, route, await edited.json(), count);
  } finally {
    // A button can resolve the record from the separate bot process while the edit is in flight.
    // Clear photos/buttons if a completed edit could have raced the decision.
    await clearResolved(fetcher, config, store.get(record.id), route);
  }
}

async function clearResolved(fetcher, config, current, route) {
  if (finalStatuses.has(current?.status)) {
    await discordRequest(fetcher, config, route,
      { ...message(current, 'submitted', false), attachments: [] }, null, 'PATCH');
  }
}

function createYardPhotoDiscordNotifier({ env, owner, apiKey, store, fetcher = fetch }) {
  const base = readConfig(env, owner, apiKey);
  if (!base) return undefined;
  const config = { ...base, previewKey: derivePreviewKey(env.YARD_PHOTO_BETA_KEY) };
  const active = new Map();
  return (id, event) => {
    const previous = active.get(id) ?? Promise.resolve();
    const current = previous.then(async () => {
      try {
        const record = store.get(id);
        if (!record) return;
        if (store.claimNotification(id, event)) {
          const outcome = await deliver(fetcher, config, store, record, event);
          store.finishNotification(id, event, outcome);
        } else if (event === 'submitted') {
          await refreshReview(fetcher, config, store, record);
        }
      } catch {
        // The request is already saved. Never send again on unrecorded/ambiguous outcomes.
        console.error('[yard-photo-beta] could not record Discord notification outcome');
      }
    });
    active.set(id, current);
    return current.finally(() => { if (active.get(id) === current) active.delete(id); });
  };
}

module.exports = { createYardPhotoDiscordNotifier, readConfig, verifiedTarget, inlinePhotoCount };
