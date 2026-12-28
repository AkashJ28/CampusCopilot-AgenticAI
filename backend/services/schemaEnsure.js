/**
 * Runtime DDL and synthetic grade fabrication have been removed (H13).
 * Apply schema changes at deploy time via:
 *   node backend/migrations/run_migrations.js
 */
async function ensureResearchColumns() {
  return undefined;
}

function _resetSchemaEnsureForTests() {
  // No-op kept for backwards compatibility with existing imports.
}

module.exports = {
  ensureResearchColumns,
  _resetSchemaEnsureForTests,
};
