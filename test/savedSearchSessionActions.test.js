const test = require('node:test');
const assert = require('node:assert/strict');
const { captureConsole, joinedConsoleText } = require('../test-support/consoleCapture');
const {
  createSavedSearch,
  createSavedSearchCommand,
  emitCollectorAction,
  getButtonByLabel,
  makeInteraction,
} = require('../test-support/savedSearchCommandHarness');

test('pause toggles alerts and persists the paused frequency', async () => {
  const interaction = makeInteraction('user-pause-test');
  const frequencyUpdates = [];
  let updatedPayload;
  const runCommand = createSavedSearchCommand({
    getSavedSearches: async () => [
      createSavedSearch({ id: 55, make: 'HONDA', model: 'CIVIC' }),
    ],
    async setSavedSearchFrequency(user, search, frequency) {
      assert.equal(user, 'user-pause-test');
      frequencyUpdates.push([search.id, frequency]);
      return { ...search, frequency };
    },
  });

  await runCommand(interaction);
  await emitCollectorAction(interaction, {
    customId: getButtonByLabel(
      interaction.editReplyCalls[0],
      'Pause Alerts'
    ).data.custom_id,
    userId: 'user-pause-test',
    async onUpdate(payload) {
      updatedPayload = payload;
    },
  });

  assert.deepEqual(frequencyUpdates, [[55, 'paused']]);
  assert.ok(getButtonByLabel(updatedPayload, 'Resume Alerts'));
  assert.match(updatedPayload.embeds[0].data.author.name, /DMs paused/i);
});

test('delete removes the final saved search and offers a fresh view', async () => {
  const interaction = makeInteraction('user-delete-test');
  const deleteCalls = [];
  let updatedPayload;
  const runCommand = createSavedSearchCommand({
    getSavedSearches: async () => [
      createSavedSearch({ id: 42, make: 'HONDA', model: 'CIVIC' }),
    ],
    async deleteSavedSearch(user, search) {
      assert.equal(user, 'user-delete-test');
      deleteCalls.push(search.id);
      return search;
    },
  });

  await runCommand(interaction);
  await emitCollectorAction(interaction, {
    customId: getButtonByLabel(interaction.editReplyCalls[0], 'Delete').data
      .custom_id,
    userId: 'user-delete-test',
    async onUpdate(payload) {
      updatedPayload = payload;
    },
  });

  assert.deepEqual(deleteCalls, []);
  assert.match(updatedPayload.content, /Remove this saved alert/);
  await emitCollectorAction(interaction, {
    customId: getButtonByLabel(updatedPayload, 'Remove Alert').data.custom_id,
    userId: 'user-delete-test',
    async onUpdate(payload) { updatedPayload = payload; },
  });
  assert.deepEqual(deleteCalls, [42]);
  assert.match(updatedPayload.content, /no saved alerts left/i);
  assert.equal(reopenId(updatedPayload), 'alerts:open-manager');
  assert.deepEqual(interaction.__collector.stopCalls, ['all_deleted']);
});

test('collector end disables components on the ephemeral reply', async () => {
  const interaction = makeInteraction('user-end-test');
  const runCommand = createSavedSearchCommand({
    getSavedSearches: async () => [createSavedSearch()],
  });

  await runCommand(interaction);
  await interaction.__collector.emitEnd([], 'time');

  assert.equal(interaction.editReplyCalls[1].content, 'Controls expired. Reopen to view current alerts.');
  assert.equal(interaction.editReplyCalls.length, 2);
  assert.equal(interaction.editReplyCalls[1].components[0].components[0].label, 'Reopen');
});

test('collector action failures are redacted and receive a bounded reply', async () => {
  const privateErrorDetails = 'private saved search /home/kc/private-inventory.db';
  const interaction = makeInteraction('user-collector-error');
  const buttonReplies = [];
  const runCommand = createSavedSearchCommand({
    getSavedSearches: async () => [createSavedSearch({ id: 81 })],
    deleteSavedSearch: async () => {
      throw new RangeError(privateErrorDetails);
    },
  });

  await runCommand(interaction);
  let confirmation;
  await emitCollectorAction(interaction, {
    async onUpdate(payload) { confirmation = payload; },
    customId: 'delete:0:81',
    userId: 'user-collector-error',
  });
  const consoleCalls = await captureConsole(() =>
    emitCollectorAction(interaction, {
      customId: getButtonByLabel(confirmation, 'Remove Alert').data.custom_id,
      userId: 'user-collector-error',
      async onReply(payload) {
        buttonReplies.push(payload);
      },
    })
  );

  assert.deepEqual(buttonReplies, [
    {
      content: 'Unable to confirm that action. Reopen `/savedsearch` to check its current state before trying again.',
      ephemeral: true,
    },
  ]);
  assert.match(
    joinedConsoleText(consoleCalls),
    /Saved search interaction failed: RangeError/
  );
  assert.equal(joinedConsoleText(consoleCalls).includes(privateErrorDetails), false);
});

