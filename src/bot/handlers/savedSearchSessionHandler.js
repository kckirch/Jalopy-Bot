const { revision } = require('../../database/savedSearchRevision');
const { summarizeError } = require('../../utils/errorSummary');
const { managerTarget, manageAlertsRow } = require('../utils/manageAlertsButton');
const {
  SavedSearchSession,
} = require('../utils/savedSearchSession');

const SAVED_SEARCH_SESSION_MS = 2 * 60 * 1000;

async function runSavedSearch(interaction, session, index, dependencies) {
  const currentSearch = session.getSearch(index);
  const vehicles = await dependencies.queryVehicles(
    currentSearch.yard_id,
    currentSearch.make || 'ANY',
    currentSearch.model || 'ANY',
    currentSearch.year_range || 'ANY',
    currentSearch.status || 'ACTIVE'
  );
  const normalizedModel = String(currentSearch.model || 'ANY').toUpperCase();
  const suggestedModels =
    vehicles.length === 0 && normalizedModel !== 'ANY'
      ? await dependencies.getModelSuggestionsForNoResults(
          currentSearch.make || 'ANY',
          normalizedModel,
          currentSearch.yard_id,
          8
        )
      : [];

  session.activateResults(index, vehicles, suggestedModels);
  await interaction.editReply(session.buildResultsViewPayload());
}

const expiredMessage = 'Controls expired. Reopen to view current alerts.';

function reopenView(searchId) {
  return { embeds: [], components: [manageAlertsRow(searchId, 'Reopen')] };
}

async function refreshChangedSearch(interaction, collector, session, index, dependencies) {
  const id = session.getSearch(index).id;
  const rows = await dependencies.getSavedSearches(interaction.user.id);
  const current = rows.find(row => row.id === id);
  if (current) {
    session.refresh(index, current);
    await interaction.editReply({
      ...session.buildSavedViewPayload(),
      content: 'This alert changed. Review its current settings and choose an action again.',
    });
    return;
  }
  session.remove(index);
  const empty = session.isEmpty();
  await interaction.editReply({
    ...(empty ? reopenView() : session.buildSavedViewPayload()),
    content: 'This alert is no longer in your saved alerts.',
  });
  if (empty) collector.stop('all_deleted');
}

async function deleteSearch(interaction, collector, session, index, dependencies) {
  const currentSearch = session.getSearch(index);
  const deleted = await dependencies.deleteSavedSearch(interaction.user.id, currentSearch);
  if (!deleted) return refreshChangedSearch(interaction, collector, session, index, dependencies);
  session.remove(index);

  if (session.isEmpty()) {
    await interaction.editReply({
      content: 'Alert removed. You have no saved alerts left. Use `/search` to create one.',
      ...reopenView(),
    });
    collector.stop('all_deleted');
    return;
  }

  await interaction.editReply({ ...session.buildActiveViewPayload(), content: 'Alert removed.' });
}

async function toggleSearchFrequency(interaction, collector, session, index, dependencies) {
  const currentSearch = session.getSearch(index);
  const nextFrequency = session.getNextFrequency(index);
  const changed = await dependencies.setSavedSearchFrequency(interaction.user.id, currentSearch, nextFrequency);
  if (!changed) return refreshChangedSearch(interaction, collector, session, index, dependencies);
  session.updateFrequency(index, changed.frequency, changed.update_date);
  await interaction.editReply({
    ...session.buildActiveViewPayload(),
    content: nextFrequency === 'paused' ? 'Alerts paused. Your saved filters are unchanged.' : 'Daily alerts resumed.',
  });
}

