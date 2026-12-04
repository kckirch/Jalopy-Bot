const { YARDS } = require('../../config/yards');
const { normalizeModelForLooseComparison } = require('../../database/vehicleSearchNormalization');

function inventoryWebsiteUrl({ yardId, vehicles }, criteria) {
  if (!vehicles.length) return null;
  const url = new URL('https://www.jalopybot.com/inventory');
  if (yardId !== 'ALL') {
    const ids = String(yardId).split(',').map(id => Number(id.trim()));
    for (const id of ids) {
      const yard = YARDS.find(y => y.id === id);
      if (!yard) return null;
      url.searchParams.append('yard', yard.databaseName);
    }
  }
  // The website takes exact tokens; Discord also matches aliases, substrings and families.
  for (const [key, values] of [
    ['make', criteria.make === 'ANY' ? [] : vehicles.map(v => v.vehicle_make)],
    ['model', criteria.model === 'ANY' ? [] : vehicles.map(v => normalizeModelForLooseComparison(v.vehicle_model))],
  ]) {
    for (const value of [...new Set(values)].sort()) {
      if (!value || value.includes(',')) return null;
      url.searchParams.append(key, value);
    }
  }
  if (criteria.yearRange !== 'ANY') url.searchParams.set('year', criteria.yearRange);
  if (criteria.status !== 'ACTIVE') url.searchParams.set('status', criteria.status);
  return url.href.length <= 512 ? url.href : null;
}

module.exports = { inventoryWebsiteUrl };
