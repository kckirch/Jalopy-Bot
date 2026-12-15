const test = require('node:test');
const assert = require('node:assert/strict');
const { YARDS } = require('../src/config/yards');
const {
  SavedSearchSession,
} = require('../src/bot/utils/savedSearchSession');

function createSavedSearch(overrides = {}) {
  return {
    id: 1,
    yard_id: '1020',
    yard_name: 'BOISE',
    make: 'TOYOTA',
    model: 'CAMRY',
    year_range: '2000-2005',
    status: 'ACTIVE',
    frequency: 'daily',
    create_date: '2026-01-02T00:00:00.000Z',
    update_date: '2026-01-03T00:00:00.000Z',
    ...overrides,
  };
}

function createVehicle(index) {
  return {
    vehicle_year: 2000 + index,
    vehicle_make: 'TOYOTA',
    vehicle_model: 'CAMRY',
    yard_name: 'BOISE',
    row_number: index + 1,
    first_seen: '2026-01-02T00:00:00.000Z',
    last_updated: '2026-01-03T00:00:00.000Z',
  };
}

function getEmbedData(payload) {
  return payload.embeds[0].toJSON();
}

function getButtonLabels(payload) {
  return payload.components[0].components.map(
    (button) => button.data.label
  );
}

test('saved-search session owns a copy of the initial search list', () => {
  const initialSearches = [
    createSavedSearch(),
    createSavedSearch({ id: 2, make: 'HONDA', model: 'ACCORD' }),
  ];
  const session = new SavedSearchSession(initialSearches);
  initialSearches.pop();

  assert.equal(session instanceof SavedSearchSession, true);
  assert.equal(session.getSearch(1).id, 2);
});

test('saved-search navigation resolves and clamps indexes consistently', () => {
  const session = new SavedSearchSession([
    createSavedSearch(),
    createSavedSearch({ id: 2, make: 'HONDA', model: 'ACCORD' }),
  ]);

  assert.equal(session.resolveIndex('-10'), 0);
  assert.equal(session.resolveIndex('99'), 1);
  assert.equal(session.resolveIndex('not-a-number'), 0);

  session.moveSaved(0, 1);
  assert.equal(session.getSearch().id, 2);
  assert.equal(session.resolveIndex(undefined), 1);

  session.moveSaved(1, 20);
  assert.equal(session.getSearch().id, 2);
  session.showSaved(-20);
  assert.equal(session.getSearch().id, 1);
});

test('results paging clamps at both ends and active view follows session mode', () => {
  const session = new SavedSearchSession([createSavedSearch()]);
  const vehicles = Array.from({ length: 26 }, (_, index) =>
    createVehicle(index)
  );

  assert.equal(session.moveResultsPage(1), false);
  assert.match(getEmbedData(session.buildActiveViewPayload()).author.name, /Saved alert/);

  session.activateResults(0, vehicles, []);
  assert.equal(session.hasResults(), true);
  assert.equal(
    getEmbedData(session.buildActiveViewPayload()).footer.text,
    'Page 1 of 2'
  );

  assert.equal(session.moveResultsPage(1), true);
  assert.equal(
    getEmbedData(session.buildResultsViewPayload()).footer.text,
    'Page 2 of 2'
  );
  session.moveResultsPage(20);
  assert.equal(
    getEmbedData(session.buildResultsViewPayload()).footer.text,
    'Page 2 of 2'
  );
  session.moveResultsPage(-20);
  assert.equal(
    getEmbedData(session.buildResultsViewPayload()).footer.text,
    'Page 1 of 2'
  );

  session.showSaved(0);
  assert.equal(session.hasResults(), false);
  assert.match(getEmbedData(session.buildActiveViewPayload()).author.name, /Saved alert/);
});

