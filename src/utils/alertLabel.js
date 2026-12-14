const { splitSearchGroup } = require('../database/vehicleSearchGroups');

function alertLabel(make, model, years) {
  const specific = value => value && value !== 'ANY';
  const family = splitSearchGroup(model);
  const label = family?.excluded.length
    ? `${family.base} (${family.excluded.length} excluded)`
    : String(model || '').replace(/^EXACT:\s*(.+)$/i, '$1 only');
  const vehicle = [make, label].filter(specific).join(' ') || 'All vehicles';
  return specific(years) ? `${vehicle} · ${years}` : vehicle;
}

module.exports = { alertLabel };
