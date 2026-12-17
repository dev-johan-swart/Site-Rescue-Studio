const test = require("node:test");
const assert = require("node:assert/strict");
const { verifyHomepageCandidate, extractHomepageIdentity, resolvePublicAddresses, strongBusinessIdentityMatch } = require("./discoveryHomepageVerification");
const candidate = { website: "https://acme.co.za/", business_name: "Acme Electrical Services" };

test("homepage verifier verifies positive homepage identity", async () => {
  let requests = 0;
  const result = await verifyHomepageCandidate(candidate, {
    resolvePublicAddresses: async () => ({ ok: true, addresses: [{ address: "93.184.216.34", family: 4 }] }),
    reserveRequest: async () => { requests++; return true; },
    request: async () => ({ status: 200, body: "<title>Acme Electrical Services | Pretoria</title><meta property='og:site_name' content='Acme Electrical Services'><h1>Electrical Services</h1>" })
  });
  assert.equal(result.status, "verified");
  assert.equal(result.verifiedName, "Acme Electrical Services");
  assert.equal(result.evidence.matchedSource, "og:site_name");
  assert.equal(requests, 1);
});

test("homepage verifier sends mismatches to manual review", async () => {
  const result = await verifyHomepageCandidate(candidate, {
    resolvePublicAddresses: async () => ({ ok: true, addresses: [{ address: "93.184.216.34", family: 4 }] }),
    request: async () => ({ status: 200, body: "<title>Welcome to our website</title><h1>Home</h1>" })
  });
  assert.equal(result.status, "manual_review");
  assert.equal(result.reason, "homepage_identity_mismatch");
});

test("homepage verifier rejects parked and confirmed missing sites", async () => {
  const options = { resolvePublicAddresses: async () => ({ ok: true, addresses: [{ address: "93.184.216.34", family: 4 }] }) };
  const parked = await verifyHomepageCandidate(candidate, { ...options, request: async () => ({ status: 200, body: "<title>Domain for sale</title>" }) });
  const missing = await verifyHomepageCandidate(candidate, { ...options, request: async () => ({ status: 404, body: "" }) });
  assert.equal(parked.status, "rejected");
  assert.equal(missing.status, "rejected");
});

test("every redirect hop consumes its own request and DNS check", async () => {
  let requests = 0, resolutions = 0;
  const result = await verifyHomepageCandidate(candidate, {
    resolvePublicAddresses: async () => { resolutions++; return { ok: true, addresses: [{ address: "93.184.216.34", family: 4 }] }; },
    reserveRequest: async () => { requests++; return true; },
    request: async url => url === candidate.website ? { status: 301, location: "https://www.acme.co.za/" } : { status: 200, body: "<title>Acme Electrical Services</title>" }
  });
  assert.equal(result.status, "verified");
  assert.equal(requests, 2);
  assert.equal(resolutions, 2);
});

test("budget exhaustion prevents the outbound request", async () => {
  let called = false;
  const result = await verifyHomepageCandidate(candidate, {
    resolvePublicAddresses: async () => ({ ok: true, addresses: [{ address: "93.184.216.34", family: 4 }] }),
    reserveRequest: async () => false,
    request: async () => { called = true; return { status: 200, body: "" }; }
  });
  assert.equal(result.status, "deferred");
  assert.equal(called, false);
});

test("identity extraction supports JSON-LD and parked markers", () => {
  const extracted = extractHomepageIdentity('<script type="application/ld+json">{"@type":"LocalBusiness","name":"Acme Electrical Services"}</script>');
  assert.ok(extracted.names.some(item => item.source === "json-ld" && item.value === "Acme Electrical Services"));
  assert.equal(extractHomepageIdentity("<title>Domain parked - buy this domain</title>").parked, true);
});

