const test = require('node:test');
const assert = require('node:assert/strict');
const {
  buildDailyVehicleEmbeds,
  buildMatchPages,
  buildSavedSearchTitle,
  buildVehicleEmbeds,
} = require('../src/notifications/vehicleNotificationFormatter');

test('Boise Camry matches put recent arrivals first, even across page boundaries', () => {
  const camry = { yard_name: 'BOISE', vehicle_make: 'TOYOTA', vehicle_model: 'CAMRY', vehicle_status: 'ACTIVE' };
  const cars = Array.from({ length: 25 }, () => ({ ...camry, vehicle_year: 1991, first_seen: '2026-09-17' }));
  cars.push({ ...camry, vehicle_year: 1998, first_seen: '2026-11-25' });
  const [first, second] = buildVehicleEmbeds(cars, 'Camry', 'ACTIVE');
  assert.match(first.data.description, /^• `1998`/);
  assert.match(second.data.description, /^• `1991`/);
});

test('row badges omit missing rows but preserve zero', () => {
  for (const row of [null, undefined, ' ', 0]) {
    const [card] = buildVehicleEmbeds([{vehicle_year: 2008, vehicle_make:'BMW', vehicle_model:'328I', row_number:row}], 'Matches');
    assert.equal(card.data.description.includes('Row '), row === 0);
  }
});

test('saved-search notification title preserves every criterion', () => {
  assert.equal(
    buildSavedSearchTitle({
      make: 'TOYOTA',
      model: 'CAMRY',
      year_range: '2000-2005',
      yard_name: 'BOISE',
      status: 'ACTIVE',
    }),
    'TOYOTA CAMRY · 2000-2005 · BOISE · Available vehicles'
  );
});

test('vehicle embeds format dates and include notes only when present', () => {
  const embeds = buildVehicleEmbeds(
    [
      {
        yard_name: 'BOISE',
        row_number: 7,
        vehicle_status: 'INACTIVE',
        vehicle_make: 'TOYOTA',
        vehicle_model: 'CAMRY',
        vehicle_year: 2005,
        first_seen: '2026-08-01T12:00:00.000Z',
        last_seen: '2026-08-02 12:00:00',
        last_updated: '2026-08-03 12:00:00',
        notes: 'Needs tires',
      },
      {
        yard_name: 'CALDWELL',
        row_number: 8,
        vehicle_status: 'ACTIVE',
        vehicle_make: 'HONDA',
        vehicle_model: 'ACCORD',
        vehicle_year: 2006,
        first_seen: '2026-08-01T12:00:00.000Z',
        last_seen: '2026-08-03T19:00:00.000Z',
        notes: '',
      },
    ],
    'Inventory update'
  );
  const embed = embeds[0].toJSON();

  assert.equal(embed.title, 'Boise');
  assert.equal(embed.footer.text, 'Inventory update · 1/2');
  assert.equal(embeds[1].data.title, 'Caldwell');
  assert.ok(embed.description.includes('*First seen <t:1785585600:d> (<t:1785585600:R>)*\n*Last seen on yard website <t:1785672000:R>*'));
  assert.ok(embeds[1].data.description.includes('*First seen <t:1785585600:d> (<t:1785585600:R>)*'));
  assert.doesNotMatch(embeds[1].data.description, /Last seen/);
  assert.match(embed.description, /Notes: Needs tires/);
  assert.equal(embeds[1].data.description.includes('Notes:'), false);
});

