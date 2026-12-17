const test = require("node:test");
const assert = require("node:assert/strict");
const { filterDiscoveryDnsCandidates, normalizeProviderDayKey } = require("../api/automation/run");

test("discovery DNS preflight rejects confirmed NXDOMAIN and preserves valid candidates", async () => {
  const result = await filterDiscoveryDnsCandidates([
    { website: "https://valid.co.za", provider: "mycityinfo" },
    { website: "https://missing.co.za", provider: "websdocs" }
  ], {
    resolve4: async host => host === "valid.co.za" ? ["192.0.2.20"] : Object.assign(new Error("not found"), { code: "ENOTFOUND" }),
    resolve6: async host => host === "valid.co.za" ? [] : Object.assign(new Error("no data"), { code: "ENODATA" })
  });
  assert.deepEqual(result.candidates.map(item => item.website), ["https://valid.co.za"]);
  assert.equal(result.diagnostics.examined, 2);
  assert.equal(result.diagnostics.rejectedNoAddress, 1);
});

test("discovery DNS preflight defers temporary resolver errors outside eligible supply", async () => {
  const result = await filterDiscoveryDnsCandidates([
    { website: "https://temporary.co.za", provider: "websdocs" }
  ], {
    resolve4: async () => { throw Object.assign(new Error("timeout"), { code: "ETIMEOUT" }); },
    resolve6: async () => { throw Object.assign(new Error("timeout"), { code: "ETIMEOUT" }); }
  });
  assert.equal(result.candidates.length, 0);
  assert.equal(result.diagnostics.deferredTransient, 1);
  assert.equal(result.diagnostics.deferredCandidates[0].reason, "ETIMEOUT");
});

test("provider day-key diagnostics normalize PostgreSQL DATE values", () => {
  assert.equal(normalizeProviderDayKey("2026-11-19"), "2026-11-19");
  assert.equal(normalizeProviderDayKey("2026-11-19T00:00:00.000Z"), "2026-11-19");
  assert.equal(normalizeProviderDayKey(new Date("2026-11-19T00:00:00.000Z")), "2026-11-19");
});
