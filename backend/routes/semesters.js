const express = require("express");
const router = express.Router();
const pool = require("../db");
const { DateTime } = require("luxon");
const { ensureResearchColumns } = require("../services/schemaEnsure");

// Get current semester
router.get("/current", async (req, res) => {
  try {
    await ensureResearchColumns();
    const today = DateTime.now().toISODate();

    const semesterQuery = `
      SELECT semester_id, name, start_date, end_date, status
      FROM Semesters
      WHERE $1 BETWEEN start_date AND end_date
      LIMIT 1;
    `;
    const semesterResult = await pool.query(semesterQuery, [today]);

    if (semesterResult.rows.length > 0) {
      return res.json({ ...semesterResult.rows[0], is_current_by_date: true });
    }

    const fallbackResult = await pool.query(
      `SELECT semester_id, name, start_date, end_date, status
       FROM Semesters
       ORDER BY CASE WHEN status = 'Active' THEN 0 ELSE 1 END, end_date DESC
       LIMIT 1;`
    );

    if (fallbackResult.rows.length === 0) {
      return res
        .status(404)
        .json({ error: "No semesters found in the database." });
    }

    return res.json({ ...fallbackResult.rows[0], is_current_by_date: false });
  } catch (err) {
    console.error("Error getting current semester:", err.message);
    res.status(500).send("Server error");
  }
});

// Get all semesters
router.get("/", async (req, res) => {
  try {
    const result = await pool.query(
      "SELECT * FROM Semesters ORDER BY start_date DESC"
    );
    res.json(result.rows);
  } catch (err) {
    console.error("Error fetching semesters:", err.message);
    res.status(500).send("Server error");
  }
});

module.exports = router;