test('alert cards leave one blank line between vehicles of the same make', () => {
  const vehicle = { yard_name: 'BOISE', vehicle_make: 'TOYOTA', vehicle_model: 'CAMRY', vehicle_year: 2010 };
  const [card] = buildVehicleEmbeds([1, 2].map(row_number => ({...vehicle, row_number})), 'Available vehicles');
  assert.match(card.data.description, /Row 1`\n\n• /);
});

test('one active alert puts new arrivals first without duplicating them or showing empty sections', () => {
  const old = { yard_name: 'BOISE', vehicle_status: 'ACTIVE', vehicle_year: 2010 };
  const fresh = { yard_name: 'CALDWELL', vehicle_status: 'NEW', vehicle_year: 2012 };
  const cards = buildVehicleEmbeds([old, fresh], 'Camry', 'ACTIVE');
  assert.deepEqual(cards.map(c => [c.data.author.name, c.data.title]), [['New arrivals', 'Caldwell'], ['Still available', 'Boise']]);
  assert.match(cards[0].data.description, /2012/);
  assert.doesNotMatch(cards[1].data.description, /2012/);
  assert.deepEqual(buildVehicleEmbeds([old], 'Camry', 'ACTIVE').map(c => c.data.author.name), ['Still available']);
});

test('vehicle formatting returns no embeds for an empty result set', () => {
  const [fresh] = buildVehicleEmbeds([{vehicle_status: 'NEW', first_seen: '2026-08-01', last_seen: '2026-08-02'}], 'New arrivals');
  assert.match(fresh.data.description, /First seen <t:\d+:d>/);
  assert.doesNotMatch(fresh.data.description, /Last seen|:R>/);
  assert.deepEqual(buildVehicleEmbeds([], 'No results'), []);
});

test('daily vehicle embeds include deterministic part footers for retry deduplication', () => {
  const vehicles = Array.from({ length: 26 }, (_value, index) => ({
    yard_name: 'BOISE',
    row_number: index,
    vehicle_make: 'TEST',
    vehicle_model: 'MODEL',
    vehicle_year: 2000,
    first_seen: '2026-08-10T12:00:00.000Z',
    last_updated: '2026-08-10T12:00:00.000Z',
  }));
  const embeds = buildDailyVehicleEmbeds(vehicles, '20260810');

  assert.match(
    embeds[0].toJSON().footer.text,
    /^Daily inventory 20260810 • part 1 of 2 • [a-f0-9]{12}$/
  );
  assert.match(
    embeds[1].toJSON().footer.text,
    /^Daily inventory 20260810 • part 2 of 2 • [a-f0-9]{12}$/
  );
});

test('daily vehicle embeds publish a zero-result heartbeat', () => {
  const [embed] = buildDailyVehicleEmbeds([], '20260810');
  const payload = embed.toJSON();

  assert.equal(payload.title, 'Daily Inventory Update');
  assert.match(payload.description, /No new vehicles were added today/);
  assert.equal(payload.footer.text, 'Daily inventory 20260810 • part 1 of 1');
});

test('daily content IDs are stable across query order and change with content', () => {
  const first = {
    id: 2,
    yard_name: 'BOISE',
    row_number: 20,
    vehicle_make: 'HONDA',
    vehicle_model: 'CIVIC',
    vehicle_year: 2005,
    first_seen: '2026-08-10T12:00:00.000Z',
    last_updated: '2026-08-10T12:00:00.000Z',
  };
  const second = { ...first, id: 1, row_number: 10 };
  const orderedFooter = buildDailyVehicleEmbeds(
    [first, second],
    '20260810'
  )[0].toJSON().footer.text;
  const reversedFooter = buildDailyVehicleEmbeds(
    [second, first],
    '20260810'
  )[0].toJSON().footer.text;
  const changedFooter = buildDailyVehicleEmbeds(
    [{ ...first, row_number: 21 }, second],
    '20260810'
  )[0].toJSON().footer.text;

  assert.equal(orderedFooter, reversedFooter);
  assert.notEqual(orderedFooter, changedFooter);
});

test('search cards sort newest first, break ties by model and preserve the query order', () => {
  const rows = [
    { vehicle_model: 'ALPHA', first_seen: '2026-01-01' },
    { vehicle_model: 'ZETA', first_seen: '2026-01-03' },
    { vehicle_model: 'BETA', first_seen: '2026-01-03' },
  ].map(vehicle => ({ ...vehicle, vehicle_make: 'BMW', vehicle_year: 2010, yard_name: 'BOISE' }));
  const page = buildMatchPages(Object.freeze(rows)).at(0).toJSON();
  assert.match(page.description, /BETA.*ZETA.*ALPHA/s);
});

test('interactive pages and delivered matches agree at count, length, yard and arrival boundaries', () => {
  const row = { yard_name: 'BOISE', vehicle_make: 'BMW', vehicle_year: 2010, vehicle_model: '328I', vehicle_status: 'ACTIVE' };
  const rows = Array.from({ length: 26 }, (_, i) => ({ ...row, row_number: i + 1 }));
  assert.equal(buildMatchPages(rows.slice(0, 25)).length, 1);
  assert.equal(buildMatchPages(rows).length, 2);
  const mixed = [
    ...rows, { ...row, vehicle_status: 'NEW', row_number: 27 }, { ...row, yard_name: 'NAMPA', row_number: 28 },
    ...[29, 30].map(row_number => ({
      ...row, yard_name: 'CALDWELL', row_number, vehicle_model: 'LONG MODEL '.repeat(12), notes: 'x'.repeat(1950),
    })),
  ];
  const pages = buildMatchPages(mixed);
  const batch = buildVehicleEmbeds(mixed, 'Matches', 'ACTIVE');
  assert.equal(pages.length, 6);
  assert.equal(batch.length, pages.length);
  assert.equal(pages.at(0).data.author.name, 'New arrivals');
  assert.equal(pages.at(1).data.author.name, 'Still available');
  const seen = [];
  const counts = batch.map((card, i) => {
    const page = pages.at(i).toJSON();
    assert.ok(page.description.length <= 4096);
    const delivered = card.toJSON();
    delivered.footer.text = `Page ${i + 1} of 6`;
    assert.deepEqual(page, delivered);
    const matches = [...page.description.matchAll(/Row (\d+)/g)];
    seen.push(...matches.map(match => Number(match[1])));
    return matches.length;
  });
  assert.deepEqual(counts, [1, 25, 1, 1, 1, 1]);
  assert.deepEqual(seen.sort((a, b) => a - b), mixed.map(vehicle => vehicle.row_number));
});
