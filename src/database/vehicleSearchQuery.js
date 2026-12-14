const { getSearchGroup, isSearchGroupFilter } = require('./vehicleSearchGroups');
const {
  buildNormalizedSqlExpression, getExactModelToken, getMakeVariations, getModelFamilyMakes, getModelVariations,
  normalizeModelForLooseComparison, parseYardIds, parseYearInput,
} = require('./vehicleSearchNormalization');

const STATUS_CONDITIONS = new Map([
  ['NEW', "vehicle_status = 'NEW'"],
  ['INACTIVE', "vehicle_status = 'INACTIVE'"],
]);

function buildModelFilter(make, model) {
  const exact = getExactModelToken(model);
  if (exact !== null) {
    return { condition: `${buildNormalizedSqlExpression('vehicle_model')} = ?`, params: [exact] };
  }
  if (make === 'JEEP' && model === 'CHEROKEE') {
    return { condition: 'vehicle_model LIKE ? AND vehicle_model NOT LIKE ?', params: ['%CHEROKEE%', '%GRAND CHEROKEE%'] };
  }
  const models = getModelVariations(model, make);
  const normalizedSql = buildNormalizedSqlExpression('vehicle_model');
  const modelConditions = models.map(() => `${normalizedSql} LIKE ?`);
  const params = [...models];
  // With no make selected, retain literal matches and expand each family only within its make.
  if (make === 'ANY') {
    for (const familyMake of getModelFamilyMakes(model)) {
      const familyMakes = getMakeVariations(familyMake);
      const familyModels = getModelVariations(model, familyMake);
      modelConditions.push(`((${familyMakes.map(() => 'vehicle_make LIKE ?').join(' OR ')}) AND (${familyModels.map(() => `${normalizedSql} LIKE ?`).join(' OR ')}))`);
      params.push(...familyMakes, ...familyModels);
    }
  }
  return { condition: `(${modelConditions.join(' OR ')})`, params };
}

function buildVehicleQuery(yardId, make, model, yearInput, status) {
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

  if (model !== 'ANY' && !group) {
    const filter = buildModelFilter(make, model);
    conditions.push(filter.condition);
    params.push(...filter.params);
  }

  const yearData = parseYearInput(yearInput);
  if (yearData.conditions) {
    conditions.push(`(${yearData.conditions})`);
    params.push(...yearData.params);
  }
  const sql = `SELECT * FROM vehicles WHERE ${conditions.join(' AND ')}`;
  return { sql, params, group };
}

function finishVehicleQuery(rows, group) {
  // Opt-in groups filter the make/year/yard/status subset in JS.
  return group
    ? rows.filter((row) => {
      const token = normalizeModelForLooseComparison(row.vehicle_model);
      return group.pattern.test(token) && !group.excluded?.has(token);
    })
    : rows;
}

module.exports = { buildVehicleQuery, finishVehicleQuery };
