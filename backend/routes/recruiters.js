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

// Get all active recruiters (public catalog data)
router.get("/", async (req, res) => {
  try {
    const result = await pool.query(
      "SELECT company_id, company_name, job_roles FROM Recruiters WHERE is_active = TRUE ORDER BY company_name"
    );
    return res.json(result.rows);
  } catch (err) {
    logger.error("recruiters_list_error", {
      requestId: req.requestId,
      message: err.message,
    });
    return res.status(500).send("Server error fetching recruiters");
  }
});

// Get recruiter by ID (public catalog data)
router.get("/:id", async (req, res) => {
  const id = parsePositiveInt(req.params.id);
  if (!id) {
    return res.status(400).json({ error: "Invalid recruiter id." });
  }

  try {
    const result = await pool.query(
      "SELECT company_id, company_name, job_roles FROM Recruiters WHERE company_id = $1 AND is_active = TRUE",
      [id]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: "Active recruiter not found" });
    }
    return res.json(result.rows[0]);
  } catch (err) {
    logger.error("recruiters_get_error", {
      requestId: req.requestId,
      companyId: id,
      message: err.message,
    });
    return res.status(500).send("Server error fetching recruiter details");
  }
});

// Get placements for a recruiter (Admin sees all; Student scoped to own rows only; Professor denied)
router.get("/:id/placements", async (req, res) => {
  const id = parsePositiveInt(req.params.id);
  if (!id) {
    return res.status(400).json({ error: "Invalid recruiter id." });
  }

  const role = req.user?.role;
  const callerStudentId = parsePositiveInt(req.user?.studentId);
  if (role !== "Admin" && !(role === "Student" && callerStudentId)) {
    return res.status(403).json({ error: "Forbidden." });
  }

  try {
    const recruiterCheck = await pool.query(
      "SELECT 1 FROM Recruiters WHERE company_id = $1 AND is_active = TRUE",
      [id]
    );
    if (recruiterCheck.rows.length === 0) {
      return res.status(404).json({ error: "Active recruiter not found" });
    }

    let query = `
      SELECT p.placement_id, s.student_id, s.name as student_name, s.department, p.status, p.ctc_lpa
      FROM Placements AS p
      JOIN Students AS s ON p.student_id = s.student_id
      WHERE p.company_id = $1 AND s.is_active = TRUE
    `;
    const params = [id];
    if (role === "Student") {
      query += ` AND p.student_id = $2`;
      params.push(callerStudentId);
    }
    query += ` ORDER BY s.name;`;

    const result = await pool.query(query, params);
    return res.json(result.rows);
  } catch (err) {
    logger.error("recruiters_placements_error", {
      requestId: req.requestId,
      companyId: id,
      message: err.message,
    });
    return res.status(500).send("Server error fetching company placements");
  }
});

module.exports = router;
