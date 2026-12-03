const crypto = require('node:crypto');
const { EmbedBuilder } = require('discord.js');

const MAX_EMBED_FIELDS = 25;
const { YARDS } = require('../config/yards');
const colors = { BOISE: 0x3498db, CALDWELL: 0x1abc9c, GARDENCITY: 0xe67e22,
  NAMPA: 0x9b59b6, TRUSTYPICKAPART: 0xf1c40f, TWINFALLS: 0x5865f2 };

function dailyLine(vehicle, sessionID) {
  const make = String(vehicle.vehicle_make);
  const label = make.length <= 3 ? make : make.toLowerCase().replace(/\b\w/g, c => c.toUpperCase());
  const lines = [`• \`${vehicle.vehicle_year}\` **${label}** *${vehicle.vehicle_model}* · \`Row ${vehicle.row_number}\``];
  for (const [key, caption] of [['first_seen', 'First seen'], ['last_updated', 'Updated']]) {
    const day = String(vehicle[key] || '').slice(0, 10);
    if (day && day.replaceAll('-', '') !== sessionID) lines.push(`${caption}: ${day}`);
  }
  if (vehicle.notes) lines.push(`Notes: ${vehicle.notes}`);
  return lines.join('\n');
}

function yardCards(vehicles, sessionID) {
  const cards = [];
  let card, previousMake, previousYard, count;
  for (const vehicle of vehicles) {
    const yard = vehicle.yard_name || 'Unknown yard';
    const line = dailyLine(vehicle, sessionID);
    const gap = previousMake === vehicle.vehicle_make ? '\n' : '\n\n';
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
  return `Daily Search Results for ${search.make} ${search.model} (${search.year_range}) at ${search.yard_name} with ${search.status} status`;
}

function formatVehicleDate(value) {
  return new Date(value).toLocaleDateString('en-US', {
    year: 'numeric',
    month: 'long',
    day: 'numeric',
  });
}

function buildVehicleField(vehicle) {
  const firstSeenFormatted = formatVehicleDate(vehicle.first_seen);
  const lastUpdatedFormatted = formatVehicleDate(vehicle.last_updated);
  let value =
    `Yard: ${vehicle.yard_name}, Row: ${vehicle.row_number}\n` +
    `First Seen: ${firstSeenFormatted}\n` +
    `Last Updated: ${lastUpdatedFormatted}`;

  if (vehicle.notes) {
    value += `\nNotes: ${vehicle.notes}`;
  }

  return {
    name: `${vehicle.vehicle_make} ${vehicle.vehicle_model} (${vehicle.vehicle_year})`,
    value,
    inline: false,
  };
}

function buildVehicleEmbeds(vehicles, title) {
  const embeds = [];

  for (let index = 0; index < vehicles.length; index += MAX_EMBED_FIELDS) {
    const embed = new EmbedBuilder()
      .setTitle(title)
      .setDescription(`Results found: ${vehicles.length}`)
      .setColor(0x0099ff)
      .setTimestamp();

    vehicles
      .slice(index, index + MAX_EMBED_FIELDS)
      .forEach((vehicle) => embed.addFields(buildVehicleField(vehicle)));
    embeds.push(embed);
  }

  return embeds;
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
  buildDailyVehicleEmbeds,
  buildSavedSearchTitle,
  buildVehicleEmbeds,
  getDailyNotificationFooterPrefix,
};
