const notesMarker = 'jalopybot:garage-owner-pilot:v1:d1e8a188-a414-4eca-b462-9b247a59fd46';

function rowCriteria(row) {
  return {
    yardId: row.yard_id, make: row.make, model: row.model,
    yearRange: row.year_range, status: row.status,
  };
}

function reserved(criteria) {
  return criteria.make === 'BMW' && criteria.yearRange === '9999' &&
    /^JALOPYBOT OWNER PILOT(?: [A-Z0-9]{1,16})?$/.test(criteria.model);
}

function pilotEditable(row) {
  return row.notes === notesMarker && reserved(rowCriteria(row));
}

function checkPilotMutation({ action, rows, existing, criteria, countMatches }) {
  if (action === 'create' && rows.some((row) => row.notes === notesMarker)) {
    return { status: 409, error: 'pilot-exists', message: 'Delete the existing test alert before creating another.' };
  }
  if (action !== 'create' && !pilotEditable(existing)) {
    return { status: 403, error: 'invalid', message: 'Only disposable pilot alerts can be changed.' };
  }
  const affectsMatch = criteria || (action === 'resume' ? rowCriteria(existing) : null);
  if (affectsMatch && !reserved(affectsMatch)) {
    return { status: 403, error: 'invalid', message: 'Keep the reserved BMW test model and year 9999.' };
  }
  if (affectsMatch && countMatches(affectsMatch) !== 0) {
    return { status: 409, error: 'pilot-match', message: 'The test alert must have zero inventory matches.' };
  }
  return null;
}

module.exports = { checkPilotMutation, notesMarker, pilotEditable };
