const { MessageFlags, PermissionFlagsBits } = require('discord.js');
const { readConfig, verifiedTarget } = require('../../api/yardPhotoDiscord');
const { IDS, UUID, finalStatuses, prefix, decisions, reviewKey, reviewButton } = require('../../api/yardPhotoDiscordReviewPolicy');

const forbidden = 'Only the server owner can review from the private photo channel.';
const unavailable = 'This review isn’t available in Discord right now. No decision was saved.';
const maxBytes = 3 * 1024 * 1024;

function parseButton(id) {
  const [action, requestId, count, extra] = id.slice(prefix.length).split(':');
  if (!UUID.test(requestId || '') || extra !== undefined) return null;
  if (action === 'inspect' && count === undefined) return { action, requestId };
  if (!decisions.includes(action)) return null;
  // Existing bot-mapped cards had decision buttons before they showed images.
  if (count === undefined) return { action: 'inspect', requestId };
  return /^[1-3]$/.test(count) ? { action, requestId, photoCount: Number(count) } : null;
}

function expectedMessage(interaction, config) {
  const { message } = interaction;
  const buttons = message?.components?.flatMap((row) => row.toJSON().components) ?? [];
  return IDS.test(message?.id || '') && message.author?.id === config.bot &&
    message.author?.bot === true && message.channelId === config.submitted &&
    buttons.some((button) => button.custom_id === interaction.customId && !button.disabled);
}

async function requestReview(fetcher, env, key, choice, messageId) {
  const port = env.INVENTORY_API_PORT || '8787';
  if (!/^\d{1,5}$/.test(port)) return null;
  const response = await fetcher(`http://127.0.0.1:${port}/api/private/yard-photo-beta/requests/${choice.requestId}/discord-review`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Yard-Photo-Beta-Key': key },
    body: JSON.stringify({ decision: choice.action, messageId, photoCount: choice.photoCount }),
    signal: AbortSignal.timeout(2500),
    redirect: 'error',
  });
  return response.ok ? response.json() : null;
}

async function previewPhoto(fetcher, key, requestId, photo, index) {
  const { id, bytes } = photo;
  if (!UUID.test(id || '') || !Number.isSafeInteger(bytes) || bytes <= 0 || bytes > maxBytes) throw new Error('Invalid preview metadata');
  const response = await fetcher(`https://www.jalopybot.com/api/yard-photo-beta/requests/${requestId}/photos/${id}`, {
    headers: { 'X-Yard-Photo-Preview-Key': key },
    signal: AbortSignal.timeout(8000),
    redirect: 'error',
  });
  if (!response.ok || response.headers.get('content-type') !== 'image/webp' || !response.body) {
    throw new Error('Preview is unavailable');
  }
  let size = 0;
  const chunks = [];
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > bytes) throw new Error('Preview size did not match');
    chunks.push(Buffer.from(chunk));
  }
  if (size !== bytes) throw new Error('Preview size did not match');
  return { attachment: Buffer.concat(chunks, size), name: `yard-photo-${index + 1}.webp` };
}

function reviewCard(message, count, outcome, components) {
  const embeds = message.embeds.slice(0, 1).map((embed) => {
    const value = embed.toJSON();
    const fields = (value.fields ?? []).filter(({ name }) => !['Photos', 'Review status'].includes(name));
    delete value.image;
    return { ...value, fields: [...fields, { name: 'Photos', value: String(count), inline: true },
      { name: 'Review status', value: outcome, inline: true }] };
  });
  return { embeds, components, attachments: [], allowedMentions: { parse: [] } };
}

