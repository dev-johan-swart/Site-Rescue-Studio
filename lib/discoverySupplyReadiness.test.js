const test = require("node:test");
const assert = require("node:assert/strict");

test("provider allocation is shared across remaining bounded provider slots", () => {
  const { providerCandidateLimitForStage } = require("./discoveryProviders");
  assert.equal(providerCandidateLimitForStage("pretoria_centurion", 0, 8, 20, 1), 7);
  assert.equal(providerCandidateLimitForStage("pretoria_centurion", 1, 8, 13, 2), 7);
  assert.equal(providerCandidateLimitForStage("pretoria_centurion", 2, 8, 6, 3), 6);
  assert.equal(providerCandidateLimitForStage("gauteng", 0, 8, 20, 1), 7);
  assert.equal(providerCandidateLimitForStage("south_africa", 2, 8, 11, 3), 11);
  assert.equal(providerCandidateLimitForStage("gauteng", 0, 2, 20, 1), 10);
});

test("45-candidate preparation allowance divides across three bounded provider slots", () => {
  const { providerCandidateLimitForStage } = require("./discoveryProviders");
  const first = providerCandidateLimitForStage("gauteng", 0, 8, 45, 1);
  const second = providerCandidateLimitForStage("gauteng", 1, 8, 30, 2);
  const third = providerCandidateLimitForStage("gauteng", 2, 8, 15, 3);
  assert.deepEqual([first, second, third], [15, 15, 15]);
  assert.equal(first + second + third, 45);
});

test("failed provider HTTP requests are retained in discovery diagnostics", async () => {
  const { discoverWithProviders } = require("./discoveryProviders");
  await assert.rejects(discoverWithProviders({
    stage: { id: "gauteng", label: "Gauteng", queries: [{ label: "electricians", city: "Pretoria" }] },
    queries: [{ label: "electricians", city: "Pretoria" }],
    providerOrder: ["websdocs"],
    isProviderAvailable: async () => true,
    fetchImpl: async () => ({
      ok: false, status: 503,
      headers: { get: name => name.toLowerCase() === "retry-after" ? "120" : null },
      async json() { return { message: "upstream unavailable" }; }
    })
  }), error => {
    assert.equal(error.httpRequests.length, 1);
    assert.equal(error.httpRequests[0].status, 503);
    assert.equal(error.httpRequests[0].retryAfter, "120");
    assert.equal(error.attempts[0].httpRequestCount, 1);
    return true;
  });
});

test("permanent MyCityInfo archive misses advance only the active stage cursor", async () => {
  const { discoverWithProviders } = require("./discoveryProviders");
  const recorded = [];
  await assert.rejects(discoverWithProviders({
    stage: { id: "gauteng", label: "Gauteng", queries: [{ label: "electricians", city: "Pretoria" }] },
    queries: [{ label: "electricians", city: "Pretoria" }],
    providerOrder: ["mycityinfo"],
    isProviderAvailable: async () => true,
    getProviderPageState: async () => ({ page: 3 }),
    recordProviderPageResult: async (...args) => recorded.push(args),
    fetchImpl: async () => ({
      ok: false, status: 404, headers: { get: () => null },
      async text() { return "archive page not found"; }
    })
  }), /No configured discovery provider returned usable website candidates/);
  assert.deepEqual(recorded, [["mycityinfo", 3, 100, false, "gauteng"]]);
});


test("provider cooldown respects a valid Retry-After header without shortening the wait", async () => {
  const { recordDiscoveryProviderFailure, retryAfterMinutes } = require("./automationStore");
  assert.equal(retryAfterMinutes("120"), 2);
  assert.equal(retryAfterMinutes("not-a-date"), null);
  let query = "";
  let values = [];
  const sql = async (strings, ...args) => { query = strings.join("?"); values = args; return []; };
  await recordDiscoveryProviderFailure(sql, "openstreetmap", {
    status: 429,
    message: "Rate limited",
    responseDiagnostics: { retryAfter: "120" }
  });
  assert.match(query, /GREATEST/);
  assert.ok(values.includes(2));
  assert.ok(values.includes("openstreetmap"));
});

test("preparation telemetry persists aggregate request, DNS and backlog diagnostics", async () => {
  const { recordDiscoveryPreparationRun } = require("./automationStore");
  let query = "";
  let values = [];
  const sql = async (strings, ...args) => {
    query = strings.join("?");
    values = args;
    return [{ id: 17, preparation_key: "prep-test", readiness_passed: true, http_request_count: 2 }];
  };
  const result = await recordDiscoveryPreparationRun(sql, {
    preparationKey: "prep-test",
    cycleDate: "2026-11-25",
    status: "target_reached",
    target: 110,
    queueDepthBefore: 90,
    queueDepthAfter: 110,
    readinessPassed: true,
    attempts: [{
      candidateCount: 12,
      dnsQualification: { examined: 10, rejectedNoAddress: 2, deferredTransient: 1 },
      backlogDiagnostics: { added: 5, alreadyKnown: 3, duplicates: 1, invalidUrl: 1, platformOnly: 2 },
      httpRequests: [{ provider: "hotfrog", status: 200 }, { provider: "mycityinfo", status: 200 }]
    }]
  });
  assert.equal(result.id, 17);
  assert.match(query, /automation_discovery_preparation_runs/);
  assert.ok(values.includes(2));
  assert.ok(values.includes(5));
  assert.ok(values.includes(2));
});

