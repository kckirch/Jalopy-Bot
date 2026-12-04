const test = require('node:test');
const assert = require('node:assert/strict');
const { inventoryWebsiteUrl } = require('../src/bot/utils/inventoryWebsite');
const criteria = { make: 'BMW', model: '3 SERIES', yearRange: 'ANY', status: 'ACTIVE' };
const row = { vehicle_make: 'BMW', vehicle_model: '3 SERIES' };

test('Boise link matches the website format; expanded searches carry every matching model', () => {
  assert.equal(inventoryWebsiteUrl({yardId: 1020, vehicles: [row]}, criteria),
    'https://www.jalopybot.com/inventory?yard=BOISE&make=BMW&model=3SERIES');
  const url = new URL(inventoryWebsiteUrl({yardId: [1020, 1021], vehicles: [row, row, {...row, vehicle_model: '328i'}]},
    {...criteria, yearRange: '2006-2011,2014', status: 'NEW'}));
  assert.deepEqual(url.searchParams.getAll('model'), ['328I', '3SERIES']);
  assert.deepEqual(url.searchParams.getAll('yard'), ['BOISE', 'CALDWELL']);
  assert.equal(url.searchParams.get('year'), '2006-2011,2014');
  assert.equal(url.searchParams.get('status'), 'NEW');
});

test('unrestricted searches omit ANY; unrepresentable links are not offered', () => {
  assert.equal(inventoryWebsiteUrl({yardId:'ALL',vehicles:[row]}, {...criteria,make:'ANY',model:'ANY'}), 'https://www.jalopybot.com/inventory');
  assert.equal(inventoryWebsiteUrl({yardId:'ALL',vehicles:[]}, criteria), null);
  assert.equal(inventoryWebsiteUrl({yardId:'ALL',vehicles:[{...row,vehicle_model:'A'.repeat(510)}]}, criteria), null);
});
