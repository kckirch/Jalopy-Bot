function alertLabel(make, model, years) {
  const specific = value => value && value !== 'ANY';
  const vehicle = [make, String(model || '').replace(/^FAMILY:\s*/i, '').replace(/^EXACT:\s*(.+)$/i, '$1 only')].filter(specific).join(' ') || 'All vehicles';
  return specific(years) ? `${vehicle} · ${years}` : vehicle;
}

module.exports = { alertLabel };
