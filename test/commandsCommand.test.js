const test = require('node:test');
const assert = require('node:assert/strict');

const { handleCommandsCommand } = require('../src/bot/commands/commandsCommand');

test('commands command replies with the public command guide', async () => {
  const replies = [];
  const interaction = {
    async reply(payload) {
      replies.push(payload);
    },
  };

  await handleCommandsCommand(interaction);

  assert.equal(replies.length, 1);
  assert.equal(replies[0].ephemeral, true);
  assert.equal(replies[0].embeds.length, 1);

  const embed = replies[0].embeds[0].toJSON();
  assert.equal(embed.title, 'Find a vehicle. Follow an alert.');
  assert.match(embed.fields[1].value, /Save Alert.*no matches/);
  assert.deepEqual(replies[0].components[0].components.map(b => b.label), ['Start a search', 'Manage my alerts']);
});
