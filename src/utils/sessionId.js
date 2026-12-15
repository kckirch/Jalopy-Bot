const { getSchedulerContext } = require('../notifications/schedulerTime');

function getSessionID(now = new Date(), timezone) {
  return getSchedulerContext(now, timezone).sessionID;
}

module.exports = {
  getSessionID,
};