async function showPreview(interaction, fetcher, env, choice, result) {
  if (interaction.appPermissions && !interaction.appPermissions.has(PermissionFlagsBits.AttachFiles)) {
    await interaction.editReply('The bot needs Attach Files in this private channel to show previews. No decision was saved.');
    return;
  }
  try {
    const files = await Promise.all(result.photos.map((photo, index) => previewPhoto(fetcher, env.YARD_PHOTO_BETA_PREVIEW_KEY,
      choice.requestId, photo, index)));
    const count = files.length;
    const buttons = [reviewButton(choice.requestId, 'inspect'), ...decisions.map((action) =>
      reviewButton(choice.requestId, action, count))];
    await interaction.editReply({
      content: 'Only you can see these previews. Use Accept or Reject on the review card.',
      embeds: [{ image: { url: `attachment://${files[0].name}` } }], files,
    });
    await interaction.message.edit(reviewCard(interaction.message, count, 'Ready to review',
      [{ type: 1, components: buttons }]));
  } catch {
    await interaction.editReply({
      content: 'Couldn’t open the review. No decision was saved. Try Review photos again.',
      attachments: [], embeds: [],
    });
  }
}

async function closeReviewCard(interaction, result, choice) {
  const accepted = result.status === 'approved';
  const outcome = accepted ? 'Accepted' : 'Rejected';
  const matched = accepted === (choice.action === 'approve');
  const confirmation = choice.action === 'inspect' ? `Already ${outcome.toLowerCase()}.` :
    !matched ? `Already ${outcome.toLowerCase()}. No change was made.` :
      accepted ? 'Photos accepted. They remain private.' : 'Photos rejected.';
  try {
    await interaction.message.edit(reviewCard(interaction.message, result.photoCount, outcome, []));
  } catch {
    await interaction.editReply(`${confirmation} The Discord card couldn’t refresh.`);
    return;
  }
  await interaction.editReply(confirmation);
}

async function completeReview(interaction, fetcher, env, key, choice) {
  let result;
  try {
    result = await requestReview(fetcher, env, key, choice, interaction.message.id);
  } catch {
    await interaction.editReply('Couldn’t confirm the decision. Select Review photos to check the current status.');
    return;
  }
  if (choice.action === 'inspect' && result?.status === 'submitted' && Array.isArray(result.photos) &&
      result.photos.length >= 1 && result.photos.length <= 3) {
    await showPreview(interaction, fetcher, env, choice, result);
    return;
  }
  if (!finalStatuses.has(result?.status) || !Number.isSafeInteger(result.photoCount)) {
    await interaction.editReply(choice.action === 'inspect' ? unavailable :
      'No decision was saved. Select Review photos again; the submission may have changed.');
    return;
  }

  await closeReviewCard(interaction, result, choice);
}

function isReviewOwner(interaction, config) {
  return interaction.user?.id === config.owner && interaction.guildId === config.guild &&
    interaction.channelId === config.submitted;
}

function createYardPhotoReviewHandler({ env = process.env, fetcher = fetch } = {}) {
  const active = new Set();
  return async (interaction) => {
    if (!interaction.isButton?.() || !interaction.customId?.startsWith(prefix)) return false;
    const reply = (content) => interaction.reply({ content, flags: MessageFlags.Ephemeral });
    const key = reviewKey(env);
    const config = readConfig(env, env.YARD_PHOTO_BETA_OWNER_DISCORD_ID);
    if (!config || !key || !/^[a-f0-9]{64}$/.test(env.YARD_PHOTO_BETA_PREVIEW_KEY)) {
      await reply(unavailable);
      return true;
    }
    if (!isReviewOwner(interaction, config)) {
      await reply(forbidden);
      return true;
    }
    const choice = parseButton(interaction.customId);
    if (!choice || !expectedMessage(interaction, config)) {
      await reply(unavailable);
      return true;
    }
    const messageId = interaction.message.id;
    if (active.has(messageId)) {
      await reply('A review action is already running on this card. Give it a moment.');
      return true;
    }
    active.add(messageId);
    try {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      if (!(await verifiedTarget(fetcher, config, config.submitted))) {
        await interaction.editReply(forbidden);
        return true;
      }
      await completeReview(interaction, fetcher, env, key, choice);
    } finally {
      active.delete(messageId);
    }
    return true;
  };
}

module.exports = { createYardPhotoReviewHandler };
