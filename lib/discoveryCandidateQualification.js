const { normalizeWebsite } = require("./discoveryUrl");
const { cleanBusinessName } = require("./prospectIdentity");

const GENERIC_BUSINESS_NAMES = new Set([
  "business", "company", "local business", "local company", "unknown",
  "not available", "n a", "na", "website", "web site", "shop", "store",
  "service provider", "professional services", "business services",
  "electrician", "plumber", "plumbing", "builder", "contractor",
  "cleaning company", "cleaning services", "marketing agency",
  "law firm", "accountant", "accounting services", "doctor", "dentist",
  "medical practice", "medical centre", "medical center", "clinic",
  "veterinarian", "photographer", "photography", "restaurant", "cafe",
  "coffee shop", "takeaway", "florist", "gift shop", "gym", "fitness centre",
  "beauty salon", "hair salon", "car repair", "auto repair", "mechanic",
  "security company", "it company", "computer services", "property services",
  "real estate agency", "guest house", "hotel"
]);

function isGenericBusinessName(value) {
  const normalized = String(value || "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(/\\s+/g, " ");
  return !normalized || GENERIC_BUSINESS_NAMES.has(normalized);
}

function qualifyDiscoveryCandidate(candidate, provider = "unknown") {
  const website = String(candidate?.website || "").trim();
  const normalized = normalizeWebsite(website);
  if (!normalized) return { eligible: false, reason: "website_missing_or_invalid" };
  const name = cleanBusinessName(String(candidate?.name || "").replace(/<[^>]+>/g, " "));
  const city = String(candidate?.city || "").trim();
  const region = String(candidate?.region || "").trim();
  if (!name || isGenericBusinessName(name)) return { eligible: false, reason: "business_identity_missing" };
  if (!city && !region) return { eligible: false, reason: "geography_evidence_missing" };
  return { eligible: true, candidate: {
    ...candidate, website, normalized, name,
    provider: candidate?.provider || provider,
    locationEvidence: candidate?.locationEvidence || (city ? "source_city_metadata" : "source_region_metadata")
  } };
}

module.exports = { GENERIC_BUSINESS_NAMES, isGenericBusinessName, qualifyDiscoveryCandidate };