test('carousel cleanup failures are redacted', async () => {
  const privateErrorDetails = 'private message /home/kc/private-inventory.db';
  const interaction = makeInteraction('user-cleanup-error');
  const runCommand = createSavedSearchCommand({
    getSavedSearches: async () => [
      createSavedSearch({ id: 82, make: 'HONDA', model: 'CIVIC' }),
    ],
  });

  await runCommand(interaction);
  interaction.editReply = async () => {
    throw new SyntaxError(privateErrorDetails);
  };

  const consoleCalls = await captureConsole(() =>
    interaction.__collector.emitEnd([], 'time')
  );

  assert.match(
    joinedConsoleText(consoleCalls),
    /Unable to disable saved-search carousel buttons: SyntaxError/
  );
  assert.equal(joinedConsoleText(consoleCalls).includes(privateErrorDetails), false);
});

function reopenId(payload) {
  assert.deepEqual(payload.embeds, []);
  assert.equal(payload.components.length, 1);
  const [button] = payload.components[0].components;
  assert.equal(payload.components[0].components.length, 1);
  assert.equal(button.label, 'Reopen');
  return button.custom_id;
}

async function openManager(command, customId) {
  const interaction = makeInteraction();
  interaction.customId = customId;
  await command(interaction);
  return interaction;
}

function press(manager, payload, label, replies = []) {
  return emitCollectorAction(manager, {
    customId: getButtonByLabel(payload, label).data.custom_id,
    userId: manager.user.id,
    onReply: async reply => replies.push(reply),
    onUpdate: async update => manager.editReply(update),
  });
}

for (const [initial, button, expected] of [
  ['daily', 'Pause Alerts', 'paused'],
  ['paused', 'Resume Alerts', 'daily'],
]) {
  test(button + ' survives expiry and Reopen reads the current frequency', async () => {
    let frequency = initial;
    let writes = 0;
    const command = createSavedSearchCommand({
      getSavedSearches: async () => [createSavedSearch({ frequency })],
      async setSavedSearchFrequency(_user, search, next) {
        writes++;
        frequency = next;
        return { ...search, frequency };
      },
    });
    const manager = await openManager(command);
    const first = manager.editReplyCalls[0];
    await press(manager, first, button);
    await manager.__collector.emitEnd([], 'time');
    const final = manager.editReplyCalls.at(-1);
    assert.equal(final.content, 'Controls expired. Reopen to view current alerts.');
    await press(manager, first, button);
    assert.equal(writes, 1);
    assert.equal(frequency, expected);
    const fresh = await openManager(command, reopenId(final));
    assert.ok(getButtonByLabel(fresh.editReplyCalls[0], expected === 'paused' ? 'Resume Alerts' : 'Pause Alerts'));
  });
}

test('a pending write settles before expiry clears the controls, on success or failure', async () => {
  for (const fail of [false, true]) {
    const started = Promise.withResolvers();
    const pending = Promise.withResolvers();
    let frequency = 'daily';
    const command = createSavedSearchCommand({
      getSavedSearches: async () => [createSavedSearch({ frequency })],
      async setSavedSearchFrequency(_user, search, next) {
        started.resolve();
        await pending.promise;
        frequency = next;
        return { ...search, frequency };
      },
    });
    const manager = await openManager(command);
    const replies = [];
    const action = press(manager, manager.editReplyCalls[0], 'Pause Alerts', replies);
    await started.promise;
    await manager.__collector.emitEnd([], 'time');
    assert.equal(manager.editReplyCalls.length, 1);
    if (fail) pending.reject(new Error('write failed'));
    else pending.resolve();
    await captureConsole(() => action);
    const final = manager.editReplyCalls.at(-1);
    assert.equal(final.content, 'Controls expired. Reopen to view current alerts.');
    if (fail) {
      assert.match(replies[0].content, /Unable to confirm/);
      assert.equal(manager.editReplyCalls.length, 2);
    } else {
      assert.match(manager.editReplyCalls.at(-2).content, /Alerts paused/);
    }
    const fresh = await openManager(command, reopenId(final));
    assert.ok(getButtonByLabel(fresh.editReplyCalls[0], fail ? 'Pause Alerts' : 'Resume Alerts'));
  }
});

test('an expired confirmation cannot remove an alert and a confirmed removal reopens the remaining list', async () => {
  let rows = [createSavedSearch(), createSavedSearch({ id: 2 })];
  const command = createSavedSearchCommand({
    getSavedSearches: async () => rows,
    async deleteSavedSearch(_user, search) {
      rows = rows.filter(row => row.id !== search.id);
      return search;
    },
  });
  let manager = await openManager(command);
  await press(manager, manager.editReplyCalls[0], 'Delete');
  const confirm = manager.editReplyCalls.at(-1);
  await manager.__collector.emitEnd([], 'time');
  await press(manager, confirm, 'Remove Alert');
  assert.equal(rows.length, 2);
  assert.equal(manager.editReplyCalls.at(-1).content, 'Controls expired. Reopen to view current alerts.');
  manager = await openManager(command, reopenId(manager.editReplyCalls.at(-1)));
  for (const left of [1, 0]) {
    await press(manager, manager.editReplyCalls[0], 'Delete');
    await press(manager, manager.editReplyCalls.at(-1), 'Remove Alert');
    assert.equal(rows.length, left);
    await manager.__collector.emitEnd([], left ? 'time' : 'all_deleted');
    const final = manager.editReplyCalls.at(-1);
    assert.match(final.content, left ? /Controls expired/ : /no saved alerts left/);
    manager = await openManager(command, reopenId(final));
  }
  assert.match(manager.editReplyCalls[0].content, /no saved alerts yet/);
});
