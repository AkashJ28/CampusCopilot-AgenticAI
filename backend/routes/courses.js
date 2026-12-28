const express = require("express");
const router = express.Router();
const pool = require("../db");
const logger = require("../utils/logger");

const ALLOWED_ROLES = new Set(["Student", "Professor", "Admin"]);

function parsePositiveInt(raw) {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function requireAnyRole(req, res, next) {
  if (!ALLOWED_ROLES.has(req.user?.role)) {
    return res.status(403).json({ error: "Forbidden." });
  }
  return next();
}

router.use(requireAnyRole);

// Get all active courses (optional filter by department)
router.get("/", async (req, res) => {
  const { department } = req.query;
  try {
    let query = `
      SELECT c.course_id, c.course_name, c.credits, c.department
      FROM Courses AS c
      WHERE c.is_active = TRUE
    `;
    const params = [];

    if (typeof department === "string" && department.trim().length > 0) {
      params.push(department.trim());
      query += ` AND c.department = $1`;
    }

    query += ` ORDER BY c.department, c.course_name;`;

    const result = await pool.query(query, params);
    return res.json(result.rows);
  } catch (err) {
    logger.error("courses_list_error", {
      requestId: req.requestId,
      message: err.message,
    });
    return res.status(500).send("Server error fetching courses");
  }
});

// Search active courses by keyword
router.get("/search", async (req, res) => {
  const { q } = req.query;

  if (typeof q !== "string" || q.trim().length === 0 || q.trim().length > 100) {
    return res
      .status(400)
      .json({ error: "Search query parameter 'q' is required (1-100 chars)." });
  }

  try {
    const query = `
      SELECT c.course_id, c.course_name, c.department
      FROM Courses c
      WHERE c.course_name ILIKE $1 AND c.is_active = TRUE
      ORDER BY c.course_name;
    `;
    const result = await pool.query(query, [`%${q.trim()}%`]);
    return res.json(result.rows);
  } catch (err) {
    logger.error("courses_search_error", {
      requestId: req.requestId,
      message: err.message,
    });
    return res.status(500).send("Server error searching courses");
  }
});

// Get details of a single active course
router.get("/:id", async (req, res) => {
  const id = parsePositiveInt(req.params.id);
  if (!id) {
    return res.status(400).json({ error: "Invalid course_id." });
  }

  try {
    const semesterResult = await pool.query(`
      SELECT semester_id FROM Semesters
      WHERE CURRENT_DATE BETWEEN start_date AND end_date LIMIT 1;
    `);
    const currentSemesterId =
      semesterResult.rows.length > 0
        ? semesterResult.rows[0].semester_id
        : null;

    let query = `
      SELECT
        c.course_id, c.course_name, c.credits, c.department,
        p.professor_id, p.name as professor_name,
        s.semester_id, s.name as semester_name
      FROM Courses AS c
      LEFT JOIN Classes cl ON c.course_id = cl.course_id AND cl.is_active = TRUE
      LEFT JOIN Professors p ON cl.professor_id = p.professor_id AND p.is_active = TRUE
      LEFT JOIN Semesters s ON cl.semester_id = s.semester_id
      WHERE c.course_id = $1 AND c.is_active = TRUE
    `;
    const params = [id];

    if (currentSemesterId) {
      query += ` AND (cl.semester_id = $2 OR cl.semester_id IS NULL)`;
      params.push(currentSemesterId);
    }
    query += ` ORDER BY s.start_date DESC NULLS LAST LIMIT 1;`;

    const result = await pool.query(query, params);

    if (result.rows.length === 0) {
      const courseExistsResult = await pool.query(
        "SELECT course_id, course_name, credits, department FROM Courses WHERE course_id = $1 AND is_active = TRUE",
        [id]
      );
      if (courseExistsResult.rows.length > 0) {
        return res.json({
          ...courseExistsResult.rows[0],
          professor_name: null,
          semester_name: null,
        });
      }
      return res.status(404).json({ error: "Active course not found." });
    }
    return res.json(result.rows[0]);
  } catch (err) {
    logger.error("courses_get_error", {
      requestId: req.requestId,
      courseId: id,
      message: err.message,
    });
    return res.status(500).send("Server error fetching course details");
  }
});

// Get class schedule for a course (non-PII catalog data)
router.get("/classes/:class_id/schedule", async (req, res) => {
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
    return res.json(result.rows);
  } catch (err) {
    logger.error("courses_class_schedule_error", {
      requestId: req.requestId,
      classId,
      message: err.message,
    });
    return res.status(500).send("Server error fetching class schedule");
  }
});

module.exports = router;
