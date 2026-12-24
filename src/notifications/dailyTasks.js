const { client } = require('../bot/utils/client');
const { getAllSavedSearches } = require('../database/savedSearchManager');
const { queryVehicles } = require('../database/vehicleQueryManager');
const { getSessionID } = require('../utils/sessionId');
const { summarizeError } = require('../utils/errorSummary');
const { alertLabel } = require('../utils/alertLabel');
const { inventoryWebsiteUrl } = require('../bot/utils/inventoryWebsite');
const {
  sendChannelNotification,
  sendUserNotification,
} = require('./notificationDelivery');
const {
  buildDailyVehicleEmbeds,
  buildSavedSearchTitle,
  buildVehicleEmbeds,
  getDailyNotificationFooterPrefix,
} = require('./vehicleNotificationFormatter');

const DISCORD_SNOWFLAKE_PATTERN = /^\d{17,20}$/;

function getNewVehiclesChannelId() {
  const channelId = String(process.env.NEW_VEHICLES_CHANNEL_ID || '').trim();
  if (!DISCORD_SNOWFLAKE_PATTERN.test(channelId)) {
    throw new Error(
      'NEW_VEHICLES_CHANNEL_ID must be configured with a valid Discord channel ID.'
    );
  }
  return channelId;
}

async function processSavedSearch(search, summary, sessionID, tracker) {
  const frequency = String(search.frequency || 'daily').trim().toLowerCase();
  if (frequency === 'paused') {
    summary.pausedSavedSearches += 1;
    return;
  }

  summary.processedSavedSearches += 1;
  if (await tracker?.sent(search.id)) return;
  const criteria = {
    make: search.make || 'ANY', model: search.model || 'ANY',
    yearRange: search.year_range || 'ANY', status: search.status || 'ACTIVE',
  };
  const results = await queryVehicles(
    search.yard_id, criteria.make, criteria.model, criteria.yearRange, criteria.status,
    criteria.status === 'NEW' ? sessionID : undefined
  );
  if (results.length > 0) {
    const embeds = buildVehicleEmbeds(results, buildSavedSearchTitle(search), criteria.status);
    const label = alertLabel(search.make, search.model, search.year_range);
    const kind = search.status === 'NEW' ? 'New arrival' : 'Alert match';
    const websiteUrl = inventoryWebsiteUrl({ yardId: search.yard_id, vehicles: results }, criteria);
    const sent = await sendUserNotification(
      client, search.user_id, embeds, `${kind}: ${label}`, search.id, websiteUrl, tracker
    );
    if (sent.messagesSent) summary.savedSearchNotificationsSent += 1;
  }
}

async function processDailySavedSearches({ sessionID = getSessionID(), tracker } = {}) {
  const channelSummary = await notifyNewVehicles({ sessionID, tracker });
  const summary = {
    ...channelSummary,
    processedSavedSearches: 0,
    pausedSavedSearches: 0,
    savedSearchNotificationsSent: 0,
    savedSearchFailures: 0,
  };
  const savedSearches = await getAllSavedSearches();

  for (const search of savedSearches) {
    try {
      await processSavedSearch(search, summary, sessionID, tracker);
    } catch (error) {
      summary.savedSearchFailures += 1;
      console.error('Error processing saved search:', summarizeError(error));
    }
  }

  if (tracker) summary.unresolvedDeliveries = await tracker.unresolvedCount();
  return summary;
}

async function notifyNewVehicles({ sessionID = getSessionID(), tracker } = {}) {
  const channelId = getNewVehiclesChannelId();
  const newVehicles = await queryVehicles('ALL', 'ANY', 'ANY', 'ANY', 'NEW', sessionID);
  const embeds = buildDailyVehicleEmbeds(newVehicles, sessionID);
  const count = newVehicles.length;
  const headline = count === 0
    ? 'Jalopy daily inventory update: No new vehicles today.'
    : `Jalopy daily inventory update: ${count} new vehicle${count === 1 ? '' : 's'} found.`;
  const delivery = await sendChannelNotification(client, channelId, embeds, {
    tracker,
    headline,
    dedupeFooterPrefix: getDailyNotificationFooterPrefix(sessionID),
    websiteUrl: 'https://www.jalopybot.com/inventory?status=NEW',
  });

  return {
    newVehicleCount: newVehicles.length,
    channelEmbedsSent: delivery.embedsSent,
    channelEmbedsSkipped: delivery.skippedEmbeds,
    channelMessagesSent: delivery.messagesSent,
  };
}

module.exports = {
  processDailySavedSearches,
  notifyNewVehicles,
};
