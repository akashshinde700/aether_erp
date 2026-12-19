import assert from "node:assert/strict";
import test from "node:test";
import { assertActivityPermission, candidateRecordingAuthorized } from "./recording-activity-permission.mjs";

test("preflight-only permits preflight but not recording", () => {
  assert.equal(assertActivityPermission("preflight", "preflight-only"), "preflight-only");
  assert.throws(() => assertActivityPermission("record", "preflight-only"), /separate recording authorization/);
  assert.equal(candidateRecordingAuthorized("preflight-only"), false);
});

test("one-candidate permits exactly the explicitly authorized mode", () => {
  assert.equal(assertActivityPermission("preflight", "one-candidate"), "one-candidate");
  assert.equal(assertActivityPermission("record", "one-candidate"), "one-candidate");
  assert.equal(candidateRecordingAuthorized("one-candidate"), true);
});

test("missing, unknown, and malformed permissions fail closed", () => {
  for (const permission of [undefined, null, "", "one-candidate ", "unlimited", "record", true, 1]) {
    assert.throws(() => assertActivityPermission("preflight", permission), /missing or invalid/);
    assert.throws(() => assertActivityPermission("record", permission), /missing or invalid/);
    assert.equal(candidateRecordingAuthorized(permission), false);
  }
});

test("unknown modes fail closed", () => {
  for (const mode of [undefined, "", "recording", "PREFLIGHT", "record "]) {
    assert.throws(() => assertActivityPermission(mode, "one-candidate"), /Mode must be preflight or record/);
  }
});
