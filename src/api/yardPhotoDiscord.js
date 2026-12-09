const { yardEmbedStyle } = require('../config/yards');

const API = 'https://discord.com/api/v10';
const { IDS: ID, reviewButton, reviewKey } = require('./yardPhotoDiscordReviewPolicy');
// @everyone: View Channel + Connect. Bot: those plus scoped Manage Channels and text delivery.
const EVERYONE_DENY = '1049600';
const BOT_ALLOW = '1133584';
const BOT_REVIEW_ALLOW = '1166352'; // Same exact grants plus Attach Files.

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
  return { ...config, token: env.TOKEN, canReview: Boolean(reviewKey(env, apiKey)) };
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

function discordRequest(fetcher, config, path, payload) {
  return fetcher(`${API}${path}`, {
    method: payload ? 'POST' : 'GET',
    headers: { Authorization: `Bot ${config.token}`, 'Content-Type': 'application/json' },
    ...(payload ? { body: JSON.stringify(payload) } : {}),
    redirect: 'error',
    signal: AbortSignal.timeout(1800),
  });
}

async function getDiscord(fetcher, config, path) {
  const result = await discordRequest(fetcher, config, path);
  if (!result.ok) return null;
  return result.json();
}

async function verifiedTarget(fetcher, config, target) {
  try {
    const [user, guild, category, channel] = await Promise.all([
      getDiscord(fetcher, config, '/users/@me'),
      getDiscord(fetcher, config, `/guilds/${config.guild}`),
      getDiscord(fetcher, config, `/channels/${config.category}`),
      getDiscord(fetcher, config, `/channels/${target}`),
    ]);
    return user?.id === config.bot && user.bot === true && guild?.id === config.guild &&
      guild.owner_id === config.owner && isExpectedCategory(category, config) &&
      isExpectedChannel(channel, config, target);
  } catch {
    return false;
  }
}

function plain(value) {
  return String(value ?? '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, 90)
    .replace(/[\\\x60*_~|<>]/g, (character) => '\\' + character);
}

function message({ id, listing, photos }, event, canReview) {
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
  return {
    embeds: [{
      author: { name: requested ? 'Yard photo request' : 'Yard photos ready for review' },
      title: title || 'Vehicle listing',
      color: yard.color,
      fields,
      footer: { text: 'Listing #' + listing.vehicleId },
    }],
    components: requested ? [{ type: 1, components: [{ type: 2, style: 5, label: 'Add photos', url: url.href }] }]
      : canReview ? [{ type: 1, components: [reviewButton(id, 'inspect')] }] : [],
    allowed_mentions: { parse: [] },
  };
}

async function deliver(fetcher, config, store, record, event) {
  const target = config[event];
  if (!(await verifiedTarget(fetcher, config, target))) return 'skipped_unverified';
  try {
    const result = await discordRequest(fetcher, config, `/channels/${target}/messages`, message(record, event, config.canReview));
    if (result.ok) {
      if (event === 'submitted' && config.canReview) {
        const posted = await result.json();
        if (!ID.test(posted?.id || '') || posted.channel_id !== target || posted.author?.id !== config.bot) return 'uncertain';
        store.recordDiscordReview(record.id, posted.id);
      }
      return 'sent';
    }
    return result.status >= 500 ? 'uncertain' : 'rejected';
  } catch {
    return 'uncertain';
  }
}

function createYardPhotoDiscordNotifier({ env, owner, apiKey, store, fetcher = fetch }) {
  const config = readConfig(env, owner, apiKey);
  if (!config) return undefined;
  return async (id, event) => {
    try {
      const record = store.get(id);
      if (!record || !store.claimNotification(id, event)) return;
      const outcome = await deliver(fetcher, config, store, record, event);
      store.finishNotification(id, event, outcome);
    } catch {
      // The request is already saved. Never send again on unrecorded/ambiguous outcomes.
      console.error('[yard-photo-beta] could not record Discord notification outcome');
    }
  };
}

module.exports = { createYardPhotoDiscordNotifier, readConfig, verifiedTarget };
