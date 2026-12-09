const test = require("node:test");
const assert = require("node:assert/strict");
const { gzipSync } = require("node:zlib");
const { discoverOverture, validateFeedCandidate } = require("./overtureProvider");

function candidate(name, host, source = "meta", license = "CDLA-Permissive-2.0", brandName = null) {
  return {
    source: "overture_maps",
    website: `https://${host}`,
    website_normalized: host,
    name,
    brand_name: brandName,
    city: "Pretoria",
    region: "Gauteng",
    stage_group: "gauteng",
    confidence: 0.9,
    locationEvidence: {
      provider: "overture_maps",
      country: "ZA",
      region_code: "ZA-GP",
      sources: [{ dataset: source, license }]
    }
  };
}

function responseFor(rows, status = 200) {
  const body = gzipSync(Buffer.from(rows.map(row => JSON.stringify(row)).join("\n") + "\n"));
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: name => name.toLowerCase() === "content-length" ? String(body.length) : null },
    body: new ReadableStream({
      start(controller) {
        controller.enqueue(body);
        controller.close();
      }
    }),
    async arrayBuffer() { return body; }
  };
}

test("Overture feed validates Gauteng identity, confidence, and licensed non-Foursquare provenance", () => {
  assert.ok(validateFeedCandidate(candidate("Example Business", "example.co.za")));
  assert.equal(validateFeedCandidate(candidate("Foursquare Business", "four.co.za", "foursquare", "Apache-2.0")), null);
  assert.equal(validateFeedCandidate(candidate("Unlicensed Business", "unlicensed.co.za", "unknown", "")), null);
  const outside = candidate("Outside", "outside.co.za");
  outside.locationEvidence.region_code = "ZA-NW";
  assert.equal(validateFeedCandidate(outside), null);
});

test("Overture accepts independent local brands but rejects known chain brand metadata", () => {
  const independent = candidate("Little Oak Cafe", "littleoak.co.za", "meta", "CDLA-Permissive-2.0", "Little Oak");
  const knownChainBrand = candidate("Independent Local Outlet", "independent-outlet.co.za", "meta", "CDLA-Permissive-2.0", "SPAR");
  assert.ok(validateFeedCandidate(independent));
  assert.equal(validateFeedCandidate(knownChainBrand), null);
});

test("Overture provider rejects known chain and franchise records at intake", () => {
  const examples = [
    candidate("The Local Choice Pharmacy Esselen Street", "thelocalchoice.co.za"),
    candidate("Supabets Sunnyside", "supabets.co.za"),
    candidate("HiFiCorp Mamelodi", "hificorp.co.za"),
    candidate("Playbet Pretoria", "playbet.co.za"),
    candidate("BP", "bp.com")
  ];
  for (const item of examples) {
    assert.equal(validateFeedCandidate(item), null, item.name);
  }
});

test("Overture provider returns bounded row-offset pages without skipping remainder candidates", async () => {
  const rows = [
    candidate("One", "one.co.za"),
    candidate("Two", "two.co.za"),
    candidate("Three", "three.co.za")
  ];
  const fetchImpl = async () => responseFor(rows);
  const first = await discoverOverture({ maxCandidates: 2, pageOffset: 0, stageId: "gauteng", fetchImpl });
  const second = await discoverOverture({ maxCandidates: 2, pageOffset: first.nextOffset, stageId: "gauteng", fetchImpl });
  assert.deepEqual(first.candidates.map(item => item.name), ["One", "Two"]);
  assert.deepEqual(second.candidates.map(item => item.name), ["Three"]);
  assert.equal(first.totalCandidateCount, 3);
  assert.equal(first.nextOffset, 2);
  assert.equal(second.nextOffset, 0);
});

test("Overture provider rejects unavailable feeds with the HTTP status attached", async () => {
  await assert.rejects(
    discoverOverture({ fetchImpl: async () => responseFor([], 503) }),
    error => error.status === 503
  );
});

test("Overture provider fails closed for malformed gzip data", async () => {
  await assert.rejects(
    discoverOverture({
      fetchImpl: async () => ({
        ok: true, status: 200, headers: { get: () => null },
        async arrayBuffer() { return Buffer.from("not-gzip"); }
      })
    })
  );
});


test("Overture provider stops reading when the compressed feed exceeds its byte limit", async () => {
  let readCount = 0;
  let cancelled = false;
  const response = {
    ok: true,
    status: 200,
    headers: { get: () => null },
    body: {
      getReader() {
        return {
          async read() {
            readCount++;
            return {
              done: false,
              value: Buffer.alloc(readCount === 1 ? 700 : 400)
            };
          },
          async cancel() { cancelled = true; }
        };
      }
    },
    async arrayBuffer() {
      throw new Error("The streaming response must not fall back to arrayBuffer.");
    }
  };

  await assert.rejects(
    discoverOverture({
      maxCompressedBytes: 1024,
      fetchImpl: async () => response
    }),
    /compressed size safety limit/
  );
  assert.equal(readCount, 2);
  assert.equal(cancelled, true);
});

test("Overture provider caps decompressed feed size", async () => {
  const oversized = gzipSync(Buffer.alloc(4096, 65));
  await assert.rejects(
    discoverOverture({
      maxDecompressedBytes: 1024,
      fetchImpl: async () => ({
        ok: true, status: 200, headers: { get: () => null },
        async arrayBuffer() { return oversized; }
      })
    }),
    /larger than|output length|buffer/i
  );
});

test("Overture provider keeps Pretoria/Centurion candidates separate from wider Gauteng pages", async () => {
  const rows = [
    { ...candidate("Pretoria One", "local-one.co.za"), stage_group: "pretoria_centurion" },
    { ...candidate("Gauteng One", "wide-one.co.za"), stage_group: "gauteng" },
    { ...candidate("Pretoria Two", "local-two.co.za"), stage_group: "pretoria_centurion" },
    { ...candidate("Gauteng Two", "wide-two.co.za"), stage_group: "gauteng" }
  ];
  const fetchImpl = async () => responseFor(rows);
  const local = await discoverOverture({ maxCandidates: 10, stageId: "pretoria_centurion", fetchImpl });
  const wider = await discoverOverture({ maxCandidates: 10, stageId: "gauteng", fetchImpl });
  assert.deepEqual(local.candidates.map(item => item.name), ["Pretoria One", "Pretoria Two"]);
  assert.deepEqual(wider.candidates.map(item => item.name), ["Gauteng One", "Gauteng Two"]);
  assert.equal(local.totalCandidateCount, 2);
  assert.equal(wider.totalCandidateCount, 2);
});

test("Overture provider caps a regional batch at 45 candidates", async () => {
  const rows = Array.from({ length: 50 }, (_, index) =>
    candidate(`Business ${index + 1}`, `business-${index + 1}.co.za`)
  );
  const result = await discoverOverture({
    maxCandidates: 100,
    stageId: "gauteng",
    fetchImpl: async () => responseFor(rows)
  });
  assert.equal(result.candidates.length, 45);
  assert.equal(result.totalCandidateCount, 50);
  assert.equal(result.nextOffset, 45);
});
