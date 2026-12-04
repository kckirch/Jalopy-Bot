function alertLabel(make, model, years) {
  const specific = value => value && value !== 'ANY';
  const vehicle = [make, model].filter(specific).join(' ') || 'All vehicles';
  return specific(years) ? `${vehicle} · ${years}` : vehicle;
}

module.exports = { alertLabel };
