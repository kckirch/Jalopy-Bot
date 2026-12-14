const { LabelBuilder, ModalBuilder, StringSelectMenuBuilder, TextInputBuilder, TextInputStyle } = require('discord.js');
const { modelFilterMaxLength } = require('../../database/vehicleSearchGroups');
const { SEARCH_LOCATION_CHOICES } = require('../locationChoices');

const formId = 'inventory:search-form';
function inventorySearchForm(customId = formId, criteria = {}, location = 'all') {
  const text = (id, label, placeholder, value) => {
    const max = id === 'model' ? modelFilterMaxLength(String(value || '')) : 100;
    const input = new TextInputBuilder().setCustomId(id).setStyle(TextInputStyle.Short).setRequired(false).setMaxLength(max).setPlaceholder(placeholder);
    if (value && value !== 'ANY') input.setValue(value.slice(0, max));
    return new LabelBuilder().setLabel(label).setTextInputComponent(input);
  };
  const select = (id, label, choices, selected) => new LabelBuilder().setLabel(label).setStringSelectMenuComponent(
    new StringSelectMenuBuilder().setCustomId(id).addOptions(choices.map(([name, value]) => ({label: name, value, default: value === selected}))));
  return new ModalBuilder().setCustomId(customId).setTitle(customId === formId ? 'Find a vehicle' : 'Edit Search').addLabelComponents(
    text('make', 'Make (optional)', 'e.g. BMW', criteria.make), text('model', 'Model (optional)', 'e.g. 3 Series', criteria.model),
    text('year', 'Years (optional)', 'e.g. 2011 or 2006-2020', criteria.yearRange),
    select('location', 'Where?', SEARCH_LOCATION_CHOICES.map(c => [c.value === 'all' ? 'All yards' : c.name, c.value]), location),
    select('status', 'Show me', [['All available (includes new)', 'ACTIVE'], ['New arrivals only', 'NEW'], ['Inactive only', 'INACTIVE']], criteria.status || 'ACTIVE'));
}

module.exports = { formId, inventorySearchForm };
