const test = require('node:test');
const assert = require('node:assert/strict');
const { captureConsole, joinedConsoleText } = require('../test-support/consoleCapture');
const {
  getExactModelToken,
  getMakeVariations,
  getModelVariations,
  normalizeModelForLooseComparison,
  parseYardIds,
  parseYearInput,
  scoreModelSuggestion,
} = require('../src/database/vehicleSearchNormalization');

test('exact criteria and listing names share a punctuation-insensitive key', () => {
  assert.equal(normalizeModelForLooseComparison(' RX-7 / sport '), 'RX7SPORT');
  for (const name of ["Civic (Hybrid)", "Civic.hybrid", "CIVIC_hYbRiD", "Civic—Hybrid",
    "CIVIC [HYBRID]", "Civic / Hybrid", "Civic&Hybrid", "CIVIC'HYBRID"]) {
    assert.equal(normalizeModelForLooseComparison(name), 'CIVICHYBRID');
    assert.equal(getExactModelToken(`exact: ${name}`), 'CIVICHYBRID');
  }
});

test('year parsing preserves valid ranges and individual years', () => {
  assert.deepEqual(parseYearInput('2004-2005, 2010'), {
    conditions: 'vehicle_year BETWEEN ? AND ? OR vehicle_year = ?',
    params: [2004, 2005, 2010],
  });
  assert.deepEqual(parseYearInput(''), { conditions: '', params: [] });
  assert.deepEqual(parseYearInput('Any'), { conditions: '', params: [] });
  for (const input of ['invalid', '2004-2005, invalid', '2011-2006', '2008oops', '2008,', '2008-2009-2010']) {
    assert.throws(() => parseYearInput(input, { strict: true }), RangeError);
  }
  assert.deepEqual(parseYearInput('2004-2005, invalid, 2010oops'), {
    conditions: 'vehicle_year BETWEEN ? AND ? OR vehicle_year = ?',
    params: [2004, 2005, 2010],
  });
  assert.deepEqual(parseYearInput('invalid'), { conditions: '', params: [] });
});

test('yard parsing handles scalar, list, and invalid input shapes', async () => {
  assert.deepEqual(parseYardIds(1020), [1020]);
  assert.deepEqual(parseYardIds('1020, 1021, invalid'), [1020, 1021]);
  assert.deepEqual(parseYardIds('ALL'), []);

  const privateValue = { path: '/home/kc/private-inventory.db' };
  const consoleCalls = await captureConsole(async () => {
    assert.deepEqual(parseYardIds(privateValue), []);
  });
  const logOutput = joinedConsoleText(consoleCalls);
  assert.match(logOutput, /Unexpected yardId input type: object/);
  assert.equal(logOutput.includes(privateValue.path), false);
});

test('make aliases supply SQL patterns and models supply comparison keys', () => {
  assert.deepEqual(getMakeVariations('Chevrolet'), [
    '%chevrolet%',
    '%chevy%',
    '%chev%',
  ]);
  assert.deepEqual(getModelVariations('F150'), ['F150']);
  assert.deepEqual(getModelVariations('RX7'), ['RX7']);
});

test('model suggestion scoring prefers exact and normalized matches', () => {
  const exact = scoreModelSuggestion('RX-7', 'RX7', 'RX-7', 'RX7');
  const normalized = scoreModelSuggestion('RX 7', 'RX7', 'RX-7', 'RX7');
  const partial = scoreModelSuggestion('RX-7 SPORT', 'RX7SPORT', 'RX', 'RX');

  assert.ok(exact > normalized);
  assert.ok(normalized > partial);
  assert.equal(scoreModelSuggestion('CAMRY', 'CAMRY', 'RX7', 'RX7'), 0);
});