test("worker readiness lookup selects the latest same-day strict preparation regardless of 110-site pass status", async () => {
  const { getLatestStrictDiscoveryPreparationRun } = require("./automationStore");
  let query = "";
  const sql = async strings => {
    query = strings.join(" ");
    // SQL returns the latest strict row. It may have missed the 110-site target.
    return [{ id: 17, queue_depth_after: 93, target: 110, readiness_passed: false }];
  };
  const row = await getLatestStrictDiscoveryPreparationRun(sql, "2026-11-25");
  assert.equal(row.id, 17);
  assert.equal(row.readiness_passed, false);
  assert.match(query, /strict_check = TRUE/);
  assert.match(query, /ORDER BY completed_at DESC, id DESC/);
  assert.match(query, /cycle_date =/);
  assert.doesNotMatch(query, /readiness_passed = TRUE/);
  assert.doesNotMatch(query, /queue_depth_after >= target/);
});

test("a later failed strict check remains the latest record and does not erase operational evidence", async () => {
  const { getLatestStrictDiscoveryPreparationRun } = require("./automationStore");
  let query = "";
  const sql = async strings => {
    query = strings.join(" ");
    return [{ id: 18, queue_depth_after: 42, target: 110, readiness_passed: false }];
  };
  const row = await getLatestStrictDiscoveryPreparationRun(sql, "2026-11-25");
  assert.equal(row.id, 18);
  assert.equal(row.readiness_passed, false);
  assert.match(query, /ORDER BY completed_at DESC, id DESC/);
});

test("operational worker floor permits scans when the full reserve is not yet restored", () => {
  const { MIN_OPERATIONAL_SCAN_QUEUE_DEPTH, isOperationalScanQueueReady } = require("./automationStore");
  assert.equal(MIN_OPERATIONAL_SCAN_QUEUE_DEPTH, 30);
  assert.equal(isOperationalScanQueueReady(93), true);
  assert.equal(isOperationalScanQueueReady(40), true);
  assert.equal(isOperationalScanQueueReady(29), false);
  assert.equal(isOperationalScanQueueReady(0), false);
});

test("static automation schema includes runtime discovery telemetry and location evidence", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const schema = fs.readFileSync(path.join(__dirname, "automationSchema.sql"), "utf8");
  assert.match(schema, /automation_discovery_preparation_runs/);
  assert.match(schema, /http_day_key DATE/);
  assert.match(schema, /http_request_count INTEGER NOT NULL DEFAULT 0/);
  assert.match(schema, /http_monthly_request_count INTEGER NOT NULL DEFAULT 0/);
  assert.match(schema, /strict_check BOOLEAN/);
  assert.match(schema, /location_evidence TEXT/);
  assert.match(schema, /page_cursors JSONB/);
});


test("backlog records retain location evidence and create a pending homepage verification record", async () => {
  const { addDiscoveryBacklogCandidates } = require("./automationStore");
  let backlogInsertQuery = "";
  let backlogInsertValues = [];
  let verificationInsertQuery = "";
  let verificationInsertValues = [];
  const sql = async (strings, ...values) => {
    const query = strings.join("?");
    if (query.includes("SELECT 1")) return [];
    if (query.includes("INSERT INTO automation_discovery_backlog")) {
      backlogInsertQuery = query;
      backlogInsertValues = values;
      return [{ id: 9 }];
    }
    if (query.includes("INSERT INTO automation_discovery_verification")) {
      verificationInsertQuery = query;
      verificationInsertValues = values;
      return [{ website_normalized: "acme.co.za" }];
    }
    return [];
  };
  const result = await addDiscoveryBacklogCandidates(sql, [{
    website: "https://acme.co.za",
    provider: "hotfrog",
    name: "Acme Electrical",
    city: "Centurion",
    region: "gauteng",
    locationEvidence: "business_profile_address"
  }], "multi_provider", "pretoria_centurion", true);
  assert.equal(result.added, 1);
  assert.match(backlogInsertQuery, /location_evidence/);
  assert.ok(backlogInsertValues.includes("business_profile_address"));
  assert.match(verificationInsertQuery, /status/);
  assert.ok(verificationInsertValues.includes("acme.co.za"));
});


