const IDS = /^\d{17,20}$/;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const prefix = 'yard-photo-review:';
const decisions = ['approve', 'reject'];
const finalStatuses = new Set(['approved', 'rejected']);

function reviewKey(env, apiKey = env.INVENTORY_API_KEY) {
  const value = env.YARD_PHOTO_BETA_DISCORD_REVIEW_KEY;
  return typeof value === 'string' && value.length >= 32 &&
    ![env.TOKEN, env.YARD_PHOTO_BETA_KEY, env.YARD_PHOTO_BETA_SUBMISSION_KEY, apiKey].includes(value)
    ? value : undefined;
}

function decisionButton(id, decision) {
  return {
    type: 2,
    style: decision === 'approve' ? 3 : 4,
    custom_id: prefix + decision + ':' + id,
    label: decision === 'approve' ? 'Accept' : 'Reject',
  };
}

module.exports = { IDS, UUID, prefix, decisions, finalStatuses, reviewKey, decisionButton };