test("DNS resolver rejects mixed public and private answers", async () => {
  const result = await resolvePublicAddresses("acme.co.za", {
    resolve4: async () => ["93.184.216.34"],
    resolve6: async () => ["fd00::1"]
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, "blocked_address");
});

test("homepage identity matcher requires a strong multi-token match", () => {
  assert.equal(strongBusinessIdentityMatch("Acme Electrical Services", "Electrical Services"), false);
  assert.equal(strongBusinessIdentityMatch("Acme Electrical Services", "Acme Electrical Services Pretoria"), true);
  assert.equal(strongBusinessIdentityMatch("Acme Electrical Services", "Acme Plumbing Services"), false);
});

test("homepage verifier rejects platform and store-locator destinations", async () => {
  const social = await verifyHomepageCandidate({ ...candidate, website: "https://facebook.com/acme" }, {});
  const locator = await verifyHomepageCandidate({ ...candidate, website: "https://stores.example.com/acme" }, {});
  assert.equal(social.status, "rejected");
  assert.equal(locator.status, "rejected");
});

test("homepage verifier rejects redirects to excluded social platforms", async () => {
  const result = await verifyHomepageCandidate(candidate, {
    resolvePublicAddresses: async () => ({ ok: true, addresses: [{ address: "93.184.216.34", family: 4 }] }),
    request: async () => ({ status: 301, location: "https://www.facebook.com/acme-electrical" })
  });
  assert.equal(result.status, "rejected");
  assert.equal(result.reason, "unsafe_or_platform_redirect");
});

test("IPv6 validation blocks link-local, ULA, multicast and documentation ranges", () => {
  const { isPrivateOrReservedIp } = require("./discoveryHomepageVerification");
  for (const address of ["fe80::1", "fc00::1", "fd12:3456::1", "ff02::1", "2001:db8::1", "2001:20::1", "::", "::1"]) {
    assert.equal(isPrivateOrReservedIp(address), true, address);
  }
  assert.equal(isPrivateOrReservedIp("2001:4860:4860::8888"), false);
  assert.equal(isPrivateOrReservedIp("2606:4700:4700::1111"), false);
});

test("IPv4-mapped IPv6 addresses inherit IPv4 private-address restrictions", () => {
  const { isPrivateOrReservedIp } = require("./discoveryHomepageVerification");
  assert.equal(isPrivateOrReservedIp("::ffff:127.0.0.1"), true);
  assert.equal(isPrivateOrReservedIp("::ffff:10.0.0.1"), true);
  assert.equal(isPrivateOrReservedIp("::ffff:8.8.8.8"), false);
});

test("per-invocation request exhaustion is distinguishable from the daily budget", async () => {
  const result = await verifyHomepageCandidate(candidate, {
    resolvePublicAddresses: async () => ({ ok: true, addresses: [{ address: "93.184.216.34", family: 4 }] }),
    reserveRequest: async () => ({ reserved: false, reason: "invocation_verification_budget_exhausted" }),
    request: async () => { throw new Error("request must not be sent"); }
  });
  assert.equal(result.status, "deferred");
  assert.equal(result.reason, "invocation_verification_budget_exhausted");
});

test("homepage verifier sends candidates without a business name to manual review before DNS or HTTP", async () => {
  let dnsCalls = 0;
  let httpCalls = 0;
  const result = await verifyHomepageCandidate(
    { website: "https://unknown-business.co.za/", business_name: "" },
    {
      resolvePublicAddresses: async () => {
        dnsCalls++;
        return { ok: true, addresses: [{ address: "93.184.216.34", family: 4 }] };
      },
      request: async () => {
        httpCalls++;
        return { status: 200, body: "<title>Unknown</title>" };
      }
    }
  );
  assert.equal(result.status, "manual_review");
  assert.equal(result.reason, "expected_business_name_missing");
  assert.deepEqual(result.evidence, {});
  assert.equal(dnsCalls, 0);
  assert.equal(httpCalls, 0);
});

test("oversized homepage responses use bounded partial identity evidence", async () => {
  const options = {
    resolvePublicAddresses: async () => ({ ok: true, addresses: [{ address: "93.184.216.34", family: 4 }] })
  };
  const matching = await verifyHomepageCandidate(candidate, {
    ...options,
    request: async () => ({
      status: 200,
      contentType: "text/html",
      body: "<title>Acme Electrical Services</title>" + "x".repeat(256 * 1024),
      truncated: true
    })
  });
  assert.equal(matching.status, "verified");
  assert.equal(matching.verifiedName, "Acme Electrical Services");

  const incomplete = await verifyHomepageCandidate(candidate, {
    ...options,
    request: async () => ({
      status: 200,
      contentType: "text/html",
      body: "<title>Welcome</title>" + "x".repeat(256 * 1024),
      truncated: true
    })
  });
  assert.equal(incomplete.status, "manual_review");
  assert.equal(incomplete.reason, "homepage_response_truncated");
});


test("homepage identity matcher accepts distinctive brand names with directory suffixes", () => {
  const cases = [
    ["Mayfair Gearbox - Manual & Automatic Gearbox Repair Centre Pretoria", "Mayfair Gearbox"],
    ["Reader's Warehouse Norwood Mall", "Readers Warehouse"],
    ["CFAO Mobility", "New and Used Cars For Sale - South Africa | CFAO Mobility"],
    ["Opera Bar Lounge", "Opera Lounge"],
    ["Top Kids Nursery School", "Top Kids Mondeor"],
    ["Allied School Robertsham Campus", "Allied Schools"],
    ["Kalapeng Pharmacy", "Kalapeng Pharmacies"],
    ["Jabulane Christian Academy", "Jabulane Christian Academy - Guiding Students"]
  ];
  for (const [expected, observed] of cases) {
    assert.equal(strongBusinessIdentityMatch(expected, observed), true, expected + " / " + observed);
  }
});

test("homepage identity matcher rejects generic category-only overlap", () => {
  assert.equal(strongBusinessIdentityMatch("Acme Electrical Services", "Electrical Services"), false);
  assert.equal(strongBusinessIdentityMatch("Service Station", "Service Station Cafe"), false);
});
