const express = require("express");
const router = express.Router();
const pool = require("../db");
const logger = require("../utils/logger");

function parsePositiveInt(raw) {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function requireProfessorSelf(req, res) {
  if (req.user?.role !== "Professor") {
    res.status(403).json({ error: "Access denied. User is not a professor." });
    return null;
  }
  const professorId = parsePositiveInt(req.user?.professorId);
  if (!professorId) {
    res.status(403).json({ error: "Access denied. User is not a professor." });
    return null;
  }
  return professorId;
}

function canAccessProfessor(req, targetProfessorId) {
  if (req.user?.role === "Admin") return true;
  if (
    req.user?.role === "Professor" &&
    parsePositiveInt(req.user?.professorId) === targetProfessorId
  ) {
    return true;
  }
  return false;
}

// Get logged-in professor profile
router.get("/me", async (req, res) => {
  const professorId = requireProfessorSelf(req, res);
  if (!professorId) return;

  try {
    const result = await pool.query(
      "SELECT professor_id, name, department FROM professors WHERE professor_id = $1 AND is_active = TRUE",
      [professorId]
    );
    if (result.rows.length === 0) {
      return res
        .status(404)
        .json({ error: "Professor profile not found or inactive." });
    }
    return res.json(result.rows[0]);
  } catch (err) {
    logger.error("professors_me_error", {
      requestId: req.requestId,
      professorId,
      message: err.message,
    });
    return res.status(500).send("Server error fetching profile");
  }
});

// Get professor's own classes (optional semester filter)
router.get("/me/classes", async (req, res) => {
  const professorId = requireProfessorSelf(req, res);
  if (!professorId) return;

  const { semester_id } = req.query;
  let parsedSemesterId = null;
  if (semester_id !== undefined && semester_id !== "") {
    parsedSemesterId = parsePositiveInt(semester_id);
    if (!parsedSemesterId) {
      return res.status(400).json({ error: "Invalid semester_id." });
    }
  }

  try {
    let query = `
      SELECT cl.class_id, crs.course_name, crs.department, s.name AS semester_name
      FROM Classes AS cl
      JOIN Courses AS crs ON cl.course_id = crs.course_id
      JOIN Semesters AS s ON cl.semester_id = s.semester_id
      WHERE cl.professor_id = $1 AND cl.is_active = TRUE AND crs.is_active = TRUE
    `;
    const params = [professorId];
    let paramCount = 1;

    if (parsedSemesterId) {
      paramCount++;
      params.push(parsedSemesterId);
      query += ` AND cl.semester_id = $${paramCount}`;
    }
    query += ` ORDER BY s.start_date DESC, crs.course_name;`;

    const result = await pool.query(query, params);
    return res.json(result.rows);
  } catch (err) {
    logger.error("professors_me_classes_error", {
      requestId: req.requestId,
      professorId,
      message: err.message,
    });
    return res.status(500).send("Server error fetching classes");
  }
});

// Get professor's schedule (optional filters)
router.get("/me/schedule", async (req, res) => {
  const professorId = requireProfessorSelf(req, res);
  if (!professorId) return;

  const { semester_id, day } = req.query;
  let parsedSemesterId = null;
  if (semester_id !== undefined && semester_id !== "") {
    parsedSemesterId = parsePositiveInt(semester_id);
    if (!parsedSemesterId) {
      return res.status(400).json({ error: "Invalid semester_id." });
    }
  }

  try {
    let query = `
      SELECT crs.course_name, cs.day_of_week, cs.start_time, cs.end_time, cs.room, cl.class_id
      FROM ClassSchedule AS cs
      JOIN Classes AS cl ON cs.class_id = cl.class_id
      JOIN Courses AS crs ON cl.course_id = crs.course_id
      WHERE cl.professor_id = $1 AND cl.is_active = TRUE AND crs.is_active = TRUE
    `;
    const params = [professorId];
    let paramCount = 1;

    if (parsedSemesterId) {
      paramCount++;
      params.push(parsedSemesterId);
      query += ` AND cl.semester_id = $${paramCount}`;
    }
    if (day) {
      paramCount++;
      params.push(String(day).trim());
      query += ` AND LOWER(cs.day_of_week) = LOWER($${paramCount})`;
    }
    query += ` ORDER BY cs.start_time;`;

    const result = await pool.query(query, params);
    return res.json(result.rows);
  } catch (err) {
    logger.error("professors_me_schedule_error", {
      requestId: req.requestId,
      professorId,
      message: err.message,
    });
    return res.status(500).send("Server error fetching schedule");
  }
});

// Get specific professor profile by ID (Admin or owning Professor only)
router.get("/:id", async (req, res) => {
  const id = parsePositiveInt(req.params.id);
  if (!id) {
    return res.status(400).json({ error: "Invalid professor_id." });
  }
  if (!canAccessProfessor(req, id)) {
    return res.status(403).json({ error: "Forbidden." });
  }

  try {
    const result = await pool.query(
      "SELECT professor_id, name, department FROM professors WHERE professor_id = $1 AND is_active = TRUE",
      [id]
    );
    if (result.rows.length === 0) {
      return res
        .status(404)
        .json({ error: "Professor not found or inactive." });
    }
    return res.json(result.rows[0]);
  } catch (err) {
    logger.error("professors_profile_error", {
      requestId: req.requestId,
      professorId: id,
      message: err.message,
    });
    return res.status(500).send("Server error");
  }
});

// Get classes of a specific professor (Admin or owning Professor only)
router.get("/:id/classes", async (req, res) => {
  const id = parsePositiveInt(req.params.id);
  if (!id) {
    return res.status(400).json({ error: "Invalid professor_id." });
  }
  if (!canAccessProfessor(req, id)) {
    return res.status(403).json({ error: "Forbidden." });
  }

  const { semester_id } = req.query;
  let parsedSemesterId = null;
  if (semester_id !== undefined && semester_id !== "") {
    parsedSemesterId = parsePositiveInt(semester_id);
    if (!parsedSemesterId) {
      return res.status(400).json({ error: "Invalid semester_id." });
    }
  }

  try {
    let query = `
      SELECT cl.class_id, crs.course_name, crs.department, s.name AS semester_name
      FROM Classes AS cl
      JOIN Courses AS crs ON cl.course_id = crs.course_id
      JOIN Semesters AS s ON cl.semester_id = s.semester_id
      WHERE cl.professor_id = $1 AND cl.is_active = TRUE AND crs.is_active = TRUE
    `;
    const params = [id];
    let paramCount = 1;

    if (parsedSemesterId) {
      paramCount++;
      params.push(parsedSemesterId);
      query += ` AND cl.semester_id = $${paramCount}`;
    }
    query += ` ORDER BY s.start_date DESC, crs.course_name;`;

    const result = await pool.query(query, params);
    return res.json(result.rows);
  } catch (err) {
    logger.error("professors_classes_error", {
      requestId: req.requestId,
      professorId: id,
      message: err.message,
    });
    return res.status(500).send("Server error fetching classes");
  }
});

// Get schedule of a specific professor (Admin or owning Professor only)
router.get("/:id/schedule", async (req, res) => {
  const id = parsePositiveInt(req.params.id);
  if (!id) {
    return res.status(400).json({ error: "Invalid professor_id." });
  }
  if (!canAccessProfessor(req, id)) {
    return res.status(403).json({ error: "Forbidden." });
  }

  const { semester_id, day } = req.query;
  let parsedSemesterId = null;
  if (semester_id !== undefined && semester_id !== "") {
    parsedSemesterId = parsePositiveInt(semester_id);
    if (!parsedSemesterId) {
      return res.status(400).json({ error: "Invalid semester_id." });
    }
  }

  try {
    let query = `
      SELECT crs.course_name, cs.day_of_week, cs.start_time, cs.end_time, cs.room, cl.class_id
      FROM ClassSchedule AS cs
      JOIN Classes AS cl ON cs.class_id = cl.class_id
      JOIN Courses AS crs ON cl.course_id = crs.course_id
      WHERE cl.professor_id = $1 AND cl.is_active = TRUE AND crs.is_active = TRUE
    `;
    const params = [id];
    let paramCount = 1;

    if (parsedSemesterId) {
      paramCount++;
      params.push(parsedSemesterId);
      query += ` AND cl.semester_id = $${paramCount}`;
    }
    if (day) {
      paramCount++;
      params.push(String(day).trim());
      query += ` AND LOWER(cs.day_of_week) = LOWER($${paramCount})`;
    }
    query += ` ORDER BY cs.start_time;`;

    const result = await pool.query(query, params);
    return res.json(result.rows);
  } catch (err) {
    logger.error("professors_schedule_error", {
      requestId: req.requestId,
      professorId: id,
      message: err.message,
    });
    return res.status(500).send("Server error fetching schedule");
  }
});

module.exports = router;
