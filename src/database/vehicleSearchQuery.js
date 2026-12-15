const { getSearchGroup, isSearchGroupFilter } = require('./vehicleSearchGroups');
const {
  getExactModelToken, getMakeVariations, getModelFamilyMakes, getModelVariations,
  normalizeModelForLooseComparison, parseYardIds, parseYearInput,
} = require('./vehicleSearchNormalization');

const STATUS_CONDITIONS = new Map([
  ['NEW', "vehicle_status = 'NEW'"],
  ['INACTIVE', "vehicle_status = 'INACTIVE'"],
]);

function buildModelFilter(make, model) {
  const exact = getExactModelToken(model);
  if (exact !== null) return { tokens: [exact], matches: (key) => key === exact };
  const tokens = getModelVariations(model, make);
  if (make === 'JEEP' && tokens[0] === 'CHEROKEE') {
    return { tokens, matches: (key) => key.includes('CHEROKEE') && !key.includes('GRANDCHEROKEE') };
  }
  // When no make is specified, a family shortcut only expands within its own make.
  const families = (make === 'ANY' ? getModelFamilyMakes(model) : []).map((family) => ({
    makes: getMakeVariations(family).map(normalizeModelForLooseComparison),
    variants: getModelVariations(model, family),
  }));
  return {
    tokens: [...tokens, ...families.flatMap(({ variants }) => variants)],
    matches(key, row) {
      if (tokens.some((token) => key.includes(token))) return true;
      if (!families.length) return false;
      const listedMake = normalizeModelForLooseComparison(row.vehicle_make);
      return families.some(({ makes, variants }) =>
        makes.some((alias) => listedMake.includes(alias)) && variants.some((token) => key.includes(token)));
    },
  };
}

// Limit candidate rows in SQLite without guessing which punctuation appears between
// letters. Both SQLite drivers then compare complete keys using the same JS function.
function candidateFilter(tokens) {
  const patterns = [...new Set(tokens.map((token) => `%${token.slice(0, 3).split('').join('%')}%`))];
  const terms = patterns.map(() => 'vehicle_model LIKE ?');
  // Non-ASCII case conversions can expand to several letters.
  terms.push("vehicle_model GLOB '*[^ -~]*'");
  return { condition: `(${terms.join(' OR ')})`, params: patterns };
}

function buildVehicleQuery(yardId, make, model, yearInput, status, sessionID) {
  make = String(make || 'ANY').trim().toUpperCase();
  model = String(model || 'ANY').trim().toUpperCase();
  const group = getSearchGroup(make, model);
  // Unknown/cross-make group tokens must never fall back to an unrestricted query.
  if (isSearchGroupFilter(model) && !group) return null;
  const yardIds = parseYardIds(yardId);
  const params = [];
  const conditions = [STATUS_CONDITIONS.get(status) || "vehicle_status != 'INACTIVE'"];

  if (Array.isArray(yardIds) && yardIds.length > 0) {
    conditions.push(`yard_id IN (${yardIds.map(() => '?').join(', ')})`);
    params.push(...yardIds);
  }

  if (make !== 'ANY') {
    const makes = getMakeVariations(make);
    conditions.push(`(${makes.map(() => 'vehicle_make LIKE ?').join(' OR ')})`);
    params.push(...makes);
  }

  if (group?.years) {
    conditions.push('vehicle_year BETWEEN ? AND ?');
    params.push(...group.years);
  }

  const selection = model !== 'ANY' && !group ? buildModelFilter(make, model) : null;
  if (selection) {
    const filter = candidateFilter(selection.tokens);
    conditions.push(filter.condition);
    params.push(...filter.params);
  }

  const yearData = parseYearInput(yearInput);
  if (yearData.conditions) {
    conditions.push(`(${yearData.conditions})`);
    params.push(...yearData.params);
  }
  if (sessionID) {
    conditions.push(`session_id = ? AND EXISTS (
      SELECT 1 FROM inventory_refreshes r
      WHERE r.session_id = vehicles.session_id AND r.yard_id = vehicles.yard_id
        AND r.refresh_id = vehicles.refresh_id
    )`);
    params.push(sessionID);
  }
  // Keep search and preview order independent of the index chosen by SQLite.
  const sql = `SELECT * FROM vehicles WHERE ${conditions.join(' AND ')} ORDER BY id`;
  return { sql, params, group, selection };
}

function finishVehicleQuery(rows, { group, selection }) {
  if (!group && !selection) return rows;
  return rows.filter((row) => {
    const key = normalizeModelForLooseComparison(row.vehicle_model);
    return group ? group.pattern.test(key) && !group.excluded?.has(key) : selection.matches(key, row);
  });
}

module.exports = { buildVehicleQuery, finishVehicleQuery };
