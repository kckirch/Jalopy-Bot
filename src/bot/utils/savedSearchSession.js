const { ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder } = require('discord.js');
const { revision } = require('../../database/savedSearchRevision');
const { alertLabel } = require('../../utils/alertLabel');
const { inventoryWebsiteUrl } = require('./inventoryWebsite');
const { YARDS } = require('../../config/yards');
const { convertYardIdToLocation } = require('./locationUtils');
const { describeSearchGroup, splitSearchGroup } = require('../../database/vehicleSearchGroups');
const { buildMatchPages } = require('../../notifications/vehicleNotificationFormatter');

const ALL_YARD_IDS_CANONICAL = Object.freeze(
  YARDS.map((yard) => String(yard.id)).sort()
);
const TREASURE_VALLEY_YARD_IDS_CANONICAL = Object.freeze(
  YARDS.filter((yard) => yard.treasureValleyOrder !== null)
    .map((yard) => String(yard.id))
    .sort()
);
const SINGLE_YARD_LOCATION_BY_ID = Object.freeze(
  Object.fromEntries(YARDS.map((yard) => [String(yard.id), yard.slug]))
);

function normalizeFrequency(frequency) {
  const normalized = String(frequency || 'daily').trim().toLowerCase();
  return normalized === 'paused' ? 'paused' : 'daily';
}

function normalizeYardIds(yardId) {
  if (yardId === null || yardId === undefined) return [];
  const values = Array.isArray(yardId) ? yardId : String(yardId).split(',');
  return [
    ...new Set(
      values.map((id) => String(id).trim()).filter((id) => id !== '')
    ),
  ].sort();
}

function areSameYardIdSets(left, right) {
  return (
    left.length === right.length &&
    left.every((yardId, index) => yardId === right[index])
  );
}

function inferSearchLocation(yardId) {
  if (String(yardId).trim().toUpperCase() === 'ALL') return 'all';
  const normalizedIds = normalizeYardIds(yardId);
  if (areSameYardIdSets(normalizedIds, ALL_YARD_IDS_CANONICAL)) {
    return 'all';
  }
  if (
    areSameYardIdSets(normalizedIds, TREASURE_VALLEY_YARD_IDS_CANONICAL)
  ) {
    return 'treasurevalleyyards';
  }
  if (
    normalizedIds.length === 1 &&
    SINGLE_YARD_LOCATION_BY_ID[normalizedIds[0]]
  ) {
    return SINGLE_YARD_LOCATION_BY_ID[normalizedIds[0]];
  }
  return convertYardIdToLocation(yardId).toLowerCase().replace(/\s+/g, '');
}

function buildSavedSearchComponents(currentIndex, totalCount, currentSearch) {
  const button = (action, label, style = ButtonStyle.Secondary) => new ButtonBuilder()
    .setCustomId(`${action}:${currentIndex}:${currentSearch.id}${action === 'pause' ? ':' + revision(currentSearch) : ''}`)
    .setLabel(label).setStyle(style);
  const paused = normalizeFrequency(currentSearch.frequency) === 'paused';
  const rows = [new ActionRowBuilder().addComponents(
    button('run', 'View matches', ButtonStyle.Primary),
    button('pause', paused ? 'Resume Alerts' : 'Pause Alerts'),
    new ButtonBuilder().setCustomId('test-dm').setLabel('Test DMs').setStyle(ButtonStyle.Secondary),
    button('delete', 'Delete', ButtonStyle.Danger)
  )];
  if (totalCount > 1) rows.push(new ActionRowBuilder().addComponents(
    button('prev', 'Previous alert').setDisabled(currentIndex === 0),
    button('next', 'Next alert').setDisabled(currentIndex === totalCount - 1)
  ));
  return rows;
}

