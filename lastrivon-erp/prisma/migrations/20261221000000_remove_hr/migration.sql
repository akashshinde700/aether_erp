-- Remove HR module (user decision 2026-12-21): drop Employee and LeaveRequest.
-- CRM Lead remains; manufacturing Department (org/assignment chain) remains.
DROP TABLE IF EXISTS "LeaveRequest";
DROP TABLE IF EXISTS "Employee";
