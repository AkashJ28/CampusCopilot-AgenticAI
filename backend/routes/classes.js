const express = require("express");
const router = express.Router();
const pool = require("../db");

function parsePositiveInt(raw) {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : null;
}

// Get weekly schedule for a specific active class offering
router.get("/:class_id/schedule", async (req, res) => {
  const classId = parsePositiveInt(req.params.class_id);
  if (!classId) {
    return res.status(400).json({ error: "Invalid class_id." });
  }

  try {
    const classCheck = await pool.query(
      "SELECT 1 FROM Classes WHERE class_id = $1 AND is_active = TRUE",
      [classId]
    );
    if (classCheck.rows.length === 0) {
      return res
        .status(404)
        .json({ error: "Active class offering not found." });
    }

    const query = `
      SELECT cs.day_of_week, cs.start_time, cs.end_time, cs.room
      FROM ClassSchedule AS cs
      WHERE cs.class_id = $1
      ORDER BY
        CASE cs.day_of_week
          WHEN 'Monday' THEN 1
          WHEN 'Tuesday' THEN 2
          WHEN 'Wednesday' THEN 3
          WHEN 'Thursday' THEN 4
          WHEN 'Friday' THEN 5
          ELSE 6 END,
        cs.start_time;
    `;
    const result = await pool.query(query, [classId]);
    res.json(result.rows);
  } catch (err) {
    console.error(
      `Error fetching schedule for class ID ${classId}:`,
      err.message
    );
    res.status(500).send("Server error fetching class schedule");
  }
});

// Get enrolled active students for a specific active class offering
router.get("/:class_id/students", async (req, res) => {
  const classId = parsePositiveInt(req.params.class_id);
  if (!classId) {
    return res.status(400).json({ error: "Invalid class_id." });
  }

  try {
    const classCheck = await pool.query(
      `SELECT cl.class_id, crs.course_name, s.name AS semester_name
       FROM Classes cl
       JOIN Courses crs ON cl.course_id = crs.course_id
       JOIN Semesters s ON cl.semester_id = s.semester_id
       WHERE cl.class_id = $1 AND cl.is_active = TRUE AND crs.is_active = TRUE`,
      [classId]
    );
    if (classCheck.rows.length === 0) {
      return res
        .status(404)
        .json({ error: "Active class offering not found." });
    }

    const result = await pool.query(
      `SELECT st.student_id, st.name, st.department, st.entry_date
       FROM Enrollments e
       JOIN Students st ON e.student_id = st.student_id
       WHERE e.class_id = $1 AND st.is_active = TRUE
       ORDER BY st.name;`,
      [classId]
    );

    res.json({
      class_id: classCheck.rows[0].class_id,
      course_name: classCheck.rows[0].course_name,
      semester_name: classCheck.rows[0].semester_name,
      students: result.rows,
    });
  } catch (err) {
    console.error(
      `Error fetching students for class ID ${classId}:`,
      err.message
    );
    res.status(500).send("Server error fetching class students");
  }
});

module.exports = router;
