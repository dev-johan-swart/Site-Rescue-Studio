const { gunzipSync } = require("node:zlib");
const { cleanWebsiteUrl, normalizeWebsite } = require("./discoveryUrl");
const { isExcludedChainOrLocator } = require("./discoveryCandidateQualification");

const DEFAULT_OVERTURE_FEED_URL =
  "https://raw.githubusercontent.com/dev-johan-swart/Site-Rescue-Studio/overture-data/gauteng-places.jsonl.gz";
const OVERTURE_FETCH_TIMEOUT_MS = 15000;
const MAX_COMPRESSED_FEED_BYTES = 25 * 1024 * 1024;
const MAX_DECOMPRESSED_FEED_BYTES = 100 * 1024 * 1024;
const ALLOWED_LICENSES = new Set(["cdla-permissive-2.0", "cc0-1.0"]);

async function readBoundedResponseBody(response, maxBytes) {
  const declaredLength = Number(response.headers?.get?.("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    throw new Error("Overture feed exceeds the compressed size safety limit.");
  }

  const reader = response.body?.getReader?.();
  if (reader) {
    const chunks = [];
    let totalBytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const chunk = Buffer.from(value);
        totalBytes += chunk.length;
        if (totalBytes > maxBytes) {
          try { await reader.cancel(); } catch {}
          throw new Error("Overture feed exceeds the compressed size safety limit.");
        }
        chunks.push(chunk);
      }
    } catch (error) {
      try { await reader.cancel(); } catch {}
      throw error;
    }
    return Buffer.concat(chunks, totalBytes);
  }

  // Compatibility fallback for injected test/custom fetch implementations.
  const body = Buffer.from(await response.arrayBuffer());
  if (body.length > maxBytes) {
    throw new Error("Overture feed exceeds the compressed size safety limit.");
  }
  return body;
}


function validateFeedCandidate(value) {
  if (!value || typeof value !== "object") return null;
  const website = cleanWebsiteUrl(value.website);
  const normalized = normalizeWebsite(website);
  const name = String(value.name || "").trim();
  const brandName = String(value.brand_name || "").trim();
  const city = String(value.city || "").trim();
  const region = String(value.region || "").trim();
  const evidence = value.locationEvidence && typeof value.locationEvidence === "object"
    ? value.locationEvidence
    : null;
  const sources = Array.isArray(evidence?.sources) ? evidence.sources : [];
  const datasets = sources.map(source => String(source?.dataset || "").trim().toLowerCase());
  const licenses = sources.map(source => String(source?.license || "").trim().toLowerCase());

  const stageGroup = String(value.stage_group || "").trim();
  if (!website || !normalized || !name || !city || region !== "Gauteng") return null;
  if (isExcludedChainOrLocator(name, website) || (brandName && isExcludedChainOrLocator(brandName, website))) return null;
  if (!["pretoria_centurion", "gauteng"].includes(stageGroup)) return null;
  if (evidence?.provider !== "overture_maps" || evidence?.country !== "ZA" || evidence?.region_code !== "ZA-GP") return null;
  if (!Number.isFinite(Number(value.confidence)) || Number(value.confidence) < 0.7) return null;
  if (!sources.length || datasets.some(dataset => !dataset || dataset === "foursquare")) return null;
  if (licenses.some(license => !ALLOWED_LICENSES.has(license))) return null;

  return {
    ...value,
    website,
    normalized,
    name,
    brand_name: brandName || null,
    city,
    region: "Gauteng",
    stage_group: stageGroup,
    provider: "overture",
    locationEvidence: evidence
  };
}

async function discoverOverture({
  maxCandidates = 20,
  pageOffset = 0,
  stageId = "gauteng",
  maxDecompressedBytes = MAX_DECOMPRESSED_FEED_BYTES,
  maxCompressedBytes = MAX_COMPRESSED_FEED_BYTES,
  fetchImpl = fetch,
  feedUrl = process.env.OVERTURE_GAUTENG_FEED_URL || DEFAULT_OVERTURE_FEED_URL
} = {}) {
  const limit = Math.max(1, Math.min(Math.floor(Number(maxCandidates) || 20), 45));
  const requestedOffset = Math.max(0, Math.floor(Number(pageOffset) || 0));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), OVERTURE_FETCH_TIMEOUT_MS);

  try {
    const response = await fetchImpl(feedUrl, {
      headers: { accept: "application/gzip, application/octet-stream" },
      signal: controller.signal,
      redirect: "follow"
    });
    if (!response?.ok) {
      const error = new Error(`Overture feed returned HTTP ${Number(response?.status || 0)}.`);
      error.status = Number(response?.status || 0) || null;
      error.retryAfter = response?.headers?.get?.("retry-after") || null;
      throw error;
    }

    const compressedLimit = Math.max(1024, Math.min(
      Number(maxCompressedBytes) || MAX_COMPRESSED_FEED_BYTES,
      MAX_COMPRESSED_FEED_BYTES
    ));
    const compressed = await readBoundedResponseBody(response, compressedLimit);
    if (!compressed.length) {
      throw new Error("Overture feed is empty.");
    }

    const text = gunzipSync(compressed, {
      maxOutputLength: Math.max(1024, Math.min(Number(maxDecompressedBytes) || MAX_DECOMPRESSED_FEED_BYTES, MAX_DECOMPRESSED_FEED_BYTES))
    }).toString("utf8");
    const rows = [];
    let invalidRows = 0;
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const candidate = validateFeedCandidate(JSON.parse(line));
        if (candidate) rows.push(candidate);
        else invalidRows++;
      } catch {
        invalidRows++;
      }
    }

    const stageRows = rows.filter(candidate => candidate.stage_group === stageId);
    if (!stageRows.length) {
      throw new Error(`Overture feed contained no candidates for stage ${stageId} after runtime provenance and identity checks.`);
    }

    const offset = requestedOffset % stageRows.length;
    const candidates = stageRows.slice(offset, offset + limit);
    const nextOffset = (offset + candidates.length) % stageRows.length;

    return {
      source: "overture_maps",
      provider: "overture",
      candidates,
      candidateCount: candidates.length,
      stageId,
      totalCandidateCount: stageRows.length,
      page: offset,
      nextOffset,
      invalidRows,
      feedBytes: compressed.length
    };
  } finally {
    clearTimeout(timer);
  }
}

module.exports = {
  DEFAULT_OVERTURE_FEED_URL,
  OVERTURE_FETCH_TIMEOUT_MS,
  validateFeedCandidate,
  discoverOverture
};
