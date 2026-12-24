const { summarizeError } = require('../utils/errorSummary');
const { manageAlertsRow } = require('../bot/utils/manageAlertsButton');

const MAX_EMBEDS_PER_MESSAGE = 10;
const MAX_EMBED_PAYLOAD_SIZE = 6000;

function isClientReady(client) {
  if (
    !client ||
    typeof client.isReady !== 'function' ||
    !client.isReady()
  ) {
    throw new Error('Discord client is not ready. Cannot send messages.');
  }
}

async function sendEmbedChunk(target, embeds, headline, controls) {
  try {
    await target.send({ embeds, ...(headline && { content: headline, allowedMentions: { parse: [] } }),
      ...(controls && { components: [controls] }) });
  } catch (error) {
    console.error('Failed to send notification:', summarizeError(error));
    throw error;
  }
}

function messageChunks(embeds) {
  const chunks = [];
  let size = 0;
  let chunk = [];
  for (const embed of embeds) {
    const next = JSON.stringify(embed).length;
    if (chunk.length && (chunk.length === MAX_EMBEDS_PER_MESSAGE || size + next > MAX_EMBED_PAYLOAD_SIZE)) {
      chunks.push(chunk);
      chunk = [];
      size = 0;
    }
    chunk.push(embed);
    size += next;
  }
  if (chunk.length) chunks.push(chunk);
  return chunks;
}

async function sendEmbedChunks(target, embeds, { headline, repeatHeadline, controls, tracker, searchId, sentFooters }) {
  const chunks = messageChunks(embeds);
  let embedsSent = 0;
  let messagesSent = 0;
  async function send(part) {
    const pending = chunks[part].filter((embed) => !sentFooters?.has(getEmbedFooterText(embed)));
    if (!pending.length) return;
    const last = part === chunks.length - 1 && pending.includes(embeds.at(-1));
    const content = repeatHeadline && headline && chunks.length > 1
      ? `${headline} (Part ${part + 1} of ${chunks.length})`
      : (repeatHeadline || part === 0) && headline;
    await sendEmbedChunk(target, pending, content, last && controls);
    embedsSent += pending.length;
    messagesSent += 1;
  }
  if (tracker) await tracker.deliver(searchId, chunks, send);
  else for (let part = 0; part < chunks.length; part += 1) await send(part);
  return { embedsSent, messagesSent, skippedEmbeds: embeds.length - embedsSent };
}

function websiteButton(url) {
  return { type: 2, style: 5, label: 'View on website', url };
}

async function sendUserNotification(client, userId, embeds, headline, searchId, websiteUrl, tracker) {
  isClientReady(client);

  try {
    const user = await client.users.fetch(userId);
    const controls = manageAlertsRow(searchId);
    if (websiteUrl) controls.components.push(websiteButton(websiteUrl));
    return await sendEmbedChunks(user, embeds, { headline, controls, tracker, searchId });
  } catch (error) {
    console.error(
      'Failed to deliver user notification:',
      summarizeError(error)
    );
    throw error;
  }
}

async function resolveNotificationChannel(client, channelId) {
  const cachedChannel = client.channels?.cache?.get?.(channelId);
  if (cachedChannel) return cachedChannel;

  if (typeof client.channels?.fetch !== 'function') {
    throw new Error('Notification channel not found.');
  }
  const fetchedChannel = await client.channels.fetch(channelId);
  if (!fetchedChannel) {
    throw new Error('Notification channel not found.');
  }
  return fetchedChannel;
}

function getEmbedFooterText(embed) {
  if (typeof embed?.footer?.text === 'string') return embed.footer.text;
  if (typeof embed?.data?.footer?.text === 'string') return embed.data.footer.text;
  if (typeof embed?.toJSON === 'function') return embed.toJSON().footer?.text || '';
  return '';
}

function listMessages(messages) {
  if (Array.isArray(messages)) return messages;
  if (messages && typeof messages.values === 'function') {
    return [...messages.values()];
  }
  return [];
}

async function getSentFooters(channel, footerPrefix) {
  if (!footerPrefix) return null;
  if (!channel.messages || typeof channel.messages.fetch !== 'function') {
    throw new Error('Notification channel cannot verify prior daily messages.');
  }

  const recentMessages = await channel.messages.fetch({ limit: 100 });
  return new Set(
    listMessages(recentMessages)
      .flatMap((message) => message.embeds || [])
      .map(getEmbedFooterText)
      .filter((footer) => footer.startsWith(footerPrefix))
  );
}

async function sendChannelNotification(client, channelId, embeds, options = {}) {
  isClientReady(client);
  if (await options.tracker?.sent(0)) {
    return { embedsSent: 0, messagesSent: 0, skippedEmbeds: embeds.length };
  }
  const channel = await resolveNotificationChannel(client, channelId);
  if (typeof channel.send !== 'function') {
    throw new Error('Notification channel cannot receive messages.');
  }

  const sentFooters = await getSentFooters(channel, options.dedupeFooterPrefix);
  const controls = options.websiteUrl
    ? { type: 1, components: [websiteButton(options.websiteUrl)] } : undefined;
  // Saved searches use positive SQLite IDs. Zero identifies the daily channel digest.
  return sendEmbedChunks(channel, embeds, { headline: options.headline, repeatHeadline: true, controls, sentFooters, tracker: options.tracker, searchId: 0 });
}

module.exports = {
  sendChannelNotification,
  sendUserNotification,
};
