const YARDS = Object.freeze([
  Object.freeze({
    id: 1020,
    slug: 'boise',
    databaseName: 'BOISE',
    displayName: 'Boise',
    junkyardKey: 'jalopyJungle',
    treasureValleyOrder: 1,
    commandOrder: 1,
  }),
  Object.freeze({
    id: 1021,
    slug: 'caldwell',
    databaseName: 'CALDWELL',
    displayName: 'Caldwell',
    junkyardKey: 'jalopyJungle',
    treasureValleyOrder: 3,
    commandOrder: 4,
  }),
  Object.freeze({
    id: 1119,
    slug: 'gardencity',
    databaseName: 'GARDENCITY',
    displayName: 'Garden City',
    junkyardKey: 'jalopyJungle',
    treasureValleyOrder: 2,
    commandOrder: 2,
  }),
  Object.freeze({
    id: 1022,
    slug: 'nampa',
    databaseName: 'NAMPA',
    displayName: 'Nampa',
    junkyardKey: 'jalopyJungle',
    treasureValleyOrder: 4,
    commandOrder: 3,
  }),
  Object.freeze({
    id: 1099,
    slug: 'twinfalls',
    databaseName: 'TWINFALLS',
    displayName: 'Twin Falls',
    junkyardKey: 'jalopyJungle',
    treasureValleyOrder: null,
    commandOrder: 5,
  }),
  Object.freeze({
    id: 999999,
    slug: 'trustypickapart',
    databaseName: 'TRUSTYPICKAPART',
    displayName: 'Trusty Pick A Part',
    junkyardKey: 'trustyJunkyard',
    treasureValleyOrder: 5,
    commandOrder: 6,
  }),
]);

const YARD_EMBED_COLORS = Object.freeze({
  BOISE: 0x3498db, CALDWELL: 0x1abc9c, GARDENCITY: 0xe67e22,
  NAMPA: 0x9b59b6, TRUSTYPICKAPART: 0xf1c40f, TWINFALLS: 0x5865f2,
});

function yardEmbedStyle(yardName) {
  const key = String(yardName ?? '').toUpperCase();
  const yard = YARDS.find(entry => entry.databaseName === key);
  return {
    name: yard?.displayName || yardName || 'Unknown yard',
    color: yard ? YARD_EMBED_COLORS[yard.databaseName] : 0x0099ff,
  };
}

module.exports = {
  YARDS,
  yardEmbedStyle,
};
