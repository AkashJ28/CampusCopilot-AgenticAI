-- Idempotent migration replacing runtime DDL in backend/services/schemaEnsure.js (H13).
-- Intentionally does NOT fabricate synthetic grade_point or min_gpa_required values.

ALTER TABLE Enrollments
    ADD COLUMN IF NOT EXISTS grade_point DECIMAL(3,2);

ALTER TABLE Semesters
    ADD COLUMN IF NOT EXISTS status VARCHAR(20);

ALTER TABLE Recruiters
    ADD COLUMN IF NOT EXISTS min_gpa_required DECIMAL(3,2);

-- Backfill NULL semester statuses strictly from calendar dates.
UPDATE Semesters
SET status = CASE
    WHEN end_date < CURRENT_DATE THEN 'Completed'
    WHEN CURRENT_DATE BETWEEN start_date AND end_date THEN 'Active'
    ELSE 'Upcoming'
END
WHERE status IS NULL;
