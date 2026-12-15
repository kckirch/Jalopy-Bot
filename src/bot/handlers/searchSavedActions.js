const { describeSearchGroup } = require('../../database/vehicleSearchGroups');
const { alertLabel } = require('../../utils/alertLabel');
const { manageAlertsRow } = require('../utils/manageAlertsButton');
const { summarizeError } = require('../../utils/errorSummary');
const { convertYardIdToLocation } = require('../utils/locationUtils');
const {
  canonicalizeYardIdForSavedSearch,
} = require('../../database/savedSearchCriteria');
const { SEARCH_LOCATION_CHOICES } = require('../locationChoices');
const { handleSavedSearchCommand } = require('../commands/savedSearchCommand');
const { startSavedSearchSession } = require('./savedSearchSessionHandler');

async function handleSaveAction(interaction, session, dependencies) {
  const { criteria, searchState } = session;

  try {
    await interaction.deferReply({ ephemeral: true });
    const cleanedYardId = canonicalizeYardIdForSavedSearch(
      searchState.yardId
    );
    const cleanedYardName = convertYardIdToLocation(cleanedYardId)
      .replace(/\s{2,}/g, ' ')
      .trim();
    const exists = await dependencies.findExistingSearch(
      interaction.user.id,
      cleanedYardId,
      criteria.make,
      criteria.model,
      criteria.yearRange,
      criteria.status
    );

    const searchId = exists?.id ?? await dependencies.addSavedSearch(
        interaction.user.id,
        interaction.user.tag,
        cleanedYardId,
        cleanedYardName,
        criteria.make,
        criteria.model,
        criteria.yearRange,
        criteria.status,
        ''
      );

    const location = searchState.yardId === 'ALL' ? 'All yards'
      : SEARCH_LOCATION_CHOICES.find(choice => choice.value === searchState.location)?.name || cleanedYardName;
    const matches = { NEW: 'Vehicles marked new', INACTIVE: 'Inactive vehicles' }[criteria.status]
      || 'All available matches, including new arrivals';
    await interaction.editReply({
      embeds: [{
        color: exists ? 0x64748b : 0x1abc9c,
        author: { name: exists ? 'Already saved' : '✓ Alert saved' },
        title: alertLabel(criteria.make, criteria.model, criteria.yearRange).slice(0, 256),
        description: [location, `${String(exists?.frequency).trim().toLowerCase() === 'paused' ? 'DMs paused' : 'Daily DM'} · ${matches}`,
          describeSearchGroup(criteria.make, criteria.model, { full: true })].filter(Boolean).join('\n\n'),
        ...(exists ? { footer: { text: 'Settings unchanged' } } : {}),
      }],
      components: [manageAlertsRow(searchId)],
      allowedMentions: { parse: [] },
    });
  } catch (error) {
    console.error(
      'Error checking for existing search:',
      summarizeError(error)
    );
    await interaction.editReply({
      content: 'Unable to confirm this save. Check `/savedsearch` before trying again.',
    });
  }
}

async function handleManageAction(interaction, dependencies) {
  await handleSavedSearchCommand(interaction, {
    getSavedSearches: dependencies.getSavedSearches,
    startSavedSearchSession: (reply, searches) => startSavedSearchSession(reply, searches, dependencies),
  });
}

module.exports = {
  handleManageAction,
  handleSaveAction,
};
