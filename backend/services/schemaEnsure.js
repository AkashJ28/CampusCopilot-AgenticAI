const pool = require("../db");

let ensurePromise = null;

/**
 * Ensures research/academic columns added after initial db.sql exist
 * and backfills NULL status/cutoff values idempotently.
 */
async function ensureResearchColumns() {
  if (!ensurePromise) {
    ensurePromise = (async () => {
      await pool.query(`
        ALTER TABLE Enrollments
          ADD COLUMN IF NOT EXISTS grade_point DECIMAL(3,2);
        ALTER TABLE Semesters
          ADD COLUMN IF NOT EXISTS status VARCHAR(20);
        ALTER TABLE Recruiters
          ADD COLUMN IF NOT EXISTS min_gpa_required DECIMAL(3,2);
      `);

      await pool.query(`
        UPDATE Semesters
        SET status = CASE
          WHEN end_date < CURRENT_DATE THEN 'Completed'
          WHEN CURRENT_DATE BETWEEN start_date AND end_date THEN 'Active'
          ELSE 'Upcoming'
        END
        WHERE status IS NULL;
      `);

      await pool.query(`
        UPDATE Enrollments e
        SET grade_point = ROUND(CAST(7.5 + random() * 2.5 AS numeric), 2)
        FROM Classes cl
        JOIN Semesters s ON cl.semester_id = s.semester_id
        WHERE e.class_id = cl.class_id
          AND e.grade_point IS NULL
          AND (LOWER(COALESCE(s.status, '')) = 'completed' OR s.end_date < CURRENT_DATE);
      `);

      await pool.query(`
        UPDATE Recruiters
        SET min_gpa_required = CASE
          WHEN company_id % 3 = 0 THEN 6.5
          WHEN company_id % 3 = 1 THEN 7.5
          ELSE 8.5
        END
        WHERE min_gpa_required IS NULL;
      `);
    })().catch((err) => {
      ensurePromise = null;
      throw err;
    });
  }
  return ensurePromise;
}

function _resetSchemaEnsureForTests() {
  ensurePromise = null;
}

module.exports = {
  ensureResearchColumns,
  _resetSchemaEnsureForTests,
};
