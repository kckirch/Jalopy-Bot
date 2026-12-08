const { MessageFlags } = require('discord.js');
const { readConfig, verifiedTarget } = require('../../api/yardPhotoDiscord');
const { IDS, UUID, finalStatuses, prefix, decisions, reviewKey } = require('../../api/yardPhotoDiscordReviewPolicy');

const forbidden = 'Only the server owner can review from the private photo channel.';
const unavailable = 'Discord review isn’t available for this message. Use Review photos on the website.';

function parseButton(id) {
  const [decision, requestId, extra] = id.slice(prefix.length).split(':');
  return decisions.includes(decision) && UUID.test(requestId || '') && extra === undefined ? { decision, requestId } : null;
}

function expectedMessage(interaction, config, requestId) {
  const { message } = interaction;
  const buttons = message?.components?.flatMap((row) => row.toJSON().components) ?? [];
  const reviewUrl = `https://www.jalopybot.com/yard-photo-beta/moderate?requestId=${requestId}`;
  return IDS.test(message?.id || '') && message.author?.id === config.bot &&
    message.author?.bot === true && message.channelId === config.submitted &&
    buttons.some((button) => button.url === reviewUrl) &&
    buttons.some((button) => button.custom_id === interaction.customId && !button.disabled);
}

async function saveReview(fetcher, env, key, choice, messageId) {
  const port = env.INVENTORY_API_PORT || '8787';
  if (!/^\d{1,5}$/.test(port)) return null;
  const response = await fetcher(`http://127.0.0.1:${port}/api/private/yard-photo-beta/requests/${choice.requestId}/discord-review`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Yard-Photo-Beta-Key': key },
    body: JSON.stringify({ decision: choice.decision, messageId }),
    signal: AbortSignal.timeout(2500),
    redirect: 'error',
  });
  return response.ok ? response.json() : null;
}

function reviewedCard(message, requestId, outcome, count) {
  const components = message.components.map((row) => {
    const value = row.toJSON();
    value.components = value.components.map((button) => decisions.some((decision) =>
      button.custom_id === prefix + decision + ':' + requestId) ? { ...button, disabled: true } : button);
    return value;
  });
  const embeds = message.embeds.map((embed, index) => {
    const value = embed.toJSON();
    if (index !== 0) return value;
    const fields = (value.fields ?? []).filter(({ name }) => name !== 'Review status');
    return {
      ...value,
      fields: [
        ...fields.map((field) => field.name === 'Photos' ? { ...field, value: String(count) } : field),
        { name: 'Review status', value: outcome, inline: true },
      ],
    };
  });
  return { embeds, components, allowedMentions: { parse: [] } };
}

async function completeReview(interaction, fetcher, env, key, choice) {
  let result;
  try {
    result = await saveReview(fetcher, env, key, choice, interaction.message.id);
  } catch {
    await interaction.editReply('Couldn’t confirm the decision. Open Review photos to check the current status before retrying.');
    return;
  }
  if (!finalStatuses.has(result?.status) || !Number.isSafeInteger(result.photoCount)) {
    await interaction.editReply(unavailable);
    return;
  }

  const accepted = result.status === 'approved';
  const outcome = accepted ? 'Accepted' : 'Rejected';
  const matched = accepted === (choice.decision === 'approve');
  const confirmation = !matched ? `Already ${outcome.toLowerCase()}. No change was made.` :
    accepted ? 'Photos accepted. They remain private.' : 'Photos rejected.';
  try {
    await interaction.message.edit(reviewedCard(interaction.message, choice.requestId, outcome, result.photoCount));
  } catch {
    await interaction.editReply(`${confirmation} The Discord card couldn’t refresh. The website shows the saved decision.`);
    return;
  }
  await interaction.editReply(confirmation);
}

function createYardPhotoReviewHandler({ env = process.env, fetcher = fetch } = {}) {
  return async (interaction) => {
    if (!interaction.isButton?.() || !interaction.customId?.startsWith(prefix)) return false;
    const reply = (content) => interaction.reply({ content, flags: MessageFlags.Ephemeral });
    const key = reviewKey(env);
    const config = readConfig(env, env.YARD_PHOTO_BETA_OWNER_DISCORD_ID);
    if (!config || !key) {
      await reply(unavailable);
      return true;
    }
    if (interaction.user?.id !== config.owner || interaction.guildId !== config.guild ||
      interaction.channelId !== config.submitted) {
      await reply(forbidden);
      return true;
    }
    const choice = parseButton(interaction.customId);
    if (!choice || !expectedMessage(interaction, config, choice.requestId)) {
      await reply(unavailable);
      return true;
    }
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    if (!(await verifiedTarget(fetcher, config, config.submitted))) {
      await interaction.editReply(forbidden);
      return true;
    }
    await completeReview(interaction, fetcher, env, key, choice);
    return true;
  };
}

module.exports = { createYardPhotoReviewHandler };