test("worker requires a same-day strict preparation record and a live 30-site operational queue", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const worker = fs.readFileSync(path.join(__dirname, "../api/automation/run.js"), "utf8");
  assert.match(worker, /getLatestStrictDiscoveryPreparationRun\(sql, cycleDate\)/);
  assert.match(worker, /isOperationalScanQueueReady\(currentReserve\)/);
  assert.match(worker, /MIN_OPERATIONAL_SCAN_QUEUE_DEPTH/);
  assert.match(worker, /reserveNotReady: true/);
  assert.match(worker, /operationalQueueFloor/);
  assert.doesNotMatch(worker, /hasDiscoveryPreparationReadiness\(sql, cycleDate\)/);
});


test("isolated stage-worker mode is restricted to the named Vercel Preview branch", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const worker = fs.readFileSync(path.join(__dirname, "../api/automation/run.js"), "utf8");
  assert.match(worker, /process\.env\.VERCEL_ENV === "preview"/);
  assert.match(worker, /process\.env\.VERCEL_GIT_COMMIT_REF === "fix\/discovery-supply-readiness-110-v2"/);
  assert.match(worker, /requestMode === "stage-worker"/);
  assert.match(worker, /isTargetPreviewBranch && requestMode === "stage-worker"/);
  assert.match(worker, /!isPreparation && !isVerification && !isIsolatedPreviewWorker/);
  assert.match(worker, /const isVerification = requestMode === "verify"/);
  assert.match(worker, /if \(isVerification\)/);
  assert.match(worker, /verificationOnly: true/);
  assert.match(worker, /requestLimitPerInvocation: 12/);
  assert.match(worker, /requestLimitPerSastDay: 120/);
  assert.match(worker, /const latestStrictPreparation = await getLatestStrictDiscoveryPreparationRun/);
  assert.match(worker, /const operationalQueueReady = isOperationalScanQueueReady/);
});

test("legacy discovery endpoint is retired by default and cannot bypass preparation qualification", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const source = fs.readFileSync(path.join(__dirname, "../api/automation/discover.js"), "utf8");
  assert.match(source, /AUTOMATION_LEGACY_DISCOVERY_ENABLED/);
  assert.match(source, /status\(410\)/);
  assert.match(source, /mode=prepare/);
});

test("verification budget exhaustion does not claim pending homepage records", async () => {
  const { processDiscoveryVerificationBatch } = require("../api/automation/run");
  let claimCalls = 0;
  let verificationCalls = 0;
  const result = await processDiscoveryVerificationBatch({}, "2026-12-10", {
    async getDailyRequestCount() { return 120; },
    async claimPendingDiscoveryVerifications() {
      claimCalls++;
      return [];
    },
    async verifyHomepageCandidate() { verificationCalls++; }
  }, { used: 0, dailyUsed: 0, maxPerInvocation: 12 });

  assert.equal(result.dailyBudgetExhausted, true);
  assert.equal(result.claimed, 0);
  assert.equal(claimCalls, 0);
  assert.equal(verificationCalls, 0);
});

test("verification budget reached mid-batch releases remaining claims without consuming retries", async () => {
  const { processDiscoveryVerificationBatch } = require("../api/automation/run");
  const updates = [];
  let requestedLimit = null;
  const claimed = [
    { website_normalized: "one.co.za", attempt_count: 1 },
    { website_normalized: "two.co.za", attempt_count: 1 },
    { website_normalized: "three.co.za", attempt_count: 1 }
  ];
  const result = await processDiscoveryVerificationBatch({}, "2026-12-10", {
    async getDailyRequestCount() { return 119; },
    async claimPendingDiscoveryVerifications(_sql, limit) {
      requestedLimit = limit;
      return claimed;
    },
    async getDiscoveryVerificationCandidate(_sql, normalized) {
      return { website: "https://" + normalized, business_name: "Example Business" };
    },
    async reserveDiscoveryVerificationRequest() { return true; },
    async verifyHomepageCandidate(_candidate, options) {
      assert.equal(await options.reserveRequest(), true);
      return { status: "verified", reason: "homepage_identity_match", verifiedName: "Example Business", evidence: {} };
    },
    async updateDiscoveryVerification(_sql, normalized, value) {
      updates.push({ normalized, ...value });
    }
  }, { used: 0, dailyUsed: 119, maxPerInvocation: 12 });

  assert.equal(requestedLimit, 1);
  assert.equal(result.verified, 1);
  assert.equal(result.pending, 2);
  assert.deepEqual(updates.map(item => item.normalized), ["one.co.za", "two.co.za", "three.co.za"]);
  assert.deepEqual(updates.slice(1).map(item => item.status), ["pending", "pending"]);
  assert.deepEqual(updates.slice(1).map(item => item.reason), [
    "daily_verification_budget_exhausted",
    "daily_verification_budget_exhausted"
  ]);
});
