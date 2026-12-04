const { YARDS } = require('../../config/yards');
const { getSearchGroup } = require('../../database/vehicleSearchGroups');
const { normalizeModelForLooseComparison } = require('../../database/vehicleSearchNormalization');

function websiteYears({ make, model, yearRange }) {
  const window = getSearchGroup(make, model)?.years;
  if (!window) return yearRange;
  if (yearRange === 'ANY') return window.join('-');
  return yearRange.split(',').flatMap(part => {
    const [first, last = first] = part.trim().split('-').map(Number);
    const start = Math.max(first, window[0]), end = Math.min(last, window[1]);
    return start > end ? [] : [start === end ? String(start) : `${start}-${end}`];
  }).join(',');
}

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
  const year = websiteYears(criteria);
  if (!year) return null;
  if (year !== 'ANY') url.searchParams.set('year', year);
  if (criteria.status !== 'ACTIVE') url.searchParams.set('status', criteria.status);
  return url.href.length <= 512 ? url.href : null;
}

module.exports = { inventoryWebsiteUrl };
