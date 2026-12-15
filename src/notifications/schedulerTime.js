const DEFAULT_SCHEDULER_TIMEZONE = 'Etc/GMT+7';

function resolveSchedulerTimezone(env = process.env) {
  const configured = String(env.SCHEDULER_TIMEZONE || '').trim();
  return configured || DEFAULT_SCHEDULER_TIMEZONE;
}

function getSchedulerContext(date, timeZone = resolveSchedulerTimezone()) {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  const parts = Object.fromEntries(
    formatter
      .formatToParts(date)
      .filter((part) => part.type !== 'literal')
      .map((part) => [part.type, part.value])
  );

  return {
    sessionID: `${parts.year}${parts.month}${parts.day}`,
    minuteOfDay: Number(parts.hour) * 60 + Number(parts.minute),
  };
}

module.exports = { DEFAULT_SCHEDULER_TIMEZONE, getSchedulerContext, resolveSchedulerTimezone };
