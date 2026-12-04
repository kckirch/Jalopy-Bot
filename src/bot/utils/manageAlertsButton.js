const manageAlertsId = 'alerts:open-manager';
function manageAlertsRow(searchId, label = 'Manage my alerts') {
  const custom_id = searchId == null ? manageAlertsId : `${manageAlertsId}:${searchId}`;
  return { type: 1, components: [{ type: 2, style: 2, custom_id, label }] };
}

function managerTarget(customId) {
  return /^alerts:open-manager:(\d+)$/.exec(customId)?.[1];
}

module.exports = { manageAlertsId, manageAlertsRow, managerTarget };
