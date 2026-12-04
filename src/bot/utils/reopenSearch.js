const { randomUUID } = require('node:crypto');

// Retain only filters (never inventory or interactions). Older links can start a fresh search.
const filters = new Map();
const prefix = 'reopen-search:';
function searchButton(id, label) {
  return { type: 1, components: [{ type: 2, style: 1, custom_id: id, label }] };
}
function rememberSearch(ownerId, location, criteria) {
  if (filters.size >= 1000) filters.delete(filters.keys().next().value);
  const id = prefix + randomUUID();
  filters.set(id, { ownerId, location, criteria: { ...criteria } });
  return searchButton(id, 'Reopen');
}
function isSearchButton(id) {
  return id === 'inventory:start' || id?.startsWith(prefix);
}
function readSearch(id) { return filters.get(id); }
module.exports = { rememberSearch, isSearchButton, readSearch, searchButton };
