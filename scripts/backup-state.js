'use strict';

const { parseArgs } = require('node:util');
const { makeSnapshot, verifySnapshot } = require('../src/database/failoverSnapshot');
const { initKey, seal, restore } = require('../src/database/backupEncryption');

function expectedCount(value) {
  if (value === undefined) return undefined;
  if (!/^\d+$/.test(value)) throw Error('Expected saved-search count must be an integer.');
  return Number(value);
}

async function run(args = process.argv.slice(2)) {
  const { positionals, values: v } = parseArgs({
    args, allowPositionals: true,
    options: {
      database: { type: 'string' }, output: { type: 'string' },
      snapshot: { type: 'string' }, coverage: { type: 'string' },
      source: { type: 'string' }, 'expected-searches': { type: 'string' },
      'key-file': { type: 'string' }, ciphertext: { type: 'string' },
      'require-full': { type: 'boolean', default: false },
      'allow-inventory-only': { type: 'boolean', default: false },
      'max-age-hours': { type: 'string' }, 'expected-source': { type: 'string' },
    },
  });
  if (positionals.length !== 1) throw Error('Choose one backup operation.');
  switch (positionals[0]) {
    case 'init-key':
      initKey(v['key-file']);
      return { status: 'key-created' };
    case 'snapshot':
      return makeSnapshot({
        database: v.database, output: v.output, coverage: v.coverage, source: v.source,
        expectedSavedSearches: expectedCount(v['expected-searches']),
      });
    case 'verify':
      return verifySnapshot(v.snapshot, {
        requireFull: v['require-full'], expectedSource: v['expected-source'],
        maxAgeHours: v['max-age-hours'] === undefined ? undefined : Number(v['max-age-hours']),
      });
    case 'seal':
      return seal({ snapshot: v.snapshot, output: v.output, keyFile: v['key-file'], requireFull: v['require-full'] });
    case 'restore':
      return restore({
        ciphertext: v.ciphertext, output: v.output, keyFile: v['key-file'],
        requireFull: !v['allow-inventory-only'], expectedSource: v['expected-source'],
        maxAgeHours: v['max-age-hours'] === undefined ? undefined : Number(v['max-age-hours']),
      });
    default:
      throw Error('Unknown backup operation.');
  }
}

if (require.main === module) {
  run().then(result => console.log(JSON.stringify(result))).catch(error => {
    console.error('Backup operation failed:', error.message);
    process.exitCode = 1;
  });
}
module.exports = { run };
