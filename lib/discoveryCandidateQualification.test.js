const test = require("node:test");
const assert = require("node:assert/strict");
const { qualifyDiscoveryCandidate } = require("./discoveryCandidateQualification");

test("candidate qualification rejects missing or invalid business websites", () => {
  assert.equal(qualifyDiscoveryCandidate({ name: "Acme Electrical", city: "Pretoria" }).reason, "website_missing_or_invalid");
  assert.equal(qualifyDiscoveryCandidate({ website: "https://facebook.com/acme", name: "Acme Electrical", city: "Pretoria" }).reason, "website_missing_or_invalid");
});

test("candidate qualification requires business identity and geographic evidence", () => {
  assert.equal(qualifyDiscoveryCandidate({ website: "https://acme.co.za", city: "Pretoria" }).reason, "business_identity_missing");
  assert.equal(qualifyDiscoveryCandidate({ website: "https://acme.co.za", name: "Acme Electrical" }).reason, "geography_evidence_missing");
});

test("candidate qualification preserves source evidence and normalized website", () => {
  const result = qualifyDiscoveryCandidate({ website: "https://www.acme.co.za/contact", name: "  Acme   Electrical Services ", city: "Pretoria", provider: "hotfrog", locationEvidence: "business_profile_address" });
  assert.equal(result.eligible, true);
  assert.equal(result.candidate.name, "Acme Electrical Services");
  assert.equal(result.candidate.normalized, "acme.co.za");
  assert.equal(result.candidate.provider, "hotfrog");
  assert.equal(result.candidate.locationEvidence, "business_profile_address");
});

test("candidate qualification rejects generic directory category labels", () => {
  for (const name of [
    "Electrician", "Plumber", "Restaurant", "Photographer",
    "Beauty Salon", "Medical Practice", "Local Business",
    "Service Provider", "Service Station", "Cleaning Services"
  ]) {
    const result = qualifyDiscoveryCandidate({
      website: "https://example.co.za",
      name,
      city: "Pretoria",
      region: "Gauteng"
    });
    assert.equal(result.eligible, false, name);
    assert.equal(result.reason, "business_identity_missing", name);
  }
});

test("candidate qualification accepts a distinctive business identity", () => {
  const result = qualifyDiscoveryCandidate({
    website: "https://example.co.za",
    name: "Moriah Plastics",
    city: "Johannesburg",
    region: "Gauteng"
  });
  assert.equal(result.eligible, true);
  assert.equal(result.candidate.name, "Moriah Plastics");
});


test("candidate qualification rejects chain and franchise identities", () => {
  for (const name of ["JAM Clothing", "Bootlegger Linton's Corner", "African Bank", "PUMA Atterbury"]) {
    const result = qualifyDiscoveryCandidate({
      website: "https://independent-example.co.za", name, city: "Pretoria", region: "Gauteng"
    });
    assert.equal(result.eligible, false, name);
    assert.equal(result.reason, "excluded_chain_or_locator", name);
  }
});

test("candidate qualification rejects national chain domains and store-locator URLs", () => {
  for (const website of [
    "https://www.hm.com/", "https://shop.hm.com/",
    "https://example.co.za/store-locator/pretoria", "https://branches.example.co.za/pretoria"
  ]) {
    const result = qualifyDiscoveryCandidate({
      website, name: "Independent Example", city: "Pretoria", region: "Gauteng"
    });
    assert.equal(result.eligible, false, website);
    assert.equal(result.reason, "excluded_chain_or_locator", website);
  }
});

test("candidate qualification rejects additional branded chains observed in staging", () => {
  for (const name of [
    "The Local Choice Pharmacy Esselen Street",
    "Supabets Sunnyside",
    "HiFiCorp Mamelodi",
    "Playbet Pretoria",
    "BP"
  ]) {
    const result = qualifyDiscoveryCandidate({
      website: name === "BP" ? "https://www.bp.com/en_za/" : "https://independent-example.co.za",
      name, city: "Pretoria", region: "Gauteng"
    });
    assert.equal(result.eligible, false, name);
    assert.equal(result.reason, "excluded_chain_or_locator", name);
  }
});

test("candidate qualification preserves a locally owned independent business", () => {
  const result = qualifyDiscoveryCandidate({
    website: "https://moriahplastics.co.za", name: "Moriah Plastics",
    city: "Pretoria", region: "Gauteng"
  });
  assert.equal(result.eligible, true);
  assert.equal(result.candidate.name, "Moriah Plastics");
});

test("fresh reserve and worker claim SQL apply the same chain and locator exclusion rules", async () => {
  const { getFreshQueueDepth, claimNextQueueItem } = require("./automationStore");
  const statements = [];
  const sql = async (strings, ...values) => {
    statements.push({ text: strings.join(" "), values });
    return [{ count: 3 }];
  };
  await getFreshQueueDepth(sql);
  await claimNextQueueItem(77, sql);
  assert.match(statements[1].text, /INNER JOIN automation_discovery_verification v/);
  assert.match(statements[1].text, /v\.status = 'verified'/);
  assert.doesNotMatch(statements[1].text, /NOT EXISTS\s*\(\s*SELECT 1\s+FROM automation_discovery_backlog existing/);
  for (const item of statements) {
    // Neon SQL tag interpolations are bound parameters, so the SQL text uses
    // placeholders. Assert both the guard clauses and the actual bound lists.
    assert.match(item.text, /unnest\(\s*::text\[\]\)/);
    assert.match(item.text, /regexp_replace/);
    assert.match(item.text, /split_part\(b\.website/);
    assert.match(item.text, /POSITION\(/);
    assert.ok(item.values.some(value => Array.isArray(value) && value.includes("/store-locator")));
    assert.ok(item.values.some(value => Array.isArray(value) && value.includes("hm.com")));
    assert.ok(item.values.some(value => Array.isArray(value) && value.includes("supabets.co.za")));
  }
});


test("candidate qualification rejects third-party booking widgets as business websites", () => {
  const result = qualifyDiscoveryCandidate({
    website: "https://account.dineplan.com/widgetframe/H19cvqQ3?source=Facebook",
    name: "Crawdaddy's",
    city: "Tshwane",
    region: "Gauteng"
  });
  assert.equal(result.eligible, false);
  assert.equal(result.reason, "website_missing_or_invalid");
});
