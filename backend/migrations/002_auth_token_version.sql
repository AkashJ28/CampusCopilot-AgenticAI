-- Add token_version for immediate JWT revocation on password change (H5).

ALTER TABLE Users
    ADD COLUMN IF NOT EXISTS token_version INTEGER NOT NULL DEFAULT 0;
