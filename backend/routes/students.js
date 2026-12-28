const express = require("express");
const router = express.Router();
const pool = require("../db");
const { DateTime } = require("luxon");
const logger = require("../utils/logger");

function parsePositiveInt(raw) {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function requireStudentSelf(req, res) {
  if (req.user?.role !== "Student") {
    res.status(403).json({ error: "Access denied. Not a student." });
    return null;
  }
  const studentId = parsePositiveInt(req.user?.studentId);
  if (!studentId) {
    res.status(403).json({ error: "Access denied. Not a student." });
    return null;
  }
  return studentId;
}

function canAccessStudent(req, targetStudentId) {
  if (req.user?.role === "Admin") return true;
  if (
    req.user?.role === "Student" &&
    parsePositiveInt(req.user?.studentId) === targetStudentId
  ) {
    return true;
  }
  return false;
}

// Logged-in student profile
router.get("/me", async (req, res) => {
  const studentId = requireStudentSelf(req, res);
  if (!studentId) return;

  try {
    const result = await pool.query(
      "SELECT student_id, name, department, entry_date FROM students WHERE student_id = $1 AND is_active = TRUE",
      [studentId]
    );
    if (result.rows.length === 0) {
      return res
        .status(404)
        .json({ error: "Student profile not found or inactive." });
    }

    return res.json(result.rows[0]);
  } catch (err) {
    logger.error("students_me_error", {
      requestId: req.requestId,
      studentId,
      message: err.message,
    });
    return res.status(500).send("Server error fetching profile");
  }
});

// Logged-in student schedule
router.get("/me/schedule", async (req, res) => {
  const studentId = requireStudentSelf(req, res);
  if (!studentId) return;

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
      SELECT crs.course_name, cs.day_of_week, cs.start_time, cs.end_time, cs.room,
             p.name as professor_name, cl.class_id
      FROM ClassSchedule AS cs
      JOIN Classes AS cl ON cs.class_id = cl.class_id
      JOIN Courses AS crs ON cl.course_id = crs.course_id
      JOIN Enrollments AS e ON cl.class_id = e.class_id
      LEFT JOIN Professors AS p ON cl.professor_id = p.professor_id
      WHERE e.student_id = $1 AND cl.is_active = TRUE AND crs.is_active = TRUE
    `;
    const params = [studentId];
    let paramCount = 1;

    if (parsedSemesterId) {
      query += ` AND cl.semester_id = $${++paramCount}`;
      params.push(parsedSemesterId);
    }
    if (day) {
      query += ` AND LOWER(cs.day_of_week) = LOWER($${++paramCount})`;
      params.push(String(day).trim());
    }

    query += ` ORDER BY cs.start_time;`;
    const result = await pool.query(query, params);
    return res.json(result.rows);
  } catch (err) {
    logger.error("students_me_schedule_error", {
      requestId: req.requestId,
      studentId,
      message: err.message,
    });
    return res.status(500).send("Server error fetching schedule");
  }
});

// Logged-in student enrollments
router.get("/me/enrollments", async (req, res) => {
  const studentId = requireStudentSelf(req, res);
  if (!studentId) return;

  const entryDate = req.user?.entryDate;
  const { semester_id, relative_sem } = req.query;
  let targetSemesterId = null;

  if (semester_id !== undefined && semester_id !== "") {
    targetSemesterId = parsePositiveInt(semester_id);
    if (!targetSemesterId) {
      return res.status(400).json({ error: "Invalid semester_id." });
    }
  }

  try {
    if (relative_sem !== undefined && relative_sem !== "") {
      if (!entryDate) {
        return res
          .status(403)
          .json({ error: "Access denied or missing entry date." });
      }
      const rel = parsePositiveInt(relative_sem);
      if (!rel) {
        return res.status(400).json({ error: "Invalid relative_sem value." });
      }
      const offset = rel - 1;

      const semesterIdQuery = `
        SELECT semester_id FROM Semesters
        WHERE start_date >= $1 ORDER BY start_date OFFSET $2 LIMIT 1;
      `;
      const semRes = await pool.query(semesterIdQuery, [entryDate, offset]);
      if (semRes.rows.length === 0) {
        return res.status(404).json({
          error: `No semester found for relative_sem ${rel}.`,
        });
      }

      targetSemesterId = semRes.rows[0].semester_id;
    }

    let query = `
      SELECT crs.course_name, crs.credits, crs.department, cl.class_id,
             s.semester_id, s.name AS semester_name, s.status AS semester_status, e.grade_point
      FROM Enrollments AS e
      JOIN Classes AS cl ON e.class_id = cl.class_id
      JOIN Courses AS crs ON cl.course_id = crs.course_id
      JOIN Semesters AS s ON cl.semester_id = s.semester_id
      WHERE e.student_id = $1 AND cl.is_active = TRUE AND crs.is_active = TRUE
    `;
    const params = [studentId];
    let paramCount = 1;

    if (targetSemesterId) {
      query += ` AND cl.semester_id = $${++paramCount}`;
      params.push(targetSemesterId);
    }

    query += ` ORDER BY s.start_date DESC, crs.course_name;`;
    const result = await pool.query(query, params);
    return res.json(result.rows);
  } catch (err) {
    logger.error("students_me_enrollments_error", {
      requestId: req.requestId,
      studentId,
      message: err.message,
    });
    return res.status(500).send("Server error fetching enrollments");
  }
});

// Logged-in student placements
router.get("/me/placements", async (req, res) => {
  const studentId = requireStudentSelf(req, res);
  if (!studentId) return;

  try {
    const query = `
      SELECT r.company_name, p.status, p.ctc_lpa
      FROM Placements AS p
      JOIN Recruiters AS r ON p.company_id = r.company_id
      WHERE p.student_id = $1 AND r.is_active = TRUE
      ORDER BY r.company_name;
    `;
    const result = await pool.query(query, [studentId]);
    return res.json(result.rows);
  } catch (err) {
    logger.error("students_me_placements_error", {
      requestId: req.requestId,
      studentId,
      message: err.message,
    });
    return res.status(500).send("Server error fetching placements");
  }
});

// Logged-in student's current semester
router.get("/me/current-semester", async (req, res) => {
  const studentId = requireStudentSelf(req, res);
  if (!studentId) return;

  const entryDateString = req.user?.entryDate;
  if (!entryDateString) {
    return res
      .status(403)
      .json({ error: "Access denied or missing entry date." });
  }

  try {
    const today = DateTime.now().toISODate();
    const semesterResult = await pool.query(
      `SELECT semester_id, name, start_date
       FROM Semesters WHERE $1 BETWEEN start_date AND end_date;`,
      [today]
    );

    if (semesterResult.rows.length === 0) {
      return res.status(404).json({ error: "No current semester found." });
    }

    const currentSemester = semesterResult.rows[0];
    const studentEntryDate = DateTime.fromISO(String(entryDateString));
    const semesterStartDate =
      currentSemester.start_date instanceof Date
        ? DateTime.fromJSDate(currentSemester.start_date)
        : DateTime.fromISO(String(currentSemester.start_date));
    const diffInMonths = semesterStartDate.diff(
      studentEntryDate,
      "months"
    ).months;
    const relativeSemesterNumber = Math.floor(diffInMonths / 6 + 0.1) + 1;

    return res.json({
      current_semester_id: currentSemester.semester_id,
      current_semester_name: currentSemester.name,
      relative_semester_number: relativeSemesterNumber,
    });
  } catch (err) {
    logger.error("students_me_current_semester_error", {
      requestId: req.requestId,
      studentId,
      message: err.message,
    });
    return res.status(500).send("Server error calculating semester");
  }
});

// Student profile by ID (Admin or owning Student only)
router.get("/:id", async (req, res) => {
  const id = parsePositiveInt(req.params.id);
  if (!id) {
    return res.status(400).json({ error: "Invalid student_id." });
  }
  if (!canAccessStudent(req, id)) {
    return res.status(403).json({ error: "Forbidden." });
  }

  try {
    const studentRes = await pool.query(
      "SELECT student_id, name, department, entry_date FROM Students WHERE student_id = $1 AND is_active = TRUE",
      [id]
    );

    if (studentRes.rows.length === 0) {
      return res.status(404).json({ error: "Active student not found." });
    }

    const perfRes = await pool.query(
      `SELECT
         ROUND(AVG(e.grade_point), 2) AS cgpa,
         COALESCE(SUM(
           CASE
             WHEN (LOWER(COALESCE(s.status, '')) = 'completed' OR s.end_date < CURRENT_DATE)
                  AND (e.grade_point IS NULL OR e.grade_point >= 4.0)
             THEN crs.credits
             ELSE 0
           END
         ), 0)::int AS cleared_credits,
         COALESCE(SUM(crs.credits), 0)::int AS total_credits
       FROM Enrollments e
       JOIN Classes cl ON e.class_id = cl.class_id
       JOIN Courses crs ON cl.course_id = crs.course_id
       JOIN Semesters s ON cl.semester_id = s.semester_id
       WHERE e.student_id = $1 AND cl.is_active = TRUE AND crs.is_active = TRUE`,
      [id]
    );

    const student = studentRes.rows[0];
    const perf = perfRes.rows[0] || {};
    student.cgpa =
      perf.cgpa !== null && perf.cgpa !== undefined
        ? parseFloat(perf.cgpa)
        : 0.0;
    student.cleared_credits = Number(perf.cleared_credits) || 0;
    student.total_credits = Number(perf.total_credits) || 0;

    return res.json(student);
  } catch (err) {
    logger.error("students_profile_error", {
      requestId: req.requestId,
      studentId: id,
      message: err.message,
    });
    return res.status(500).send("Server error fetching profile");
  }
});

// Student schedule by ID (Admin or owning Student only)
router.get("/:id/schedule", async (req, res) => {
  const id = parsePositiveInt(req.params.id);
  if (!id) {
    return res.status(400).json({ error: "Invalid student_id." });
  }
  if (!canAccessStudent(req, id)) {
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
    const studentCheck = await pool.query(
      "SELECT 1 FROM Students WHERE student_id = $1 AND is_active = TRUE",
      [id]
    );
    if (studentCheck.rows.length === 0) {
      return res.status(404).json({ error: "Active student not found." });
    }

    let query = `
      SELECT crs.course_name, cs.day_of_week, cs.start_time, cs.end_time, cs.room,
             p.name as professor_name, cl.class_id
      FROM ClassSchedule AS cs
      JOIN Classes AS cl ON cs.class_id = cl.class_id
      JOIN Courses AS crs ON cl.course_id = crs.course_id
      JOIN Enrollments AS e ON cl.class_id = e.class_id
      LEFT JOIN Professors AS p ON cl.professor_id = p.professor_id
      WHERE e.student_id = $1 AND cl.is_active = TRUE AND crs.is_active = TRUE
    `;
    const params = [id];
    let paramCount = 1;
    if (parsedSemesterId) {
      query += ` AND cl.semester_id = $${++paramCount}`;
      params.push(parsedSemesterId);
    }
    if (day) {
      query += ` AND LOWER(cs.day_of_week) = LOWER($${++paramCount})`;
      params.push(String(day).trim());
    }

    query += ` ORDER BY cs.start_time;`;
    const result = await pool.query(query, params);
    return res.json(result.rows);
  } catch (err) {
    logger.error("students_schedule_error", {
      requestId: req.requestId,
      studentId: id,
      message: err.message,
    });
    return res.status(500).send("Server error fetching schedule");
  }
});

// Student enrollments by ID (Admin or owning Student only)
router.get("/:id/enrollments", async (req, res) => {
  const id = parsePositiveInt(req.params.id);
  if (!id) {
    return res.status(400).json({ error: "Invalid student_id." });
  }
  if (!canAccessStudent(req, id)) {
    return res.status(403).json({ error: "Forbidden." });
  }

  const { semester_id, status } = req.query;
  let parsedSemesterId = null;
  if (semester_id !== undefined && semester_id !== "") {
    parsedSemesterId = parsePositiveInt(semester_id);
    if (!parsedSemesterId) {
      return res.status(400).json({ error: "Invalid semester_id." });
    }
  }

  try {
    const studentCheck = await pool.query(
      "SELECT 1 FROM Students WHERE student_id = $1 AND is_active = TRUE",
      [id]
    );
    if (studentCheck.rows.length === 0) {
      return res.status(404).json({ error: "Active student not found." });
    }

    let query = `
      SELECT crs.course_name, crs.credits, crs.department, cl.class_id,
             s.semester_id, s.name AS semester_name, s.status AS semester_status, e.grade_point
      FROM Enrollments AS e
      JOIN Classes AS cl ON e.class_id = cl.class_id
      JOIN Courses AS crs ON cl.course_id = crs.course_id
      JOIN Semesters AS s ON cl.semester_id = s.semester_id
      WHERE e.student_id = $1 AND cl.is_active = TRUE AND crs.is_active = TRUE
    `;
    const params = [id];
    let paramCount = 1;
    if (parsedSemesterId) {
      query += ` AND cl.semester_id = $${++paramCount}`;
      params.push(parsedSemesterId);
    }
    if (status) {
      const normalizedStatus = String(status).trim().toLowerCase();
      if (normalizedStatus === "completed") {
        query += ` AND (LOWER(COALESCE(s.status, '')) = 'completed' OR s.end_date < CURRENT_DATE)`;
      } else {
        query += ` AND LOWER(s.status) = LOWER($${++paramCount})`;
        params.push(String(status).trim());
      }
    }

    query += ` ORDER BY s.start_date DESC, crs.course_name;`;
    const result = await pool.query(query, params);
    return res.json(result.rows);
  } catch (err) {
    logger.error("students_enrollments_error", {
      requestId: req.requestId,
      studentId: id,
      message: err.message,
    });
    return res.status(500).send("Server error fetching enrollments");
  }
});

// Student placement applications by ID (Admin or owning Student only)
router.get("/:id/placements", async (req, res) => {
  const id = parsePositiveInt(req.params.id);
  if (!id) {
    return res.status(400).json({ error: "Invalid student_id." });
  }
  if (!canAccessStudent(req, id)) {
    return res.status(403).json({ error: "Forbidden." });
  }

  try {
    const studentCheck = await pool.query(
      "SELECT 1 FROM Students WHERE student_id = $1 AND is_active = TRUE",
      [id]
    );
    if (studentCheck.rows.length === 0) {
      return res.status(404).json({ error: "Active student not found." });
    }

    const query = `
      SELECT r.company_id, r.company_name, r.job_roles, p.status, p.ctc_lpa
      FROM Placements AS p
      JOIN Recruiters AS r ON p.company_id = r.company_id
      WHERE p.student_id = $1 AND r.is_active = TRUE
      ORDER BY r.company_name;
    `;
    const result = await pool.query(query, [id]);
    return res.json(result.rows);
  } catch (err) {
    logger.error("students_placements_error", {
      requestId: req.requestId,
      studentId: id,
      message: err.message,
    });
    return res.status(500).send("Server error fetching placements");
  }
});

module.exports = router;
