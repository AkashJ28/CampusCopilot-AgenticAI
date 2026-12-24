const express = require("express");
const router = express.Router();
const pool = require("../db");
const { ensureResearchColumns } = require("../services/schemaEnsure");

function parsePositiveInt(raw) {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : null;
}

// Placement Eligibility Route
router.get("/eligibility/:studentId", async (req, res) => {
  const studentId = parsePositiveInt(req.params.studentId);
  if (!studentId) {
    return res.status(400).json({ error: "Invalid studentId." });
  }

  try {
    await ensureResearchColumns();

    const studentCheck = await pool.query(
      "SELECT 1 FROM Students WHERE student_id = $1 AND is_active = TRUE",
      [studentId]
    );
    if (studentCheck.rows.length === 0) {
      return res.status(404).json({ error: "Active student not found." });
    }

    // 1. Calculate the student's CGPA across active courses/classes
    const cgpaRes = await pool.query(
      `SELECT ROUND(AVG(e.grade_point), 2) AS cgpa
       FROM Enrollments e
       JOIN Classes cl ON e.class_id = cl.class_id
       JOIN Courses crs ON cl.course_id = crs.course_id
       WHERE e.student_id = $1 AND cl.is_active = TRUE AND crs.is_active = TRUE`,
      [studentId]
    );

    let student_cgpa = 0.0;
    if (cgpaRes.rows.length > 0 && cgpaRes.rows[0].cgpa !== null) {
      student_cgpa = parseFloat(cgpaRes.rows[0].cgpa);
    }

    // 2. Fetch eligible recruiters
    const recruitersRes = await pool.query(
      `SELECT company_id, company_name, job_roles, min_gpa_required
       FROM Recruiters
       WHERE is_active = TRUE AND COALESCE(min_gpa_required, 0) <= $1
       ORDER BY company_name`,
      [student_cgpa]
    );

    res.json({
      student_id: studentId,
      student_cgpa: student_cgpa,
      eligible_companies: recruitersRes.rows,
    });
  } catch (err) {
    console.error(
      `Error fetching eligibility for student ${studentId}:`,
      err.message
    );
    res.status(500).send("Server error calculating eligibility");
  }
});

module.exports = router;
