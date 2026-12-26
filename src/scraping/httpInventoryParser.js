const { parse: parseInventoryHtml } = require('parse5');

// Inventory needs only HTML5 parsing and a few fixed tree queries. Keep
// traversal iterative so deeply nested markup cannot exhaust the call stack.
function* descendants(root) {
  const stack = [];
  function pushChildren(node) {
    const children = node.childNodes || [];
    for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]);
  }
  pushChildren(root);
  while (stack.length) {
    const node = stack.pop();
    yield node;
    pushChildren(node);
  }
}

function attr(node, name) {
  return node.attrs?.find((attribute) => attribute.name === name)?.value;
}

function first(root, matches) {
  for (const node of descendants(root)) {
    if (matches(node)) return node;
  }
  return null;
}

function byId(root, id) {
  return first(root, (node) => attr(node, 'id') === id);
}

function text(node) {
  const parts = [];
  for (const child of descendants(node)) {
    if (child.nodeName === '#text') parts.push(child.value);
  }
  return parts.join('');
}

function normalizeSearchValue(value) {
  const normalized = String(value == null ? '' : value).trim();
  if (!normalized) return '';
  return normalized.toUpperCase() === 'ANY' ? '' : normalized;
}

function findInventoryForm(document) {
  return byId(document, 'searchinventory') || first(document, (node) => node.tagName === 'form');
}

function resolveFormActionUrl(form, inventoryUrl) {
  const inventoryBaseUrl = new URL(inventoryUrl);
  if (inventoryBaseUrl.protocol !== 'http:' && inventoryBaseUrl.protocol !== 'https:') {
    throw new Error('Inventory URL must use HTTP or HTTPS.');
  }

  const action = String(attr(form, 'action') || '').trim();
  const actionUrl = new URL(action || inventoryUrl, inventoryBaseUrl);
  if (
    actionUrl.origin !== inventoryBaseUrl.origin ||
    actionUrl.username ||
    actionUrl.password
  ) {
    throw new Error('Inventory search form action must stay on the configured origin.');
  }
  return actionUrl.toString();
}

function extractHiddenInputs(form) {
  const inputs = [];
  for (const input of descendants(form)) {
    if (input.tagName !== 'input' || attr(input, 'type')?.toLowerCase() !== 'hidden') continue;
    const name = String(attr(input, 'name') || '').trim();
    if (name) inputs.push([name, String(attr(input, 'value') || '')]);
  }
  return Object.fromEntries(inputs);
}

function resolveFieldName(document, form, id) {
  const field = byId(form, id) || byId(document, id);
  if (!field) return id;
  return String(attr(field, 'name') || attr(field, 'id') || id).trim() || id;
}

function resolveFormMeta(document, inventoryUrl, previousMeta = null) {
  const form = findInventoryForm(document);
  if (!form) {
    if (previousMeta) return previousMeta;
    throw new Error('Could not locate inventory search form in HTML response.');
  }

  const method = String(attr(form, 'method') || 'GET').toUpperCase();
  if (method !== 'GET' && method !== 'POST') {
    throw new Error('Inventory search form uses an unsupported method.');
  }

  return {
    method,
    actionUrl: resolveFormActionUrl(form, inventoryUrl),
    hiddenInputs: extractHiddenInputs(form),
    fields: {
      yard: resolveFieldName(document, form, 'yard-id'),
      make: resolveFieldName(document, form, 'car-make'),
      model: resolveFieldName(document, form, 'car-model'),
    },
  };
}

function extractOptionValues(document, id) {
  const field = byId(document, id);
  if (!field) return [];
  const values = [];
  for (const option of descendants(field)) {
    if (option.tagName !== 'option') continue;
    // HTML options without a value use their text (the previous parser did so).
    const value = String(attr(option, 'value') ?? text(option)).trim();
    if (value) values.push(value);
  }
  return values;
}

function isInventoryRow(node) {
  if (node.tagName !== 'tr') return false;
  let inBody = false;
  for (let parent = node.parentNode; parent; parent = parent.parentNode) {
    if (parent.tagName === 'tbody') inBody = true;
    if (inBody && parent.tagName === 'table') return true;
  }
  return false;
}

function extractResultRows(document) {
  const rows = [];
  for (const row of descendants(document)) {
    if (!isInventoryRow(row)) continue;
    const columns = [];
    for (const cell of descendants(row)) {
      if (cell.tagName === 'td') columns.push(cell);
      if (columns.length === 4) break;
    }
    if (columns.length < 4) continue;
    const year = Number.parseInt(text(columns[0]).trim(), 10);
    const make = text(columns[1]).trim();
    const model = text(columns[2]).trim();
    const rowNumber = Number.parseInt(text(columns[3]).trim(), 10);
    if (Number.isNaN(year) || Number.isNaN(rowNumber) || !make || !model) continue;
    rows.push({ year, make, model, rowNumber });
  }
  return rows;
}

function buildSubmissionPayload(
  formMeta,
  { yardId, make, model, hasMultipleLocations }
) {
  const payload = { ...formMeta.hiddenInputs };
  const normalizedMake = normalizeSearchValue(make);
  const normalizedModel = normalizeSearchValue(model);
  if (hasMultipleLocations && yardId != null) {
    payload[formMeta.fields.yard] = String(yardId);
  }
  if (make != null) {
    payload[formMeta.fields.make] = normalizedMake;
  }
  if (model != null) {
    payload[formMeta.fields.model] = normalizedModel;
  }
  return payload;
}

function uniqueNonEmptyStrings(values) {
  const seen = new Set();
  const result = [];
  for (const value of values) {
    const normalized = String(value == null ? '' : value).trim();
    if (!normalized) continue;
    const key = normalized.toUpperCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(normalized);
  }
  return result;
}

module.exports = {
  buildSubmissionPayload,
  extractOptionValues,
  extractResultRows,
  normalizeSearchValue,
  parseInventoryHtml,
  resolveFormMeta,
  uniqueNonEmptyStrings,
};
