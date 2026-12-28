const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");

process.env.NODE_ENV = "test";
process.env.JWT_SECRET = process.env.JWT_SECRET || "test-jwt-secret-for-suite-123456";

const pool = require("../db");
const schemaEnsure = require("../services/schemaEnsure");
const channelService = require("../services/channelService");
const authMiddleware = require("../middleware/authMiddleware");
const internalAuthMiddleware = require("../middleware/internalAuthMiddleware");
const app = require("../index");

const TEST_INTERNAL_KEY = "test-internal-secret-xyz";
const TEST_JWT_SECRET = process.env.JWT_SECRET;

function startTestServer(expressApp) {
  return new Promise((resolve) => {
    const server = http.createServer(expressApp);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

function signToken(payload, { algorithm = "HS256", expiresIn = "5m", secret = TEST_JWT_SECRET } = {}) {
  const opts = { algorithm };
  if (expiresIn !== null) opts.expiresIn = expiresIn;
  return jwt.sign(payload, secret, opts);
}

function internalHeaders(token, key = TEST_INTERNAL_KEY) {
  const h = {};
  if (key !== null) h["X-Internal-Key"] = key;
  if (token !== null) h.Authorization = `Bearer ${token}`;
  return h;
}

function createFakeReqRes({ headers = {}, originalUrl = "/test", method = "GET" } = {}) {
  const normalizedHeaders = {};
  for (const [k, v] of Object.entries(headers)) {
    normalizedHeaders[k.toLowerCase()] = v;
  }
  const req = {
    headers: normalizedHeaders,
    originalUrl,
    method,
    requestId: "req_unit_1",
    header(name) {
      return normalizedHeaders[name.toLowerCase()];
    },
  };
  let statusCode = 200;
  let body = null;
  let nextCalled = false;
  const res = {
    status(code) {
      statusCode = code;
      return res;
    },
    json(data) {
      body = data;
      return res;
    },
  };
  const next = () => {
    nextCalled = true;
  };
  return {
    req,
    res,
    next,
    getState: () => ({ statusCode, body, nextCalled }),
  };
}

function installAcademicMockDb() {
  const queries = [];
  pool.query = async (sql, params = []) => {
    const text = String(sql);
    queries.push({ text, params });

    // M2: internalAuthMiddleware live token_version + is_active check
    if (text.includes("SELECT COALESCE(token_version, 0) AS token_version, is_active FROM Users")) {
      return { rows: [{ token_version: 0, is_active: true }] };
    }

    // Student lookup
    if (text.includes("SELECT student_id, name, department, entry_date FROM Students")) {
      if (params[0] === 999) return { rows: [] };
      return {
        rows: [
          {
            student_id: params[0],
            name: "Priya Sharma",
            department: "Computer Science",
            entry_date: "2022-08-15",
          },
        ],
      };
    }
    if (text.includes("FROM students WHERE student_id = $1")) {
      return {
        rows: [
          {
            student_id: params[0],
            name: "Priya Sharma",
            department: "Computer Science",
            entry_date: "2022-08-15",
          },
        ],
      };
    }
    if (text.includes("SELECT 1 FROM Students WHERE student_id = $1")) {
      if (params[0] === 999) return { rows: [] };
      return { rows: [{ "?column?": 1 }] };
    }

    // CGPA + cleared_credits
    if (text.includes("cleared_credits")) {
      return { rows: [{ cgpa: "8.75", cleared_credits: 20, total_credits: 24 }] };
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
    if (text.includes("FROM Placements AS p") && text.includes("JOIN Recruiters AS r")) {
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

    // Recruiter placements
    if (text.includes("SELECT 1 FROM Recruiters WHERE company_id = $1")) {
      if (params[0] === 999) return { rows: [] };
      return { rows: [{ "?column?": 1 }] };
    }
    if (text.includes("FROM Placements AS p") && text.includes("JOIN Students AS s")) {
      if (text.includes("AND p.student_id = $2")) {
        return {
          rows: [
            {
              placement_id: 10,
              student_id: params[1],
              student_name: "Priya Sharma",
              department: "Computer Science",
              status: "Selected",
              ctc_lpa: "22.00",
            },
          ],
        };
      }
      return {
        rows: [
          { placement_id: 10, student_id: 4, student_name: "Priya Sharma", department: "CS", status: "Selected", ctc_lpa: "22.00" },
          { placement_id: 11, student_id: 5, student_name: "Rohan Verma", department: "CS", status: "Interviewing", ctc_lpa: "18.00" },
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

    // Professors
    if (text.includes("FROM professors WHERE professor_id = $1")) {
      return {
        rows: [{ professor_id: params[0], name: "Dr. Rao", department: "Computer Science" }],
      };
    }
    if (text.includes("FROM Classes AS cl") && text.includes("WHERE cl.professor_id = $1")) {
      return {
        rows: [{ class_id: 1, course_name: "Data Structures", department: "CS", semester_name: "Fall 2025" }],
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
    if (text.includes("SELECT cl.class_id, cl.professor_id, crs.course_name, s.name AS semester_name")) {
      if (params[0] === 999) return { rows: [] };
      const ownerId = params[0] === 2 ? 99 : 7;
      return {
        rows: [{ class_id: params[0], professor_id: ownerId, course_name: "Data Structures", semester_name: "Fall 2025" }],
      };
    }
    if (text.includes("SELECT st.student_id, st.name, st.department, st.entry_date")) {
      return {
        rows: [{ student_id: 4, name: "Priya Sharma", department: "Computer Science", entry_date: "2022-08-15" }],
      };
    }

    // Schedule for student/professor
    if (text.includes("FROM ClassSchedule AS cs")) {
      return {
        rows: [{ course_name: "Data Structures", day_of_week: "Monday", start_time: "09:00:00", end_time: "10:00:00", room: "C-101", class_id: 1 }],
      };
    }

    // Semesters current + fallback
    if (text.includes("WHERE $1 BETWEEN start_date AND end_date")) {
      if (text.includes("semester_id, name, start_date\n       FROM Semesters")) {
        return {
          rows: [{ semester_id: 2, name: "Spring 2026", start_date: new Date("2026-01-10T00:00:00Z") }],
        };
      }
      return { rows: [] };
    }
    if (text.includes("FROM Semesters") && text.includes("status = 'Active'")) {
      return {
        rows: [{ semester_id: 2, name: "Spring 2026", start_date: "2026-01-10", end_date: "2026-05-18", status: "Active" }],
      };
    }

    // Courses
    if (text.includes("FROM Courses AS c") && text.includes("WHERE c.is_active = TRUE")) {
      return { rows: [{ course_id: 1, course_name: "Data Structures", credits: 4, department: "CS" }] };
    }

    return { rows: [] };
  };
  return queries;
}

test("C4 & M2: internalAuthMiddleware fails closed outside test, enforces X-Internal-Key, HS256 JWT, and live DB token_version", async () => {
  const origSecret = process.env.INTERNAL_API_SECRET;
  const origEnv = process.env.NODE_ENV;
  const origJwt = process.env.JWT_SECRET;
  const origQuery = pool.query;

  try {
    process.env.JWT_SECRET = TEST_JWT_SECRET;
    pool.query = async () => ({ rows: [{ token_version: 0, is_active: true }] });
    const validToken = signToken({ userId: 10, role: "Student", studentId: 4, tokenVersion: 0 });

    // 1. Unset INTERNAL_API_SECRET in production -> 503
    delete process.env.INTERNAL_API_SECRET;
    process.env.NODE_ENV = "production";
    let ctx = createFakeReqRes({ headers: { Authorization: `Bearer ${validToken}` } });
    await internalAuthMiddleware(ctx.req, ctx.res, ctx.next);
    assert.equal(ctx.getState().statusCode, 503);
    assert.equal(ctx.getState().nextCalled, false);

    // 2. Unset INTERNAL_API_SECRET in development -> 503
    process.env.NODE_ENV = "development";
    ctx = createFakeReqRes({ headers: { Authorization: `Bearer ${validToken}` } });
    await internalAuthMiddleware(ctx.req, ctx.res, ctx.next);
    assert.equal(ctx.getState().statusCode, 503);

    // 3. Unset INTERNAL_API_SECRET in test -> bypasses X-Internal-Key ONLY, still enforces JWT
    process.env.NODE_ENV = "test";
    ctx = createFakeReqRes({ headers: {} });
    await internalAuthMiddleware(ctx.req, ctx.res, ctx.next);
    assert.equal(ctx.getState().statusCode, 401);

    ctx = createFakeReqRes({ headers: { Authorization: `Bearer ${validToken}` } });
    await internalAuthMiddleware(ctx.req, ctx.res, ctx.next);
    assert.equal(ctx.getState().nextCalled, true);
    assert.equal(ctx.req.user.studentId, 4);

    // 4. Configured secret: wrong key -> 403
    process.env.INTERNAL_API_SECRET = TEST_INTERNAL_KEY;
    ctx = createFakeReqRes({
      headers: { "X-Internal-Key": "wrong-key", Authorization: `Bearer ${validToken}` },
    });
    await internalAuthMiddleware(ctx.req, ctx.res, ctx.next);
    assert.equal(ctx.getState().statusCode, 403);

    // 5. Missing Authorization / non-Bearer prefix / wrong alg / missing exp -> 401
    ctx = createFakeReqRes({ headers: { "X-Internal-Key": TEST_INTERNAL_KEY } });
    await internalAuthMiddleware(ctx.req, ctx.res, ctx.next);
    assert.equal(ctx.getState().statusCode, 401);

    ctx = createFakeReqRes({
      headers: { "X-Internal-Key": TEST_INTERNAL_KEY, Authorization: `Token ${validToken}` },
    });
    await internalAuthMiddleware(ctx.req, ctx.res, ctx.next);
    assert.equal(ctx.getState().statusCode, 401);

    const hs384Token = signToken({ userId: 10, role: "Student", studentId: 4 }, { algorithm: "HS384" });
    ctx = createFakeReqRes({
      headers: { "X-Internal-Key": TEST_INTERNAL_KEY, Authorization: `Bearer ${hs384Token}` },
    });
    await internalAuthMiddleware(ctx.req, ctx.res, ctx.next);
    assert.equal(ctx.getState().statusCode, 401);

    const noExpToken = signToken({ userId: 10, role: "Student", studentId: 4 }, { expiresIn: null });
    ctx = createFakeReqRes({
      headers: { "X-Internal-Key": TEST_INTERNAL_KEY, Authorization: `Bearer ${noExpToken}` },
    });
    await internalAuthMiddleware(ctx.req, ctx.res, ctx.next);
    assert.equal(ctx.getState().statusCode, 401);

    // 6. M2: stale tokenVersion and inactive user rejected with 401
    pool.query = async () => ({ rows: [{ token_version: 2, is_active: true }] });
    ctx = createFakeReqRes({
      headers: { "X-Internal-Key": TEST_INTERNAL_KEY, Authorization: `Bearer ${validToken}` },
    });
    await internalAuthMiddleware(ctx.req, ctx.res, ctx.next);
    assert.equal(ctx.getState().statusCode, 401);

    pool.query = async () => ({ rows: [{ token_version: 0, is_active: false }] });
    ctx = createFakeReqRes({
      headers: { "X-Internal-Key": TEST_INTERNAL_KEY, Authorization: `Bearer ${validToken}` },
    });
    await internalAuthMiddleware(ctx.req, ctx.res, ctx.next);
    assert.equal(ctx.getState().statusCode, 401);

    // 7. Unset JWT_SECRET -> 401
    delete process.env.JWT_SECRET;
    ctx = createFakeReqRes({
      headers: { "X-Internal-Key": TEST_INTERNAL_KEY, Authorization: `Bearer ${validToken}` },
    });
    await internalAuthMiddleware(ctx.req, ctx.res, ctx.next);
    assert.equal(ctx.getState().statusCode, 401);
  } finally {
    pool.query = origQuery;
    if (origSecret === undefined) delete process.env.INTERNAL_API_SECRET;
    else process.env.INTERNAL_API_SECRET = origSecret;
    process.env.NODE_ENV = origEnv;
    process.env.JWT_SECRET = origJwt;
  }
});

test("academic routes + C5 + H11 + H13: BOLA enforcement, /me routes, and zero runtime DDL", async (t) => {
  const origQuery = pool.query.bind(pool);
  const origSecret = process.env.INTERNAL_API_SECRET;
  const origEnv = process.env.NODE_ENV;

  t.after(() => {
    pool.query = origQuery;
    if (origSecret === undefined) delete process.env.INTERNAL_API_SECRET;
    else process.env.INTERNAL_API_SECRET = origSecret;
    process.env.NODE_ENV = origEnv;
  });

  process.env.NODE_ENV = "test";
  process.env.INTERNAL_API_SECRET = TEST_INTERNAL_KEY;
  process.env.JWT_SECRET = TEST_JWT_SECRET;

  const queries = installAcademicMockDb();
  const { server, baseUrl } = await startTestServer(app);
  t.after(() => server.close());

  const studentToken = signToken({
    userId: 10,
    role: "Student",
    studentId: 4,
    entryDate: "2022-08-15",
  });
  const profToken = signToken({ userId: 20, role: "Professor", professorId: 7 });
  const adminToken = signToken({ userId: 1, role: "Admin" });

  // H13: ensureResearchColumns is a safe no-op
  await schemaEnsure.ensureResearchColumns();
  assert.equal(queries.length, 0);

  // Student reads own profile -> 200
  const profileRes = await fetch(`${baseUrl}/api/students/4`, {
    headers: internalHeaders(studentToken),
  });
  assert.equal(profileRes.status, 200);
  const profile = await profileRes.json();
  assert.equal(profile.cgpa, 8.75);
  assert.equal(profile.cleared_credits, 20);
  assert.equal(profile.total_credits, 24);

  // Ensure no runtime DDL or random grade fabrication ran
  assert.equal(
    queries.some((q) => /ALTER TABLE|random\(\)/i.test(q.text)),
    false
  );

  // Invalid ID -> 400
  const badIdRes = await fetch(`${baseUrl}/api/students/notanumber`, {
    headers: internalHeaders(studentToken),
  });
  assert.equal(badIdRes.status, 400);

  // C5: cross-student reads -> 403
  assert.equal(
    (await fetch(`${baseUrl}/api/students/5`, { headers: internalHeaders(studentToken) })).status,
    403
  );
  assert.equal(
    (await fetch(`${baseUrl}/api/students/5/enrollments`, { headers: internalHeaders(studentToken) })).status,
    403
  );
  assert.equal(
    (await fetch(`${baseUrl}/api/students/5/schedule`, { headers: internalHeaders(studentToken) })).status,
    403
  );
  assert.equal(
    (await fetch(`${baseUrl}/api/students/5/placements`, { headers: internalHeaders(studentToken) })).status,
    403
  );
  assert.equal(
    (await fetch(`${baseUrl}/api/placements/eligibility/5`, { headers: internalHeaders(studentToken) })).status,
    403
  );

  // Professor cannot read student direct endpoints -> 403
  assert.equal(
    (await fetch(`${baseUrl}/api/students/4`, { headers: internalHeaders(profToken) })).status,
    403
  );

  // Admin reads student 999 -> 404 (not found after passing RBAC)
  assert.equal(
    (await fetch(`${baseUrl}/api/students/999/placements`, { headers: internalHeaders(adminToken) })).status,
    404
  );

  // Student reads own enrollments, placements, eligibility -> 200
  const enrlRes = await fetch(`${baseUrl}/api/students/4/enrollments?status=Completed`, {
    headers: internalHeaders(studentToken),
  });
  assert.equal(enrlRes.status, 200);
  assert.equal((await enrlRes.json())[0].credits, 4);

  const placementsRes = await fetch(`${baseUrl}/api/students/4/placements`, {
    headers: internalHeaders(studentToken),
  });
  assert.equal(placementsRes.status, 200);
  assert.equal((await placementsRes.json())[0].company_name, "Acme Corp");

  const eligRes = await fetch(`${baseUrl}/api/placements/eligibility/4`, {
    headers: internalHeaders(studentToken),
  });
  assert.equal(eligRes.status, 200);
  assert.equal((await eligRes.json()).student_cgpa, 8.75);

  // C5: professor endpoints
  assert.equal(
    (await fetch(`${baseUrl}/api/professors/7`, { headers: internalHeaders(studentToken) })).status,
    403
  );
  assert.equal(
    (await fetch(`${baseUrl}/api/professors/99`, { headers: internalHeaders(profToken) })).status,
    403
  );
  assert.equal(
    (await fetch(`${baseUrl}/api/professors/7`, { headers: internalHeaders(profToken) })).status,
    200
  );

  // C5: classes roster ownership
  const classSchedRes = await fetch(`${baseUrl}/api/classes/1/schedule`, {
    headers: internalHeaders(studentToken),
  });
  assert.equal(classSchedRes.status, 200);
  assert.equal((await classSchedRes.json())[0].room, "C-101");

  assert.equal(
    (await fetch(`${baseUrl}/api/classes/1/students`, { headers: internalHeaders(studentToken) })).status,
    403
  );
  assert.equal(
    (await fetch(`${baseUrl}/api/classes/2/students`, { headers: internalHeaders(profToken) })).status,
    403
  );
  const ownedClassStudents = await fetch(`${baseUrl}/api/classes/1/students`, {
    headers: internalHeaders(profToken),
  });
  assert.equal(ownedClassStudents.status, 200);
  assert.equal((await ownedClassStudents.json()).students[0].name, "Priya Sharma");

  assert.equal(
    (await fetch(`${baseUrl}/api/classes/2/students`, { headers: internalHeaders(adminToken) })).status,
    200
  );

  // C5: recruiter placements scoping
  assert.equal(
    (await fetch(`${baseUrl}/api/recruiters/1/placements`, { headers: internalHeaders(profToken) })).status,
    403
  );
  const studRecruiterPl = await fetch(`${baseUrl}/api/recruiters/1/placements`, {
    headers: internalHeaders(studentToken),
  });
  assert.equal(studRecruiterPl.status, 200);
  const studRecruiterRows = await studRecruiterPl.json();
  assert.equal(studRecruiterRows.length, 1);
  assert.equal(studRecruiterRows[0].student_id, 4);

  const adminRecruiterPl = await fetch(`${baseUrl}/api/recruiters/1/placements`, {
    headers: internalHeaders(adminToken),
  });
  assert.equal(adminRecruiterPl.status, 200);
  assert.equal((await adminRecruiterPl.json()).length, 2);

  // Bad integer ID validation on recruiters/courses
  assert.equal(
    (await fetch(`${baseUrl}/api/recruiters/abc`, { headers: internalHeaders(studentToken) })).status,
    400
  );
  assert.equal(
    (await fetch(`${baseUrl}/api/courses/abc`, { headers: internalHeaders(studentToken) })).status,
    400
  );
  assert.equal(
    (await fetch(`${baseUrl}/api/courses/classes/abc/schedule`, { headers: internalHeaders(studentToken) })).status,
    400
  );

  // Semesters current fallback
  const semRes = await fetch(`${baseUrl}/api/semesters/current`, {
    headers: internalHeaders(studentToken),
  });
  assert.equal(semRes.status, 200);
  const sem = await semRes.json();
  assert.equal(sem.name, "Spring 2026");
  assert.equal(sem.is_current_by_date, false);

  // H11: /me routes work with matching role and return 403 (never 500) for wrong role
  for (const path of ["/api/students/me", "/api/students/me/schedule", "/api/students/me/enrollments", "/api/students/me/placements", "/api/students/me/current-semester"]) {
    assert.equal(
      (await fetch(`${baseUrl}${path}`, { headers: internalHeaders(studentToken) })).status,
      200,
      `Expected 200 for student on ${path}`
    );
    assert.equal(
      (await fetch(`${baseUrl}${path}`, { headers: internalHeaders(profToken) })).status,
      403,
      `Expected 403 for professor on ${path}`
    );
  }
  for (const path of ["/api/professors/me", "/api/professors/me/classes", "/api/professors/me/schedule"]) {
    assert.equal(
      (await fetch(`${baseUrl}${path}`, { headers: internalHeaders(profToken) })).status,
      200,
      `Expected 200 for professor on ${path}`
    );
    assert.equal(
      (await fetch(`${baseUrl}${path}`, { headers: internalHeaders(studentToken) })).status,
      403,
      `Expected 403 for student on ${path}`
    );
  }
});

test("H12 & H5: register disabled by default, Student-only, login oracle-free, change-password transaction & authMiddleware tokenVersion", async (t) => {
  const origQuery = pool.query.bind(pool);
  const origConnect = pool.connect.bind(pool);
  const origAllow = process.env.ALLOW_PUBLIC_REGISTER;
  const origRevoke = channelService.revokeAllUserChannelsAndTokens;

  t.after(() => {
    pool.query = origQuery;
    pool.connect = origConnect;
    if (origAllow === undefined) delete process.env.ALLOW_PUBLIC_REGISTER;
    else process.env.ALLOW_PUBLIC_REGISTER = origAllow;
    channelService.revokeAllUserChannelsAndTokens = origRevoke;
  });

  const { server, baseUrl } = await startTestServer(app);
  t.after(() => server.close());

  // 1. Register disabled when ALLOW_PUBLIC_REGISTER is unset
  delete process.env.ALLOW_PUBLIC_REGISTER;
  const regDisabled = await fetch(`${baseUrl}/api/auth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      email: "new@uni.edu",
      password: "StrongPassword1!",
      name: "New Student",
      role: "Student",
      entry_date: "2024-08-01",
    }),
  });
  assert.equal(regDisabled.status, 403);

  // 2. Register rejects Professor/Admin even when ALLOW_PUBLIC_REGISTER=true
  process.env.ALLOW_PUBLIC_REGISTER = "true";
  for (const role of ["Professor", "Admin"]) {
    const res = await fetch(`${baseUrl}/api/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: "prof@uni.edu",
        password: "StrongPassword1!",
        name: "Dr Evil",
        role,
      }),
    });
    assert.equal(res.status, 403);
  }

  // 3. Register succeeds for Student and normalizes email lowercase
  const insertedEmails = [];
  pool.connect = async () => ({
    async query(sql, params = []) {
      const text = String(sql);
      if (text.includes("SELECT role_id FROM Roles")) return { rows: [{ role_id: 1 }] };
      if (text.includes("INSERT INTO Users")) {
        insertedEmails.push(params[0]);
        return { rows: [{ user_id: 55 }] };
      }
      return { rows: [] };
    },
    release() {},
  });
  const regOk = await fetch(`${baseUrl}/api/auth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      email: "  NewUser@Uni.EDU ",
      password: "StrongPassword1!",
      name: "New Student",
      role: "Student",
      entry_date: "2024-08-01",
    }),
  });
  assert.equal(regOk.status, 201);
  assert.equal(insertedEmails[0], "newuser@uni.edu");

  // 4. Login: wrong password on inactive user returns 401 (no status oracle); right password returns 403
  const pwHash = await bcrypt.hash("CorrectPass123", 4);
  let activeFlag = false;
  pool.query = async (sql) => {
    const text = String(sql);
    if (text.includes("FROM Users u")) {
      return {
        rows: [
          {
            user_id: 42,
            email: "student@uni.edu",
            password_hash: pwHash,
            is_active: activeFlag,
            token_version: 3,
            role_name: "Student",
            student_id: 4,
            professor_id: null,
            name: "Priya",
            entry_date: "2022-08-15",
          },
        ],
      };
    }
    return { rows: [] };
  };

  const authRoutes = require("../routes/auth");
  authRoutes.loginLockout._resetForTests();

  const wrongPwInactive = await fetch(`${baseUrl}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: "student@uni.edu", password: "WrongPassword" }),
  });
  assert.equal(wrongPwInactive.status, 401);

  const rightPwInactive = await fetch(`${baseUrl}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: "student@uni.edu", password: "CorrectPass123" }),
  });
  assert.equal(rightPwInactive.status, 403);

  activeFlag = true;
  const loginOk = await fetch(`${baseUrl}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: "STUDENT@uni.edu", password: "CorrectPass123" }),
  });
  assert.equal(loginOk.status, 200);
  const loginBody = await loginOk.json();
  const decoded = jwt.verify(loginBody.token, TEST_JWT_SECRET, { algorithms: ["HS256"] });
  // M2: signed login JWT contains minimal claims only; mutable profile lives in loginBody.user & DB hydration
  assert.equal(decoded.userId, 42);
  assert.equal(decoded.tokenVersion, 3);
  assert.equal(decoded.email, undefined);
  assert.equal(decoded.name, undefined);
  assert.equal(decoded.role, undefined);
  assert.equal(decoded.entryDate, undefined);
  assert.equal(decoded.studentId, undefined);
  assert.equal(decoded.professorId, undefined);
  assert.equal(loginBody.user.email, "student@uni.edu");
  assert.equal(loginBody.user.role, "Student");
  assert.equal(loginBody.user.studentId, 4);

  // 4b. M3: per-email login lockout triggers 429 + Retry-After after 5 failures
  authRoutes.loginLockout._resetForTests();
  for (let i = 0; i < 4; i++) {
    const r = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "lockout@uni.edu", password: "WrongPassword" }),
    });
    assert.equal(r.status, 401);
  }
  const locked5 = await fetch(`${baseUrl}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: "lockout@uni.edu", password: "WrongPassword" }),
  });
  assert.equal(locked5.status, 429);
  assert.ok(locked5.headers.get("retry-after"));
  authRoutes.loginLockout._resetForTests();

  // 5. change-password increments token_version and calls revokeAllUserChannelsAndTokens inside transaction
  const txSteps = [];
  let revokeCalledWith = null;
  let releasedWith = "unset";
  const fakeClient = {
    async query(sql) {
      const text = String(sql).trim();
      txSteps.push(text);
      if (text.includes("SELECT password_hash FROM Users")) {
        return { rows: [{ password_hash: pwHash }] };
      }
      return { rows: [], rowCount: 1 };
    },
    release(err) {
      releasedWith = err;
    },
  };
  pool.connect = async () => fakeClient;
  const hydratedRow = {
    user_id: 42,
    email: "student@uni.edu",
    is_active: true,
    token_version: 3,
    role_name: "Student",
    student_id: 4,
    professor_id: null,
    name: "Priya",
    entry_date: "2022-08-15",
  };
  pool.query = async (sql) => {
    if (String(sql).includes("FROM Users u")) {
      return { rows: [hydratedRow] };
    }
    return { rows: [] };
  };
  channelService.revokeAllUserChannelsAndTokens = async (userId, dbClient) => {
    revokeCalledWith = { userId, sameClient: dbClient === fakeClient };
    txSteps.push("REVOKE_CHANNELS");
  };

  const changeOk = await fetch(`${baseUrl}/api/auth/change-password`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${loginBody.token}`,
    },
    body: JSON.stringify({
      oldPassword: "CorrectPass123",
      newPassword: "NewStrongPassword9!",
      confirmNewPassword: "NewStrongPassword9!",
    }),
  });
  assert.equal(changeOk.status, 200);
  assert.equal(txSteps[0], "BEGIN");
  assert.ok(txSteps.some((s) => /token_version\s*=\s*COALESCE\(token_version,\s*0\)\s*\+\s*1/i.test(s)));
  assert.equal(txSteps[txSteps.length - 1], "COMMIT");
  assert.deepEqual(revokeCalledWith, { userId: 42, sameClient: true });
  assert.equal(releasedWith, undefined);

  // 6. authMiddleware rejects stale tokenVersion with 401
  pool.query = async () => ({ rows: [{ ...hydratedRow, token_version: 4 }] });
  let ctx = createFakeReqRes({ headers: { Authorization: `Bearer ${loginBody.token}` } });
  await authMiddleware(ctx.req, ctx.res, ctx.next);
  assert.equal(ctx.getState().statusCode, 401);
  assert.equal(ctx.getState().nextCalled, false);

  // authMiddleware accepts matching tokenVersion and hydrates mutable claims from DB
  pool.query = async () => ({ rows: [{ ...hydratedRow, name: "Priya Live", email: "live@uni.edu" }] });
  ctx = createFakeReqRes({ headers: { Authorization: `Bearer ${loginBody.token}` } });
  await authMiddleware(ctx.req, ctx.res, ctx.next);
  assert.equal(ctx.getState().nextCalled, true);
  assert.equal(ctx.req.user.name, "Priya Live");
  assert.equal(ctx.req.user.email, "live@uni.edu");
  assert.equal(ctx.req.user.role, "Student");
  assert.equal(ctx.req.user.studentId, 4);

  // authMiddleware rejects inactive user and non-Bearer scheme
  pool.query = async () => ({ rows: [{ ...hydratedRow, is_active: false }] });
  ctx = createFakeReqRes({ headers: { Authorization: `Bearer ${loginBody.token}` } });
  await authMiddleware(ctx.req, ctx.res, ctx.next);
  assert.equal(ctx.getState().statusCode, 401);

  ctx = createFakeReqRes({ headers: { Authorization: `Basic ${loginBody.token}` } });
  await authMiddleware(ctx.req, ctx.res, ctx.next);
  assert.equal(ctx.getState().statusCode, 401);
});

