const { ensureElevatedCommandAccess } = require('../utils/commandPermissions');
const { summarizeError } = require('../../utils/errorSummary');

async function handleRunTestSchedulerCommand(interaction) {
  if (!(await ensureElevatedCommandAccess(interaction, 'runtestscheduler'))) {
    return;
  }
  await interaction.deferReply({ ephemeral: true });

  try {
    const { runMissedMorningJobs } = require('../../notifications/scheduler');
    const result = await runMissedMorningJobs();
    if (['already-running', 'superseded'].includes(result?.status)) {
      await interaction.editReply('Another worker claimed the morning job. Check its result before retrying.');
    } else if (result?.status === 'failed') {
      await interaction.editReply('Some notifications are incomplete. Check delivery outcomes before retrying.');
    } else {
      await interaction.editReply('Missed morning jobs completed successfully.');
    }
  } catch (error) {
    console.error('Morning recovery command failed:', summarizeError(error));
    await interaction.editReply('An error occurred while running the missed morning jobs.');
  }
}

module.exports = { handleRunTestSchedulerCommand };
