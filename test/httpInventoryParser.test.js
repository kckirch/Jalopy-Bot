const test = require('node:test');
const assert = require('node:assert/strict');
const { parseInventoryHtml: parseHtml } = require('../src/scraping/httpInventoryParser');
const {
  extractOptionValues,
  extractResultRows,
  resolveFormMeta,
} = require('../src/scraping/httpInventoryParser');

test('HTTP parser resolves form metadata, hidden inputs, and field names', () => {
  const document = parseHtml(`
    <form id="searchinventory" method="post" action="/inventory/search">
      <input type="hidden" name="token" value="test-token">
      <input type="hidden" value="ignored">
      <select id="yard-id" name="YardId"></select>
      <select id="car-make" name="VehicleMake"></select>
    </form>
    <select id="car-model" name="VehicleModel"></select>
  `);

  assert.deepEqual(
    resolveFormMeta(document, 'https://inventory.example/start'),
    {
      method: 'POST',
      actionUrl: 'https://inventory.example/inventory/search',
      hiddenInputs: { token: 'test-token' },
      fields: {
        yard: 'YardId',
        make: 'VehicleMake',
        model: 'VehicleModel',
      },
    }
  );
});

test('HTTP parser preserves prior metadata when a response omits the form', () => {
  const previousMeta = {
    method: 'POST',
    actionUrl: 'https://inventory.example/',
    hiddenInputs: {},
    fields: { yard: 'yard', make: 'make', model: 'model' },
  };

  assert.equal(
    resolveFormMeta(parseHtml('<p>No form</p>'), 'https://inventory.example/', previousMeta),
    previousMeta
  );
  assert.throws(
    () => resolveFormMeta(parseHtml('<p>No form</p>'), 'https://inventory.example/'),
    /Could not locate inventory search form/
  );
});

test('HTTP parser rejects non-HTTP inventory URLs and credentialed actions', () => {
  assert.throws(
    () => resolveFormMeta(
      parseHtml('<form id="searchinventory"></form>'),
      'ftp://inventory.example/'
    ),
    /must use HTTP or HTTPS/
  );
  assert.throws(
    () => resolveFormMeta(
      parseHtml('<form id="searchinventory" action="https://user:pass@inventory.example/"></form>'),
      'https://inventory.example/'
    ),
    /form action must stay on the configured origin/
  );
});

test('HTTP parser extracts non-empty options and valid inventory rows', () => {
  const document = parseHtml(`
    <select id="car-make">
      <option value="">Choose</option>
      <option value=" TOYOTA ">Toyota</option>
      <option>Missing value</option>
      <option value="HONDA">Honda</option>
    </select>
    <div class="table-responsive"><table><tbody>
      <tr><td>2005</td><td>TOYOTA</td><td>CAMRY</td><td>7</td></tr>
      <tr><td>bad year</td><td>HONDA</td><td>CIVIC</td><td>8</td></tr>
      <tr><td>2006</td><td></td><td>CIVIC</td><td>9</td></tr>
      <tr><td>2007</td><td>HONDA</td><td>ACCORD</td></tr>
    </tbody></table></div>
  `);

  assert.deepEqual(extractOptionValues(document, 'car-make'), [
    'TOYOTA',
    'Missing value',
    'HONDA',
  ]);
  assert.deepEqual(extractResultRows(document), [
    { year: 2005, make: 'TOYOTA', model: 'CAMRY', rowNumber: 7 },
  ]);
});

test('HTML5 parsing keeps implicit table bodies, entities and repeated vehicle rows', () => {
  const document = parseHtml(`
    <table><thead><tr><td>2020</td><td>IGNORE</td><td>HEADER</td><td>1</td></tr></thead>
      <tr><td>2005<td>FORD<td>F&amp;<span>150</span><td>7
      <tr><td>2005<td>FORD<td>F&amp;<span>150</span><td>7
    </table>
  `);
  assert.deepEqual(extractResultRows(document), [
    { year: 2005, make: 'FORD', model: 'F&150', rowNumber: 7 },
    { year: 2005, make: 'FORD', model: 'F&150', rowNumber: 7 },
  ]);
  assert.deepEqual(extractOptionValues(document, 'missing'), []);
});

test('fallback form metadata keeps markup field priority and decoded hidden values', () => {
  const document = parseHtml(`
    <select id="car-make" name="outside"></select>
    <form>
      <input type="HIDDEN" name="token" value="a&amp;b">
      <input type="hidden" name="duplicate" value="first">
      <input type="hidden" name="duplicate" value="last">
      <input type="text" name="visible" value="ignore">
      <select id="car-make" name="inside"></select>
      <select id="yard-id"></select>
    </form>
    <select id="car-model" name="outsideModel"></select>
  `);
  assert.deepEqual(resolveFormMeta(document, 'https://inventory.example/'), {
    method: 'GET',
    actionUrl: 'https://inventory.example/',
    hiddenInputs: { token: 'a&b', duplicate: 'last' },
    fields: { yard: 'yard-id', make: 'inside', model: 'outsideModel' },
  });
});
