const crypto = require('node:crypto');
const { EmbedBuilder } = require('discord.js');

const { alertLabel } = require('../utils/alertLabel');
const { YARDS } = require('../config/yards');
const colors = { BOISE: 0x3498db, CALDWELL: 0x1abc9c, GARDENCITY: 0xe67e22,
  NAMPA: 0x9b59b6, TRUSTYPICKAPART: 0xf1c40f, TWINFALLS: 0x5865f2 };

function vehicleHeading(vehicle) {
  const make = String(vehicle.vehicle_make);
  const label = make.length <= 3 ? make : make.toLowerCase().replace(/\b\w/g, c => c.toUpperCase());
  const row = String(vehicle.row_number ?? '').trim();
  return `• \`${vehicle.vehicle_year}\` **${label}** *${vehicle.vehicle_model}*` + (row ? ` · \`Row ${row}\`` : '');
}

function dailyLine(vehicle, sessionID) {
  const lines = [vehicleHeading(vehicle)];
  const dates = [];
  const latest = sessionID ? ['last_updated', 'Updated'] : ['last_seen', 'Last seen on yard website'];
  for (const [key, caption] of [['first_seen', 'First seen'], latest]) {
    const day = String(vehicle[key] || '').slice(0, 10);
    if (!day) continue;
    if (sessionID) {
      if (day.replaceAll('-', '') !== sessionID) lines.push(`${caption}: ${day}`);
    } else if (key === 'first_seen' || vehicle.vehicle_status === 'INACTIVE') {
      const utc = String(vehicle[key]).replace(/^(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d)$/, '$1T$2Z');
      const seconds = Math.floor(Date.parse(utc) / 1000);
      if (Number.isFinite(seconds)) dates.push(key === 'first_seen'
        ? `First seen <t:${seconds}:d>` + (vehicle.vehicle_status === 'NEW' ? '' : ` (<t:${seconds}:R>)`)
        : `${caption} <t:${seconds}:R>`);
    }
  }
  for (const date of dates) lines.push(`*${date}*`);
  if (vehicle.notes) lines.push(`Notes: ${vehicle.notes}`);
  return lines.join('\n');
}

function yardCards(vehicles, sessionID) {
  const cards = [];
  let card, previousMake, previousYard, count;
  for (const vehicle of vehicles) {
    const yard = vehicle.yard_name || 'Unknown yard';
    const line = dailyLine(vehicle, sessionID);
    const gap = sessionID && previousMake === vehicle.vehicle_make ? '\n' : '\n\n';
    if (yard !== previousYard || count === 25 || card.data.description.length + gap.length + line.length > 4096) {
      const title = YARDS.find(y => y.databaseName === yard)?.displayName || yard;
      card = new EmbedBuilder().setTitle(title).setColor(colors[yard] || 0x0099ff).setDescription(line);
      cards.push(card);
      count = 0;
    } else {
      card.setDescription(card.data.description + gap + line);
    }
    count++;
    previousYard = yard;
    previousMake = vehicle.vehicle_make;
  }
  return cards;
}

function buildSavedSearchTitle(search) {
  return `${alertLabel(search.make, search.model, search.year_range)} · ${search.yard_name} · ${{ ACTIVE: "Available vehicles", NEW: "New arrivals", INACTIVE: "Inactive vehicles" }[search.status || "ACTIVE"] || search.status}`;
}

function buildVehicleEmbeds(vehicles, title, status) {
  const sorted = [...vehicles].sort((a, b) =>
    String(a.yard_name ?? '').localeCompare(String(b.yard_name ?? '')) ||
    String(b.first_seen ?? '').replace('T', ' ').localeCompare(String(a.first_seen ?? '').replace('T', ' ')) ||
    getDailyVehicleSortKey(a).localeCompare(getDailyVehicleSortKey(b))
  );
  const cards = status === 'ACTIVE'
    ? ['New arrivals', 'Still available'].flatMap((name, index) =>
      yardCards(sorted.filter(v => (v.vehicle_status === 'NEW') === (index === 0)))
        .map(card => card.setAuthor({ name })))
    : yardCards(sorted);
  return cards.map((card, i) => card.setFooter({ text: `${title} · ${i + 1}/${cards.length}` }));
}

function buildMatchPages(vehicles, status) {
  const cards = buildVehicleEmbeds(vehicles, '', status || 'ACTIVE');
  return cards.map((card, i) => card.setFooter({ text: `Page ${i + 1} of ${cards.length}` }));
}

function getDailyNotificationFooterPrefix(sessionID) {
  return `Daily inventory ${sessionID}`;
}

function applyDailyFooters(embeds, sessionID) {
  const footerPrefix = getDailyNotificationFooterPrefix(sessionID);
  return embeds.map((embed, index) => {
    const fields = [embed.data.title, embed.data.description];
    const contentId = crypto
      .createHash('sha256')
      .update(JSON.stringify(fields))
      .digest('hex')
      .slice(0, 12);
    return embed.setFooter({
      text: `${footerPrefix} • part ${index + 1} of ${embeds.length} • ${contentId}`,
    });
  });
}

function getDailyVehicleSortKey(vehicle) {
  return [
    vehicle.yard_name,
    vehicle.vehicle_make,
    vehicle.vehicle_model,
    vehicle.vehicle_year,
    vehicle.row_number,
    vehicle.id,
  ].map((value) => String(value ?? '')).join('|');
}

function buildDailyVehicleEmbeds(vehicles, sessionID) {
  if (vehicles.length > 0) {
    const sortedVehicles = [...vehicles].sort((left, right) =>
      getDailyVehicleSortKey(left).localeCompare(getDailyVehicleSortKey(right))
    );
    return applyDailyFooters(
      yardCards(sortedVehicles, sessionID),
      sessionID
    );
  }

  return [
    new EmbedBuilder()
      .setTitle('Daily Inventory Update')
      .setDescription(
        'The inventory scrape completed successfully. No new vehicles were added today.'
      )
      .setColor(0x0099ff)
      .setTimestamp()
      .setFooter({
        text: `${getDailyNotificationFooterPrefix(sessionID)} • part 1 of 1`,
      }),
  ];
}

module.exports = {
  buildMatchPages,
  buildDailyVehicleEmbeds,
  buildSavedSearchTitle,
  buildVehicleEmbeds,
  getDailyNotificationFooterPrefix,
};