test("H10 & H9: db resolveSslConfig enforces verified TLS and buildPoolConfig sets pool/timeouts", () => {
  const origDbSsl = process.env.DB_SSL;
  const origDbCa = process.env.DB_SSL_CA;
  const origMax = process.env.DB_POOL_MAX;

  try {
    delete process.env.DB_SSL;
    delete process.env.DB_SSL_CA;
    delete process.env.DB_POOL_MAX;

    // Remote URL -> rejectUnauthorized: true
    assert.deepEqual(
      pool.resolveSslConfig("postgresql://user:pass@ep-cool.neon.tech/neondb?sslmode=require"),
      { rejectUnauthorized: true }
    );

    // Spoofed localhost in query string or path MUST NOT disable TLS
    assert.deepEqual(
      pool.resolveSslConfig("postgresql://user:pass@evil.example.com/localhost?hint=127.0.0.1&sslmode=disable"),
      { rejectUnauthorized: true }
    );

    // Localhost without sslmode -> false
    assert.equal(pool.resolveSslConfig("postgresql://postgres:pw@localhost:5432/campus"), false);
    assert.equal(pool.resolveSslConfig("postgresql://postgres:pw@127.0.0.1:5432/campus"), false);
    assert.equal(pool.resolveSslConfig("postgresql://postgres:pw@[::1]:5432/campus"), false);

    // Optional DB_SSL_CA attached
    process.env.DB_SSL_CA = "LINE1\\nLINE2";
    assert.deepEqual(
      pool.resolveSslConfig("postgresql://user:pass@ep-cool.neon.tech/neondb"),
      { rejectUnauthorized: true, ca: "LINE1\nLINE2" }
    );

    // Explicit DB_SSL=false opts out
    process.env.DB_SSL = "false";
    assert.equal(
      pool.resolveSslConfig("postgresql://user:pass@ep-cool.neon.tech/neondb?sslmode=require"),
      false
    );
    delete process.env.DB_SSL;
    delete process.env.DB_SSL_CA;

    // buildPoolConfig strips sslmode/ssl and configures pool guardrails
    process.env.DB_POOL_MAX = "15";
    const cfg = pool.buildPoolConfig(
      "postgresql://user:pass@ep-cool.neon.tech/neondb?sslmode=require&ssl=no-verify&channel_binding=require"
    );
    assert.deepEqual(cfg.ssl, { rejectUnauthorized: true });
    assert.equal(cfg.connectionString.includes("sslmode="), false);
    assert.equal(cfg.connectionString.includes("ssl="), false);
    assert.equal(cfg.connectionString.includes("channel_binding=require"), true);
    assert.equal(cfg.max, 15);
    assert.equal(cfg.idleTimeoutMillis, 30000);
    assert.equal(cfg.connectionTimeoutMillis, 5000);
    assert.equal(cfg.statement_timeout, 15000);
    assert.equal(cfg.lock_timeout, 5000);
    assert.equal(cfg.idle_in_transaction_session_timeout, 30000);
    assert.equal(cfg.query_timeout, 20000);
  } finally {
    if (origDbSsl === undefined) delete process.env.DB_SSL;
    else process.env.DB_SSL = origDbSsl;
    if (origDbCa === undefined) delete process.env.DB_SSL_CA;
    else process.env.DB_SSL_CA = origDbCa;
    if (origMax === undefined) delete process.env.DB_POOL_MAX;
    else process.env.DB_POOL_MAX = origMax;
  }
});
