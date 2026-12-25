-- Server-side session revocation: every session JWT carries the user's
-- sessionVersion; bumping it (password change/reset, deactivation) invalidates
-- all outstanding sessions. Existing users start at 0, matching tokens issued
-- before this column existed (a missing claim is treated as 0).
ALTER TABLE "User" ADD COLUMN "sessionVersion" INTEGER NOT NULL DEFAULT 0;