async function handleSessionAction(
  interaction,
  collector,
  session,
  dependencies,
  action,
  index
) {

  switch (action) {
    case 'next':
      session.moveSaved(index, 1);
      await interaction.editReply(session.buildSavedViewPayload());
      return;
    case 'prev':
      session.moveSaved(index, -1);
      await interaction.editReply(session.buildSavedViewPayload());
      return;
    case 'run':
      await runSavedSearch(interaction, session, index, dependencies);
      return;
    case 'rnext':
    case 'rprev':
      if (!session.hasResults()) {
        await interaction.followUp({
          content: 'No search results are currently active.',
          ephemeral: true,
        });
        return;
      }
      session.moveResultsPage(action === 'rnext' ? 1 : -1);
      await interaction.editReply(session.buildResultsViewPayload());
      return;
    case 'back':
      session.showSaved(index);
      await interaction.editReply(session.buildSavedViewPayload());
      return;
    case 'delete':
      await interaction.editReply(session.buildDeleteConfirmationPayload(index));
      return;
    case 'confirm-delete':
      await deleteSearch(
        interaction,
        collector,
        session,
        index,
        dependencies
      );
      return;
    case 'pause':
      await toggleSearchFrequency(interaction, collector, session, index, dependencies);
      return;
    case 'test-dm':
      try {
        await interaction.user.send('JalopyBot DM test: messages can reach you right now. Your saved alerts and their settings have not changed.');
      } catch (error) {
        console.error('Saved alert DM test failed:', summarizeError(error));
        await interaction.followUp({ content: 'I could not send the test DM. Allow direct messages from server members and check that Jalopy Bot is not blocked, then try again. Your saved alerts are unchanged.', ephemeral: true });
        return;
      }
      await interaction.followUp({ content: 'Test DM sent. This checks delivery right now; it does not change your alerts.', ephemeral: true });
      return;
    default:
      await interaction.followUp({ content: 'Unknown action.', ephemeral: true });
  }
}

function isCurrentAction(session, index, action, rawIndex, searchId, version) {
  const current = session.getSearch(index);
  if (!current || (rawIndex !== undefined && String(current.id) !== searchId)) return false;
  return !['pause', 'confirm-delete'].includes(action) || version === revision(current);
}

async function startSavedSearchSession(interaction, savedSearches, dependencies) {
  const session = new SavedSearchSession(savedSearches);
  const target = managerTarget(interaction.customId);
  if (target) {
    const index = savedSearches.findIndex(search => String(search.id) === target);
    if (index < 0) {
      await interaction.editReply({ content: 'This alert is no longer in your saved alerts.', components: [manageAlertsRow()] });
      return;
    }
    session.showSaved(index);
  }
  await interaction.editReply(session.buildSavedViewPayload());

  const replyMessage = await interaction.fetchReply();
  const collector = replyMessage.createMessageComponentCollector({
    filter: (componentInteraction) =>
      componentInteraction.user.id === interaction.user.id,
    time: SAVED_SEARCH_SESSION_MS,
  });

  let busy = false;
  let expired = false;
  async function clearExpiredControls() {
    try {
      await interaction.editReply({
        content: expiredMessage,
        ...reopenView(session.getSearch()?.id),
      });
    } catch (error) {
      console.error('Unable to disable saved-search carousel buttons:', summarizeError(error));
    }
  }
  let pendingDeleteId = null;
  collector.on('collect', async (componentInteraction) => {
    const ended = expired || session.isEmpty();
    if (ended || busy) {
      const content = ended ? expiredMessage : 'Still processing your previous action. Please wait a moment.';
      await componentInteraction.reply({ content, ephemeral: true })
        .catch((error) => console.error('Unable to reply to repeated saved-search action:', summarizeError(error)));
      return;
    }
    busy = true;
    try {
      await componentInteraction.deferUpdate();
      const [action, rawIndex, searchId, version] = String(componentInteraction.customId || '').split(':');
      const index = session.resolveIndex(rawIndex);
      if (!isCurrentAction(session, index, action, rawIndex, searchId, version)) {
        await componentInteraction.followUp({ content: 'This alert view has changed. Reopen `/savedsearch` before making changes.', ephemeral: true });
        return;
      }
      if (action === 'confirm-delete' && pendingDeleteId !== searchId) {
        await componentInteraction.followUp({ content: 'Removal was cancelled or has expired. Select Delete again to confirm this alert.', ephemeral: true });
        return;
      }
      pendingDeleteId = action === 'delete' ? searchId : null;
      await handleSessionAction(
        componentInteraction,
        collector,
        session,
        dependencies,
        action,
        index
      );
    } catch (error) {
      console.error('Saved search interaction failed:', summarizeError(error));
      const reply = componentInteraction.deferred || componentInteraction.replied ? 'followUp' : 'reply';
      await componentInteraction[reply]({
        content: 'Unable to confirm that action. Reopen `/savedsearch` to check its current state before trying again.',
        ephemeral: true,
      }).catch((replyError) => console.error('Unable to report saved-search interaction failure:', summarizeError(replyError)));
    } finally {
      busy = false;
      if (expired) await clearExpiredControls();
    }
  });

  collector.on('end', async (_collected, reason) => {
    if (reason === 'all_deleted') return;
    expired = true;
    if (!busy) await clearExpiredControls();
  });

  return collector;
}

module.exports = { startSavedSearchSession };
