const test = require('node:test');
const assert = require('node:assert/strict');
const {
  canonicalizeYardIdForSavedSearch,
  matchesSavedSearchCriteria,
  normalizeSavedSearchValue,
} = require('../src/database/savedSearchCriteria');

test('saved-search yard IDs have one stable canonical representation', () => {
  assert.equal(
    canonicalizeYardIdForSavedSearch('ALL'),
    '1020,1021,1022,1099,1119,999999'
  );
  assert.equal(
    canonicalizeYardIdForSavedSearch([1021, '1020', 1021]),
    '1020,1021'
  );
  assert.equal(
    canonicalizeYardIdForSavedSearch(' 1021, 1020, 1021 '),
    '1020,1021'
  );
  assert.equal(canonicalizeYardIdForSavedSearch(' custom yard '), 'customyard');
});

test('saved-search criteria match yard sets and normalized values', () => {
  const savedSearch = {
    yard_id: '1021, 1020',
    make: ' Toyota ',
    model: 'camry',
    year_range: '2000-2005',
    status: 'active',
  };

  assert.equal(
    matchesSavedSearchCriteria(savedSearch, {
      yardId: [1020, 1021],
      make: 'TOYOTA',
      model: ' CAMRY ',
      yearRange: '2000-2005',
      status: 'ACTIVE',
    }),
    true
  );
  assert.equal(
    matchesSavedSearchCriteria(savedSearch, {
      yardId: [1020, 1021],
      make: 'HONDA',
      model: 'CAMRY',
      yearRange: '2000-2005',
      status: 'ACTIVE',
    }),
    false
  );
});

test('saved-search values are trimmed and case normalized', () => {
  assert.equal(normalizeSavedSearchValue(' active '), 'ACTIVE');
});

test('only spaces around year delimiters are insignificant', () => {
  const criteria = { yardId: '1020', make: 'BMW', model: '328I', status: 'ACTIVE', yearRange: '2008-2012,2015' };
  const stored = { ...criteria, yard_id: '1020', year_range: ' 2008 - 2012 , 2015 ' };
  assert.ok(matchesSavedSearchCriteria(stored, criteria));
  for (const yearRange of ['2008-2011,2015', '2008-2012', '20 08-2012,2015', '2012-2008,2015']) {
    assert.equal(matchesSavedSearchCriteria(stored, { ...criteria, yearRange }), false);
  }
});
