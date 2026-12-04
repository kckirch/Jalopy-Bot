const { MessageFlags } = require('discord.js');
const { formId, inventorySearchForm } = require('../utils/inventorySearchForm');
const { readSearch, searchButton } = require('../utils/reopenSearch');
const { summarizeError } = require('../../utils/errorSummary');
const {
  attachSearchInteractionCollector,
} = require('../handlers/searchInteractionCollector');
const {
  createSearchState,
} = require('../handlers/searchInteractionActions');
const {
  buildSearchViewPayload,
} = require('../utils/searchInteractionView');
const { normalizeSearchCriteria, validateSearchCriteria } = require('../utils/searchCriteria');

function searchFilters(saved, option) {
  return { location: saved?.location || option('location') || 'all',
    criteria: saved?.criteria || normalizeSearchCriteria({ make: option('make'), model: option('model'),
      yearRange: option('year')?.replace(/[–—]/g, '-'), status: option('status') }) };
}

async function handleSearchCommand(interaction, dependencies) {
  const saved = readSearch(interaction.customId);
  if (interaction.customId?.startsWith('reopen-search:') && !saved) {
    return interaction.reply({ ephemeral: true, content: 'These filters are no longer available. Start a fresh search below.',
      components: [searchButton('inventory:start', 'Start a search')] });
  }
  if (saved && saved.ownerId !== interaction.user.id) {
    return interaction.reply({ ephemeral: true, content: 'This search belongs to someone else.',
      components: [searchButton('inventory:start', 'Start my own search')] });
  }
  const submitted = interaction.isModalSubmit?.() && interaction.customId === formId;
  const option = key => submitted
    ? (['location', 'status'].includes(key) ? interaction.fields.getStringSelectValues(key)[0] : interaction.fields.getTextInputValue(key))
    : interaction.options?.getString(key);
  if (!saved && !submitted && !['make', 'model', 'year', 'location', 'status'].some(option)) {
    return interaction.showModal(inventorySearchForm());
  }
  const { location, criteria } = searchFilters(saved, option);

  try {
    await interaction.deferReply(interaction.customId || validateSearchCriteria(criteria) ? { flags: MessageFlags.Ephemeral } : undefined);
    const initialSearchState = await createSearchState(location, criteria, dependencies);
    const message = await interaction.editReply(buildSearchViewPayload(initialSearchState, criteria));

    attachSearchInteractionCollector({
      message,
      editReply: interaction.editReply.bind(interaction),
      ownerId: interaction.user.id,
      initialSearchState,
      criteria,
    }, dependencies);
  } catch (error) {
    console.error('Error querying vehicles:', summarizeError(error));
    await interaction.editReply({
      content: 'Error fetching data from the database.',
    });
  }
}

module.exports = { handleSearchCommand };