test('removing searches preserves unrelated results and clears matching results', () => {
  const firstSearch = createSavedSearch();
  const secondSearch = createSavedSearch({
    id: 2,
    make: 'HONDA',
    model: 'ACCORD',
  });
  const session = new SavedSearchSession([firstSearch, secondSearch]);
  session.activateResults(1, [createVehicle(0)], []);

  assert.equal(session.remove(0), firstSearch);
  assert.equal(session.hasResults(), true);
  assert.equal(session.getSearch().id, 2);
  assert.equal(session.isEmpty(), false);

  assert.equal(session.remove(0), secondSearch);
  assert.equal(session.hasResults(), false);
  assert.equal(session.isEmpty(), true);
});

test('frequency updates drive the next action and saved-search view', () => {
  const session = new SavedSearchSession([createSavedSearch()]);

  assert.equal(session.getNextFrequency(0), 'paused');
  session.updateFrequency(0, 'paused', '2026-02-03T00:00:00.000Z');

  assert.equal(session.getSearch().frequency, 'paused');
  assert.equal(
    session.getSearch().update_date,
    '2026-02-03T00:00:00.000Z'
  );
  assert.equal(session.getNextFrequency(0), 'daily');
  assert.match(
    getEmbedData(session.buildSavedViewPayload()).author.name,
    /DMs paused/
  );
  assert.ok(getButtonLabels(session.buildSavedViewPayload()).includes('Resume Alerts'));
});

test('result views infer canonical aggregate, single, and fallback locations', () => {
  const allYards = YARDS.map(({ id }) => id).reverse().join(',');
  const treasureValleyYards = YARDS.filter(
    ({ treasureValleyOrder }) => treasureValleyOrder !== null
  )
    .map(({ id }) => id)
    .reverse()
    .join(',');
  const cases = [
    [allYards, 'All yards'],
    ['ALL', 'All yards'],
    [treasureValleyYards, 'Treasure Valley Yards'],
    ['1020', 'Boise'],
    ['123456', 'Unknown yard'],
  ];

  for (const [yardId, expectedLocation] of cases) {
    const session = new SavedSearchSession([
      createSavedSearch({ yard_id: yardId, yard_name: '' }),
    ]);
    session.activateResults(0, [], ['CAMRY']);
    const card = getEmbedData(session.buildResultsViewPayload());
    assert.equal(card.description.split('\n')[0], expectedLocation);
    assert.match(card.fields[0].value, /CAMRY/);
  }
});

test('details and confirmation show complete exclusion lists while retaining the delivery and yard', () => {
  const common = Array.from({ length: 95 }, (_, i) => `${300 + i}${'X'.repeat(16)}`);
  const descriptions = ['395CI', '395I'].map((last) => {
    const excluded = [...common, last];
    const model = 'FAMILY: 3 SERIES ; EXCEPT: ' + excluded.join(',');
    assert.ok(model.length > 1900 && model.length <= 2000);
    const session = new SavedSearchSession([
      createSavedSearch({ make: 'BMW', model, frequency: 'paused', status: 'NEW' }),
    ]);
    const details = session.buildSavedViewPayload().embeds[0].toJSON();
    const prompt = session.buildDeleteConfirmationPayload(0).embeds[0].toJSON();
    assert.deepEqual(prompt, details);
    assert.ok(prompt.title.length <= 256);
    assert.ok(prompt.description.length <= 4096);
    assert.match(prompt.title, /2000-2005/);
    assert.match(prompt.author.name, /paused/);
    assert.match(prompt.description, /Boise/);
    assert.match(prompt.description, /New arrivals only/);
    assert.match(prompt.description, /parts compatibility/);
    assert.ok(prompt.description.includes(excluded.join(', ')));
    return prompt.description;
  });
  assert.notEqual(descriptions[0], descriptions[1]);
});

test('models without exclusions keep their existing labels', () => {
  for (const [model, label] of [['EXACT: 328I', '328I only'], ['FAMILY: 3 SERIES', '3 Series family'], ['ANY', 'BMW']]) {
    const session = new SavedSearchSession([createSavedSearch({ make: 'BMW', model })]);
    const embed = session.buildDeleteConfirmationPayload(0).embeds[0].toJSON();
    assert.ok(embed.title.includes(label));
    assert.doesNotMatch(embed.description, /Excluded models/);
  }
});
