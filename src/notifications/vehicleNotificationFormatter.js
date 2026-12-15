const crypto = require('node:crypto');
const { EmbedBuilder } = require('discord.js');

const { alertLabel } = require('../utils/alertLabel');
const { yardEmbedStyle } = require('../config/yards');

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

function lineGap(previous, vehicle, sessionID) {
  return sessionID && previous.vehicle_make === vehicle.vehicle_make ? '\n' : '\n\n';
}

function yardName(vehicle) {
  return vehicle.yard_name || 'Unknown yard';
}

function isArrival(vehicle) {
  return vehicle.vehicle_status === 'NEW';
}

// Measure once to respect both Discord limits. Keep only the sorted rows and
// page offsets in a session, never the text or embed for an unvisited page.
function planYardPages(rows, separateArrivals, sessionID) {
  const starts = [];
  let length = 0;
  for (const [index, row] of rows.entries()) {
    const previous = rows[index - 1];
    const size = dailyLine(row, sessionID).length;
    const gap = previous ? lineGap(previous, row, sessionID).length : 0;
    if (!previous || yardName(previous) !== yardName(row) ||
        (separateArrivals && isArrival(previous) !== isArrival(row)) ||
        index - starts.at(-1) === 25 || length + gap + size > 4096) {
      starts.push(index);
      length = size;
    } else {
      length += gap + size;
    }
  }

  function render(index) {
    const start = starts[index];
    if (start === undefined) return;
    const first = rows[start];
    const end = starts[index + 1] ?? rows.length;
    let text = dailyLine(first, sessionID);
    for (let i = start + 1; i < end; i++) {
      text += lineGap(rows[i - 1], rows[i], sessionID) + dailyLine(rows[i], sessionID);
    }
    const { name, color } = yardEmbedStyle(yardName(first));
    const card = new EmbedBuilder().setTitle(name).setColor(color).setDescription(text);
    if (separateArrivals) card.setAuthor({ name: isArrival(first) ? 'New arrivals' : 'Still available' });
    return card;
  }

  return { length: starts.length, render };
}

function buildSavedSearchTitle(search) {
  return `${alertLabel(search.make, search.model, search.year_range)} · ${search.yard_name} · ${{ ACTIVE: "Available vehicles", NEW: "New arrivals", INACTIVE: "Inactive vehicles" }[search.status || "ACTIVE"] || search.status}`;
}

function planMatches(vehicles, status) {
  const separateArrivals = status === 'ACTIVE';
  const sorted = [...vehicles].sort((a, b) =>
    (separateArrivals && Number(isArrival(b)) - Number(isArrival(a))) ||
    String(a.yard_name ?? '').localeCompare(String(b.yard_name ?? '')) ||
    String(b.first_seen ?? '').replace('T', ' ').localeCompare(String(a.first_seen ?? '').replace('T', ' ')) ||
    getDailyVehicleSortKey(a).localeCompare(getDailyVehicleSortKey(b))
  );
  return planYardPages(sorted, separateArrivals);
}

function buildVehicleEmbeds(vehicles, title, status) {
  const pages = planMatches(vehicles, status);
  return Array.from(pages, (_, i) => pages.render(i).setFooter({ text: `${title} · ${i + 1}/${pages.length}` }));
}

function buildMatchPages(vehicles, status) {
  const pages = planMatches(vehicles, status || 'ACTIVE');
  return {
    length: pages.length,
    at: (i) => pages.render(i)?.setFooter({ text: `Page ${i + 1} of ${pages.length}` }),
  };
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
    const pages = planYardPages(sortedVehicles, false, sessionID);
    return applyDailyFooters(Array.from(pages, (_, i) => pages.render(i)), sessionID);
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
