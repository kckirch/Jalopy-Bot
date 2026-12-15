const {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  StringSelectMenuBuilder,
  EmbedBuilder,
} = require('discord.js');
const { buildSearchResultsEmbed } = require('./vehicleSearchResults');
const { alertLabel } = require('../../utils/alertLabel');
const { inventoryWebsiteUrl } = require('./inventoryWebsite');
const { describeSearchGroup } = require('../../database/vehicleSearchGroups');
const { SEARCH_LOCATION_CHOICES } = require('../locationChoices');
const { getSearchGroup } = require('../../database/vehicleSearchGroups');
const { normalizeModelForLooseComparison } = require('../../database/vehicleSearchNormalization');

function buildSearchPage(searchState, criteria) {
  if (searchState.validationError) {
    return new EmbedBuilder().setColor(0x0099ff).setTitle('Let’s fix this search')
      .setDescription(searchState.validationError.message);
  }
  const card = searchState.pages?.at(searchState.currentPage);
  if (card) return card;
  const embed = buildSearchResultsEmbed({
    location: searchState.location,
    make: criteria.make,
    model: criteria.model,
    yearRange: criteria.yearRange,
    status: criteria.status,
    vehicles: searchState.vehicles,
    currentPage: searchState.currentPage,
    totalPages: searchState.totalPages,
    suggestedModels: searchState.suggestedModels,
    knownModel: searchState.knownModel,
  });
  if (searchState.vehicles.length === 0) {
    const hint = searchState.knownModel
      ? `${criteria.model === 'ANY' ? '' : 'Model recognized. '}No vehicles match these filters right now. Save Alert to watch for matches, or broaden your search.`
      : searchState.suggestedModels?.length ? 'Did you mean another model? Choose a suggestion below, or edit your search.'
        : 'No vehicles match these filters right now. Check the spelling or try another location.';
    embed.setTitle(alertLabel(criteria.make, criteria.model, criteria.yearRange).slice(0, 256))
      .setDescription([hint, describeSearchGroup(criteria.make, criteria.model)].filter(Boolean).join('\n\n'));
  }
  if (searchState.groups?.some((group) => group.aliases?.includes(normalizeModelForLooseComparison(criteria.model)))) {
    embed.setDescription(`${embed.data.description}\n\nChoose the generation preset below to apply its model/year filters. The chassis itself is not verified.`);
  }
  return embed;
}

function buildValidationComponents(searchState, editButton) {
  const rows = [new ActionRowBuilder().addComponents(editButton)];
  if (searchState.suggestedMakes?.length) rows.push(new ActionRowBuilder().addComponents(
    new StringSelectMenuBuilder().setCustomId('search:make').setPlaceholder('Did you mean this make?')
      .addOptions(searchState.suggestedMakes.map((make) => ({ label: make, value: make })))
  ));
  return rows;
}

function buildSearchComponents(searchState, criteria) {
  const editButton = new ButtonBuilder().setCustomId('search:edit').setLabel('Edit Search').setStyle(ButtonStyle.Secondary);
  if (searchState.validationError) return buildValidationComponents(searchState, editButton);
  const pagingRow = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId('search:previous')
      .setLabel('Previous')
      .setStyle(ButtonStyle.Primary)
      .setDisabled(
        searchState.currentPage === 0 || searchState.vehicles.length === 0
      ),
    new ButtonBuilder()
      .setCustomId('search:next')
      .setLabel('Next')
      .setStyle(ButtonStyle.Primary)
      .setDisabled(
        searchState.vehicles.length === 0 ||
          searchState.currentPage >= searchState.totalPages - 1
      ),
    new ButtonBuilder()
      .setCustomId('search:save')
      .setLabel('Save Alert')
      .setStyle(ButtonStyle.Success)
  );

  const savedSearchActionsRow = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId('search:manage')
      .setLabel('Manage Alerts')
      .setStyle(ButtonStyle.Secondary)
  );
  savedSearchActionsRow.addComponents(editButton);
  const website = inventoryWebsiteUrl(searchState, criteria);
  if (website) savedSearchActionsRow.addComponents(new ButtonBuilder()
    .setLabel('View on website').setStyle(ButtonStyle.Link).setURL(website));
  if (searchState.vehicles.length === 0 && criteria.yearRange !== 'ANY' && !getSearchGroup(criteria.make, criteria.model)?.years) {
    savedSearchActionsRow.addComponents(new ButtonBuilder().setCustomId('search:any-year')
      .setLabel('Try Any Year').setStyle(ButtonStyle.Secondary));
  }
  if (searchState.vehicles.length === 0 && searchState.yardId !== 'ALL') {
    savedSearchActionsRow.addComponents(new ButtonBuilder().setCustomId('search:all-locations')
      .setLabel('Try All Locations').setStyle(ButtonStyle.Secondary));
  }

  const locationRow = new ActionRowBuilder().addComponents(
    new StringSelectMenuBuilder()
      .setCustomId('search:relocate')
      .setPlaceholder('Run this search in another location')
      .setMinValues(1)
      .setMaxValues(1)
      .addOptions(
        SEARCH_LOCATION_CHOICES.map((option) => ({
          label: option.name,
          value: option.value,
          default: option.value === searchState.location,
        }))
      )
  );

  const rows = [pagingRow, savedSearchActionsRow, locationRow];
  if (searchState.suggestedModels?.length > 0) {
    rows.push(new ActionRowBuilder().addComponents(
      new StringSelectMenuBuilder()
        .setCustomId('search:model')
        .setPlaceholder('Did you mean another model?')
        .addOptions(searchState.suggestedModels.map((model) => ({ label: model, value: model })))
    ));
  }
  if (searchState.groups?.length > 0) {
    rows.push(new ActionRowBuilder().addComponents(
      new StringSelectMenuBuilder().setCustomId('search:group').setPlaceholder('Search a family or generation…')
        .addOptions(searchState.groups.map(({ label, value, description }) => ({ label, value, description })))
    ));
  }
  return rows;
}

function buildSearchViewPayload(searchState, criteria) {
  return {
    content: searchState.validationError ? '' : [
      alertLabel(criteria.make, criteria.model, criteria.yearRange),
      SEARCH_LOCATION_CHOICES.find(c => c.value === searchState.location)?.name || searchState.location,
      { NEW: 'New arrivals', ACTIVE: 'All available', INACTIVE: 'Inactive vehicles' }[criteria.status],
      searchState.vehicles.length ? describeSearchGroup(criteria.make, criteria.model) : '',
    ].filter(Boolean).join(' · '),
    embeds: [buildSearchPage(searchState, criteria)],
    components: buildSearchComponents(searchState, criteria),
    allowedMentions: { parse: [] },
  };
}

module.exports = { buildSearchViewPayload };
