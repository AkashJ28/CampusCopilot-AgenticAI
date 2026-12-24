const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");

const pool = require("../db");
const schemaEnsure = require("../services/schemaEnsure");
const app = require("../index");

function startTestServer(expressApp) {
  return new Promise((resolve) => {
    const server = http.createServer(expressApp);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

test("academic routes: CGPA/cleared_credits, student placements, eligibility, classes, and current semester", async (t) => {
  const origQuery = pool.query.bind(pool);
  const origSecret = process.env.INTERNAL_API_SECRET;

  t.after(() => {
    pool.query = origQuery;
    if (origSecret === undefined) {
      delete process.env.INTERNAL_API_SECRET;
    } else {
      process.env.INTERNAL_API_SECRET = origSecret;
    }
    schemaEnsure._resetSchemaEnsureForTests();
  });

  delete process.env.INTERNAL_API_SECRET;
  schemaEnsure._resetSchemaEnsureForTests();

  const queries = [];
  pool.query = async (sql, params) => {
    const text = String(sql);
    queries.push({ text, params });

    if (
      text.includes("ALTER TABLE Enrollments") ||
      text.includes("UPDATE Semesters") ||
      text.includes("UPDATE Enrollments") ||
      text.includes("UPDATE Recruiters")
    ) {
      return { rows: [], rowCount: 0 };
    }

    // Student lookup
    if (text.includes("SELECT student_id, name, department, entry_date FROM Students")) {
      if (params[0] === 999) return { rows: [] };
      return {
        rows: [{ student_id: 4, name: "Priya Sharma", department: "Computer Science", entry_date: "2022-08-15" }],
      };
    }

    // Student active check
    if (text.includes("SELECT 1 FROM Students WHERE student_id = $1")) {
      if (params[0] === 999) return { rows: [] };
      return { rows: [{ "?column?": 1 }] };
    }

    // CGPA + cleared_credits
    if (text.includes("cleared_credits")) {
      return {
        rows: [{ cgpa: "8.75", cleared_credits: 20, total_credits: 24 }],
      };
    }

    // Student enrollments with credits
    if (text.includes("crs.credits") && text.includes("FROM Enrollments AS e")) {
      return {
        rows: [
          {
            course_name: "Data Structures",
            credits: 4,
            department: "Computer Science",
            class_id: 1,
            semester_id: 1,
            semester_name: "Fall 2025",
            semester_status: "Completed",
            grade_point: "9.00",
          },
        ],
      };
    }

    // Student placements
    if (text.includes("FROM Placements AS p")) {
      return {
        rows: [
          {
            company_id: 1,
            company_name: "Acme Corp",
            job_roles: "SDE-1",
            status: "Interviewing",
            ctc_lpa: "18.00",
          },
        ],
      };
    }

    // Eligibility CGPA + Recruiters
    if (text.includes("ROUND(AVG(e.grade_point), 2) AS cgpa")) {
      return { rows: [{ cgpa: "8.75" }] };
    }
    if (text.includes("FROM Recruiters") && text.includes("min_gpa_required")) {
      return {
        rows: [
          { company_id: 1, company_name: "Acme Corp", job_roles: "SDE-1", min_gpa_required: "7.50" },
        ],
      };
    }

    // Classes routes
    if (text.includes("SELECT 1 FROM Classes WHERE class_id = $1")) {
      return { rows: [{ "?column?": 1 }] };
    }
    if (text.includes("FROM ClassSchedule AS cs") && text.includes("WHERE cs.class_id = $1")) {
      return {
        rows: [{ day_of_week: "Monday", start_time: "09:00:00", end_time: "10:00:00", room: "C-101" }],
      };
    }
    if (text.includes("SELECT cl.class_id, crs.course_name, s.name AS semester_name")) {
      return {
        rows: [{ class_id: 1, course_name: "Data Structures", semester_name: "Fall 2025" }],
      };
    }
    if (text.includes("SELECT st.student_id, st.name, st.department, st.entry_date")) {
      return {
        rows: [{ student_id: 4, name: "Priya Sharma", department: "Computer Science", entry_date: "2022-08-15" }],
      };
    }

    // Semesters current + fallback
    if (text.includes("BETWEEN start_date AND end_date")) {
      return { rows: [] };
    }
    if (text.includes("FROM Semesters") && text.includes("status = 'Active'")) {
      return {
        rows: [{ semester_id: 2, name: "Spring 2026", start_date: "2026-01-10", end_date: "2026-05-18", status: "Active" }],
      };
    }

    return { rows: [] };
  };

  const { server, baseUrl } = await startTestServer(app);
  t.after(() => server.close());

  // 1. GET /api/students/:id includes cgpa & cleared_credits
  const profileRes = await fetch(`${baseUrl}/api/students/4`);
  assert.equal(profileRes.status, 200);
  const profile = await profileRes.json();
  assert.equal(profile.cgpa, 8.75);
  assert.equal(profile.cleared_credits, 20);
  assert.equal(profile.total_credits, 24);

  // Invalid ID -> 400
  const badIdRes = await fetch(`${baseUrl}/api/students/notanumber`);
  assert.equal(badIdRes.status, 400);

  // 2. GET /api/students/:id/enrollments includes credits
  const enrlRes = await fetch(`${baseUrl}/api/students/4/enrollments?status=Completed`);
  assert.equal(enrlRes.status, 200);
  const enrl = await enrlRes.json();
  assert.equal(enrl[0].credits, 4);
  assert.equal(enrl[0].course_name, "Data Structures");

  // 3. GET /api/students/:id/placements works (previously 404)
  const placementsRes = await fetch(`${baseUrl}/api/students/4/placements`);
  assert.equal(placementsRes.status, 200);
  const placements = await placementsRes.json();
  assert.equal(placements[0].company_name, "Acme Corp");
  assert.equal(placements[0].status, "Interviewing");

  // Missing student placements -> 404
  const missingStudentPlacements = await fetch(`${baseUrl}/api/students/999/placements`);
  assert.equal(missingStudentPlacements.status, 404);

  // 4. GET /api/placements/eligibility/:studentId works
  const eligRes = await fetch(`${baseUrl}/api/placements/eligibility/4`);
  assert.equal(eligRes.status, 200);
  const elig = await eligRes.json();
  assert.equal(elig.student_cgpa, 8.75);
  assert.equal(elig.eligible_companies[0].company_name, "Acme Corp");

  // 5. GET /api/classes/:class_id/schedule and /students work (previously 404)
  const classSchedRes = await fetch(`${baseUrl}/api/classes/1/schedule`);
  assert.equal(classSchedRes.status, 200);
  const classSched = await classSchedRes.json();
  assert.equal(classSched[0].room, "C-101");

  const classStudentsRes = await fetch(`${baseUrl}/api/classes/1/students`);
  assert.equal(classStudentsRes.status, 200);
  const classStudents = await classStudentsRes.json();
  assert.equal(classStudents.course_name, "Data Structures");
  assert.equal(classStudents.students[0].name, "Priya Sharma");

  // 6. GET /api/semesters/current falls back gracefully between semesters
  const semRes = await fetch(`${baseUrl}/api/semesters/current`);
  assert.equal(semRes.status, 200);
  const sem = await semRes.json();
  assert.equal(sem.name, "Spring 2026");
  assert.equal(sem.is_current_by_date, false);
});
