const { splitSearchGroup } = require('../database/vehicleSearchGroups');

function modelLabel(model) {
  const parsed = splitSearchGroup(model);
  if (parsed?.base.startsWith('FAMILY: ')) {
    const family = parsed.base.slice('FAMILY: '.length).replace(/ FAMILY$/, '') + ' family';
    return parsed.excluded.length ? `${family} (${parsed.excluded.length} excluded)` : family;
  }
  return String(model || '').replace(/^EXACT:\s*(.+)$/i, '$1 only');
}

function alertLabel(make, model, years) {
  const specific = value => value && value !== 'ANY';
  const label = modelLabel(model).replace(/\bSERIES\b/g, 'Series');
  const vehicle = [make, label].filter(specific).join(' ') || 'All vehicles';
  return specific(years) ? `${vehicle} · ${years}` : vehicle;
}

module.exports = { alertLabel };