function buildSearchResultsComponents(
  currentPage,
  totalPages,
  currentSearch,
  currentIndex
) {
  const isPaused = normalizeFrequency(currentSearch.frequency) === 'paused';
  const noResults = totalPages === 0;
  return [
    new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId('rprev')
        .setLabel('Previous')
        .setStyle(ButtonStyle.Primary)
        .setDisabled(noResults || currentPage === 0),
      new ButtonBuilder()
        .setCustomId('rnext')
        .setLabel('Next')
        .setStyle(ButtonStyle.Primary)
        .setDisabled(noResults || currentPage >= totalPages - 1),
      new ButtonBuilder()
        .setCustomId(`back:${currentIndex}:${currentSearch.id}`)
        .setLabel('Back To Saved')
        .setStyle(ButtonStyle.Secondary),
      new ButtonBuilder()
        .setCustomId(`delete:${currentIndex}:${currentSearch.id}`)
        .setLabel('Delete')
        .setStyle(ButtonStyle.Danger),
      new ButtonBuilder()
        .setCustomId(`pause:${currentIndex}:${currentSearch.id}:${revision(currentSearch)}`)
        .setLabel(isPaused ? 'Resume Alerts' : 'Pause Alerts')
        .setStyle(ButtonStyle.Secondary)
    ),
  ];
}

function describeAlertDelivery(status) {
  return { NEW: 'New arrivals only', INACTIVE: 'Inactive vehicles only' }[status]
    || 'All available matches, including new arrivals';
}

function buildSavedSearchEmbed(search, currentIndex, totalCount) {
  const paused = normalizeFrequency(search.frequency) === 'paused';
  const location = search.yard_id ? inferSearchLocation(search.yard_id) : '';
  const yard = location === 'all' ? 'All yards' : location === 'treasurevalleyyards'
    ? 'Treasure Valley Yards' : YARDS.find(y => y.slug === location)?.displayName || search.yard_name || 'Unknown yard';
  const groupNote = describeSearchGroup(search.make, search.model);
  const excluded = splitSearchGroup(search.model)?.excluded;
  // The saved filter is capped at 2,000 characters. The description has room for every variant.
  const exceptions = excluded?.length ? `**Excluded models**\n${excluded.join(', ')}` : '';
  const embed = new EmbedBuilder()
    .setColor(paused ? 0x64748b : 0x1abc9c)
    .setAuthor({ name: paused ? 'Saved alert · DMs paused' : 'Saved alert · Daily DM' })
    .setTitle(alertLabel(search.make, search.model, search.year_range).slice(0, 256))
    .setDescription([yard, describeAlertDelivery(search.status), exceptions, groupNote].filter(Boolean).join('\n\n'));
  if (totalCount > 1) embed.setFooter({ text: `Alert ${currentIndex + 1} of ${totalCount}` });
  return embed;
}

class SavedSearchSession {
  #savedSearches;
  #currentIndex;
  #resultsState;

  constructor(initialSavedSearches) {
    this.#savedSearches = [...initialSavedSearches];
    this.#currentIndex = 0;
    this.#resultsState = null;
  }

  #clampIndex(index) {
    return Math.min(
      Math.max(index, 0),
      Math.max(this.#savedSearches.length - 1, 0)
    );
  }

  resolveIndex(rawIndex) {
    const parsedIndex = Number.parseInt(rawIndex, 10);
    const fallbackIndex = Number.isInteger(parsedIndex)
      ? parsedIndex
      : this.#currentIndex;
    return this.#clampIndex(fallbackIndex);
  }

  getSearch(index = this.#currentIndex) {
    return this.#savedSearches[this.#clampIndex(index)];
  }

  showSaved(index = this.#currentIndex) {
    this.#resultsState = null;
    this.#currentIndex = this.#clampIndex(index);
  }

  moveSaved(index, offset) {
    this.showSaved(this.#clampIndex(index) + offset);
  }

  activateResults(index, vehicles, suggestedModels) {
    this.#currentIndex = this.#clampIndex(index);
    const currentSearch = this.getSearch();
    const pages = buildMatchPages(vehicles, currentSearch.status);
    this.#resultsState = {
      searchId: currentSearch.id,
      pages,
      website: inventoryWebsiteUrl({ yardId: currentSearch.yard_id, vehicles }, {
        make: currentSearch.make || 'ANY', model: currentSearch.model || 'ANY',
        yearRange: currentSearch.year_range || 'ANY', status: currentSearch.status || 'ACTIVE',
      }),
      currentPage: 0,
      totalPages: pages.length,
      suggestedModels,
    };
  }

