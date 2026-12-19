// Fail-closed authorization for independent course recorder modes.
// A plan that omits activityPermission is invalid; absence never implies recording approval.
export const ACTIVITY_PERMISSIONS = Object.freeze(["preflight-only", "one-candidate"]);

export function assertActivityPermission(mode, activityPermission) {
  if (!["preflight", "record"].includes(mode)) {
    throw new Error("Mode must be preflight or record");
  }
  if (!ACTIVITY_PERMISSIONS.includes(activityPermission)) {
    throw new Error("Plan activityPermission is missing or invalid; recording is forbidden");
  }
  if (mode === "record" && activityPermission !== "one-candidate") {
    throw new Error("Current plan is preflight-only; separate recording authorization and a newly bound plan/root are required");
  }
  return activityPermission;
}

export function candidateRecordingAuthorized(activityPermission) {
  return activityPermission === "one-candidate";
}
