import test from "node:test";
import assert from "node:assert/strict";

process.env.NODE_ENV = "test";
process.env.DB_PATH = ":memory:";

const { createRfi, decideRfi } = await import("../server.js");

test("refuses WMM RFI when GSB has a gap and names the missing stretch", () => {
  assert.throws(
    () => createRfi({ package_code: "PKG-1", layer: "WMM", start_m: 10000, end_m: 11000 }),
    (err) => err.status === 422 && err.message.includes("10+500 to 10+700")
  );
});

test("partial approval splits remainder into new revision", () => {
  const rfi = createRfi({ package_code: "PKG-1", layer: "WMM", start_m: 10000, end_m: 10500 });
  const res = decideRfi({ id: rfi.id, approve_end_m: 10300, expected_version: rfi.version });
  assert.equal(res.main.status, "Partly approved");
  assert.equal(res.main.end_m, 10300);
  assert.ok(res.splitRevision);
  assert.equal(res.splitRevision.start_m, 10300);
  assert.equal(res.splitRevision.end_m, 10500);
});

test("optimistic version check blocks simultaneous second approval", () => {
  const rfi = createRfi({ package_code: "PKG-1", layer: "WMM", start_m: 10700, end_m: 11000 });
  decideRfi({ id: rfi.id, approve_end_m: 11000, expected_version: rfi.version });
  assert.throws(
    () => decideRfi({ id: rfi.id, approve_end_m: 11000, expected_version: rfi.version }),
    (err) => err.status === 409
  );
});
