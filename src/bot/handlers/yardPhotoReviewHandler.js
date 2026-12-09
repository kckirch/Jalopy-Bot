const { MessageFlags, PermissionFlagsBits } = require('discord.js');
const { imageEmbeds, previewPhotos } = require('../../api/yardPhotoDiscordMedia');
const { readConfig, verifiedTarget, inlinePhotoCount } = require('../../api/yardPhotoDiscord');
const { IDS, UUID, finalStatuses, prefix, decisions, reviewKey, decisionComponents } = require('../../api/yardPhotoDiscordReviewPolicy');

const forbidden = 'Only the server owner can review from the private photo channel.';
const unavailable = 'This review isn’t available in Discord right now. No decision was saved.';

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

async function showPreview(interaction, fetcher, env, choice, result, config) {
  if (interaction.appPermissions && !interaction.appPermissions.has(PermissionFlagsBits.AttachFiles)) {
    await interaction.editReply('The bot needs Attach Files in this private channel to show previews. No decision was saved.');
    return;
  }
  try {
    const files = await previewPhotos(fetcher, env.YARD_PHOTO_BETA_PREVIEW_KEY, choice.requestId, result.photos);
    const count = files.length;
    const card = reviewCard(interaction.message, count, 'Ready to review', decisionComponents(choice.requestId, count, true));
    if (await verifiedTarget(fetcher, config, config.submitted, true)) {
      const saved = await interaction.message.edit({ ...card, embeds: imageEmbeds(card.embeds[0] ?? {}, files), files });
      if (saved?.id === interaction.message.id && inlinePhotoCount(saved) === count) {
        await interaction.message.edit({ components: decisionComponents(choice.requestId, count) });
        await interaction.editReply('Photos are attached to the original review post. Use Accept or Reject there.');
        return;
      }
    }
    await interaction.editReply({
      content: 'Only you can see these previews. Use Accept or Reject on the review card.',
      embeds: imageEmbeds({}, files), files,
    });
    await interaction.message.edit(card);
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

async function completeReview(interaction, fetcher, env, key, choice, config) {
  let result;
  try {
    result = await requestReview(fetcher, env, key, choice, interaction.message.id);
  } catch {
    await interaction.editReply('Couldn’t confirm the decision. Check the latest review card before trying again.');
    return;
  }
  if (choice.action === 'inspect' && result?.status === 'submitted' && Array.isArray(result.photos) &&
      result.photos.length >= 1 && result.photos.length <= 3) {
    await showPreview(interaction, fetcher, env, choice, result, config);
    return;
  }
  if (!finalStatuses.has(result?.status) || !Number.isSafeInteger(result.photoCount)) {
    await interaction.editReply(choice.action === 'inspect' ? unavailable :
      'No decision was saved. Check the latest review card; the submission may have changed.');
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
      await completeReview(interaction, fetcher, env, key, choice, config);
    } finally {
      active.delete(messageId);
    }
    return true;
  };
}

module.exports = { createYardPhotoReviewHandler };
