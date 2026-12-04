const { EmbedBuilder } = require('discord.js');
const { manageAlertsRow } = require('../utils/manageAlertsButton');
const { searchButton } = require('../utils/reopenSearch');

async function handleCommandsCommand(interaction) {
  const guide = new EmbedBuilder().setColor(0x1abc9c).setAuthor({ name: 'Jalopy guide' })
    .setTitle('Find a vehicle. Follow an alert.')
    .addFields(
      { name: 'Find a vehicle', value: 'Tap **Start a search** or run `/search` to open the form. Use **Edit Search** or pick a suggested spelling to refine your results.' },
      { name: 'Follow your search', value: '**Save Alert** watches these filters, even with no matches. Choose **New** for arrivals only, or **Active** for arrivals and vehicles still available.' },
      { name: 'Manage a daily DM', value: '**Manage my alerts** opens the alert that sent it. View matches, pause delivery, or test your DMs there.' }
    ).setFooter({ text: 'Controls expired? Tap Reopen. Saved alerts keep their settings.' });
  await interaction.reply({ embeds: [guide], ephemeral: true, components: [
    { type: 1, components: [...searchButton('inventory:start', 'Start a search').components, ...manageAlertsRow().components] },
  ] });
}

module.exports = { handleCommandsCommand };