  moveResultsPage(offset) {
    if (!this.#resultsState) return false;
    this.#resultsState.currentPage = Math.min(
      Math.max(this.#resultsState.currentPage + offset, 0),
      Math.max(this.#resultsState.totalPages - 1, 0)
    );
    return true;
  }

  refresh(index, current) {
    this.#savedSearches[index] = current;
    this.showSaved(index);
  }

  remove(index) {
    const removalIndex = this.#clampIndex(index);
    const [removedSearch] = this.#savedSearches.splice(removalIndex, 1);
    if (
      this.#resultsState &&
      this.#resultsState.searchId === removedSearch.id
    ) {
      this.#resultsState = null;
    }
    this.#currentIndex = this.#clampIndex(removalIndex);
    return removedSearch;
  }

  getNextFrequency(index) {
    return normalizeFrequency(this.getSearch(index).frequency) === 'paused'
      ? 'daily'
      : 'paused';
  }

  updateFrequency(index, frequency, updateDate) {
    const search = this.getSearch(index);
    search.frequency = frequency;
    search.update_date = updateDate;
    this.#currentIndex = this.#clampIndex(index);
  }

  buildDeleteConfirmationPayload(index) {
    const search = this.getSearch(index);
    return {
      content: 'Remove this saved alert? This will not remove any inventory. Choose Keep Alert to cancel.',
      embeds: [buildSavedSearchEmbed(search, index, this.#savedSearches.length)],
      components: [new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`confirm-delete:${index}:${search.id}:${revision(search)}`)
          .setLabel('Remove Alert').setStyle(ButtonStyle.Danger),
        new ButtonBuilder().setCustomId(`back:${index}:${search.id}`)
          .setLabel('Keep Alert').setStyle(ButtonStyle.Secondary)
      )],
    };
  }

  buildSavedViewPayload() {
    const currentSearch = this.getSearch();
    return {
      content: '',
      embeds: [
        buildSavedSearchEmbed(
          currentSearch,
          this.#currentIndex,
          this.#savedSearches.length
        ),
      ],
      components: buildSavedSearchComponents(
        this.#currentIndex,
        this.#savedSearches.length,
        currentSearch
      ),
    };
  }

  buildResultsViewPayload() {
    const currentSearch = this.getSearch();
    const card = this.#resultsState.pages.at(this.#resultsState.currentPage);
    return {
      content: card ? [alertLabel(currentSearch.make, currentSearch.model, currentSearch.year_range),
        describeSearchGroup(currentSearch.make, currentSearch.model)].filter(Boolean).join(' · ') : '',
      embeds: [
        card || buildSavedSearchEmbed(currentSearch, this.#currentIndex, this.#savedSearches.length)
          .setAuthor({ name: 'No matches right now' })
          .addFields({ name: 'Your alert is still saved.', value: this.#resultsState.suggestedModels?.length
            ? `Suggested model names: ${this.#resultsState.suggestedModels.slice(0, 8).join(', ')}`
            : 'You can return to your alert to manage it.' })
          .setFooter({ text: '0 matches' }),
      ],
      components: [...buildSearchResultsComponents(
        this.#resultsState.currentPage,
        this.#resultsState.totalPages,
        currentSearch,
        this.#currentIndex
      ), ...(this.#resultsState.website ? [new ActionRowBuilder().addComponents(
        new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('View on website').setURL(this.#resultsState.website)
      )] : [])],
    };
  }

  buildActiveViewPayload() {
    return this.#resultsState
      ? this.buildResultsViewPayload()
      : this.buildSavedViewPayload();
  }

  hasResults() {
    return this.#resultsState !== null;
  }

  isEmpty() {
    return this.#savedSearches.length === 0;
  }
}

module.exports = { SavedSearchSession, describeAlertDelivery };
