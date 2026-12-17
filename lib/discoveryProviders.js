const { discoverWebsites: discoverOpenStreetMap, OVERPASS_URLS } = require("./prospectDiscovery");
const { cleanWebsiteUrl, normalizeWebsite } = require("./discoveryUrl");
const { discoverPretoriaEast, discoverCcbc, PRETORIA_EAST_PAGE_COUNT } = require("./directoryDiscovery");
const { discoverHotfrog, discoverOpendi, discoverPretoriaHub, discoverMyCityInfo } = require("./freeDirectoryProviders");
const { discoverOverture } = require("./overtureProvider");

const WEBS_DOCS_URL = "https://directory.websdocs.com/api/directory";
const PROVIDER_ORDER = ["overture", "pretoriaeast", "ccbc", "openstreetmap", "websdocs"];
const PREPARATION_PROVIDER_ORDER = ["overture", "openstreetmap", "mycityinfo", "websdocs", "pretoriahub", "hotfrog", "opendi", "pretoriaeast", "ccbc"];
const PRIMARY_DISCOVERY_PROVIDERS = ["overture", "pretoriaeast", "ccbc", "openstreetmap"];
const MAX_PROVIDERS_PER_DISCOVERY_ATTEMPT = 3;

const DISCOVERY_CATEGORY_QUERIES = [
  "auto repair shops",
  "electricians",
  "security companies",
  "accountants",
  "property businesses",
  "guesthouses",
  "salons",
  "plumbers",
  "builders and contractors",
  "cleaning companies",
  "IT companies",
  "marketing agencies",
  "law firms",
  "medical practices",
  "dental practices",
  "veterinarians",
  "gyms and fitness",
  "photographers",
  "restaurants",
  "takeaways",
  "cafes",
  "bakeries",
  "catering companies",
  "food delivery",
  "online ordering",
  "ecommerce",
  "online shops",
  "retail stores",
  "clothing stores",
  "furniture stores",
  "electronics stores",
  "florists",
  "gift shops",
  "beauty and wellness"
];

const LOCAL_QUERIES = [
  ...DISCOVERY_CATEGORY_QUERIES.flatMap(label => [[label,"Pretoria"],[label,"Centurion"]])
].map(([label,city])=>({label,city}));

const GAUTENG_QUERIES = [
  "Johannesburg","Midrand","Sandton","Randburg","Roodepoort","Krugersdorp","Kempton Park","Benoni","Boksburg","Germiston","Springs","Vanderbijlpark","Vereeniging"
].flatMap(city => DISCOVERY_CATEGORY_QUERIES.map(label => [label,city]))
  .map(([label,city])=>({label,city}));

const FOURSQUARE_URL = "https://places-api.foursquare.com/places/search";
const FOURSQUARE_API_VERSION = "2025-06-17";
const FOURSQUARE_MONTHLY_LIMIT = 500;

const DISCOVERY_REQUEST_TIMEOUT_MS = 35000;

async function fetchWithTimeout(fetchImpl, url, options = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DISCOVERY_REQUEST_TIMEOUT_MS);
  try { return await fetchImpl(url, { ...options, signal: controller.signal }); }
  finally { clearTimeout(timer); }
}

function extractFoursquareCandidates(payload, query) {
  const rows = Array.isArray(payload?.results) ? payload.results : [];
  const seen = new Set();
  return rows.map(row => {
    const website = cleanWebsiteUrl(row?.website || row?.websiteUrl || "");
    const normalized = normalizeWebsite(website);
    if (!normalized || seen.has(normalized)) return null;
    seen.add(normalized);
    return {
      website,
      normalized,
      name: String(row?.name || "").trim() || null,
      city: query.city,
      category: query.label
    };
  }).filter(Boolean);
}

async function discoverFoursquare({ queries = providerQueries(), maxCandidates = 20, fetchImpl = fetch } = {}) {
  const apiKey = String(process.env.FOURSQUARE_API_KEY || "").trim();
  if (!apiKey) throw new Error("Foursquare discovery is not configured (FOURSQUARE_API_KEY missing).");
  const candidates = [];
  const seen = new Set();
  const limit = Math.max(1, Math.min(Number(maxCandidates) || 20, 40));

  for (const query of queries) {
    if (candidates.length >= limit) break;
    const params = new URLSearchParams({
      query: query.label,
      near: query.city,
      limit: String(Math.min(50, limit - candidates.length)),
      fields: "name,website,location,categories"
    });
    const response = await fetchWithTimeout(fetchImpl, FOURSQUARE_URL + "?" + params.toString(), {
      method: "GET",
      headers: { Accept: "application/json", Authorization: apiKey, "User-Agent": "Site Rescue Studio Prospect Discovery/1.0" }
    });
    let payload = null; try { payload = await response.json(); } catch {}
    if (!response.ok) {
      const error = new Error(payload?.message || `Foursquare discovery returned HTTP ${response.status}.`);
      error.status = response.status;
      throw error;
    }
    const found = extractFoursquareCandidates(payload, query);
    for (const candidate of found) {
      if (seen.has(candidate.normalized)) continue;
      seen.add(candidate.normalized);
      candidates.push(candidate);
      if (candidates.length >= limit) break;
    }
  }
  return { source: "foursquare", candidates, candidateCount: candidates.length };
}

const SOUTH_AFRICA_QUERIES = [
  "Bloemfontein","Cape Town","Durban","East London","Gqeberha","Mbombela","Polokwane","Kimberley","Pietermaritzburg","Rustenburg","George","Nelspruit"
].flatMap(city => DISCOVERY_CATEGORY_QUERIES.map(label => [label,city]))
  .map(([label,city])=>({label,city}));

const DISCOVERY_STAGES = [
  { id:"pretoria_centurion", label:"Pretoria & Centurion", queries:LOCAL_QUERIES },
  { id:"gauteng", label:"Gauteng", queries:GAUTENG_QUERIES },
  { id:"south_africa", label:"South Africa", queries:SOUTH_AFRICA_QUERIES },
  { id:"international", label:"International", queries:[] }
];

function getDiscoveryStage(stageId = process.env.AUTOMATION_DISCOVERY_STAGE || "pretoria_centurion") {
  return DISCOVERY_STAGES.find(stage => stage.id === stageId) || DISCOVERY_STAGES[0];
}

function nextEnabledDiscoveryStageId(stageId) {
  const allowInternational=String(process.env.AUTOMATION_ENABLE_INTERNATIONAL_DISCOVERY||"").toLowerCase()==="true";
  const stages=DISCOVERY_STAGES.filter(stage=>stage.id!=="international"||allowInternational);
  const index=Math.max(0,stages.findIndex(stage=>stage.id===stageId));
  return stages[(index+1)%stages.length]?.id||stages[0].id;
}

function providerQueries(date=new Date(), queries=getDiscoveryStage().queries, offset=0){
  if (!Array.isArray(queries) || !queries.length) return [];
  const source = queries;
  const requested = Number(process.env.AUTOMATION_DISCOVERY_QUERY_COUNT||2);
  const count = Math.max(1,Math.min(Number.isFinite(requested)?Math.floor(requested):2,4,source.length));
  const start = (Math.floor(date.getTime()/86400000) + Math.max(0, Number(offset)||0))%source.length;
  return Array.from({length:count},(_,i)=>source[(start+i)%source.length]);
}

function hostOf(value){
  try{return new URL(value).hostname.toLowerCase().replace(/^www\./,"");}catch{return "";}
}

function collectWebsDocsRows(payload) {
  const candidates = [
    payload?.results,
    payload?.listings,
    payload?.items,
    payload?.businesses,
    payload?.data,
    payload?.data?.results,
    payload?.data?.businesses
  ];
  return candidates.find(Array.isArray) || [];
}

function firstPublicWebsite(value) {
  if (!value) return "";
  if (typeof value === "string") return cleanWebsiteUrl(value);
  if (Array.isArray(value)) {
    for (const item of value) {
      const website = firstPublicWebsite(item);
      if (website) return website;
    }
    return "";
  }
  if (typeof value !== "object") return "";
  const preferredKeys = [
    "officialWebsite","official_website","website","websiteUrl","website_url",
    "publicWebsite","public_website","domain","homepage","url"
  ];
  for (const key of preferredKeys) {
    const website = cleanWebsiteUrl(value[key] || "");
    if (website) return website;
  }
  return "";
}

function websDocsSlug(row) {
  return String(
    row?.slug ||
    row?.companySlug ||
    row?.company_slug ||
    row?.businessSlug ||
    row?.business_slug ||
    row?.id ||
    ""
  ).trim();
}

function extractWebsDocsCandidates(payload, query) {
  const rows = collectWebsDocsRows(payload);
  const seen = new Set();

  return rows.map(row => {
    const website = firstPublicWebsite(row);
    const normalized = normalizeWebsite(website);
    if (!normalized || seen.has(normalized)) return null;

    seen.add(normalized);
    return {
      website,
      normalized,
      name: String(row?.name || row?.businessName || row?.business_name || row?.companyName || "").trim() || null,
      city: String(
        row?.city ||
        row?.locality ||
        row?.town ||
        row?.location?.city ||
        row?.address?.city ||
        ""
      ).trim() || null,
      category: String(
        row?.category ||
        row?.businessCategory ||
        row?.business_category ||
        row?.industry ||
        ""
      ).trim() || null,
      slug: websDocsSlug(row)
    };
  }).filter(Boolean);
}

async function fetchWebsDocsProfileWebsite(row, fetchImpl) {
  const slug = websDocsSlug(row);
  if (!slug) return null;

  const profileUrl = "https://directory.websdocs.com/business/" + encodeURIComponent(slug) + ".json";
  try {
    const response = await fetchWithTimeout(fetchImpl, profileUrl, {
      method: "GET",
      headers: {
        Accept: "application/json",
        "User-Agent": "Site Rescue Studio Prospect Discovery/1.0"
      }
    });
    if (!response.ok) return null;
    const payload = await response.json();
    const website = firstPublicWebsite(payload);
    if (!website) return null;

    return {
      website,
      normalized: normalizeWebsite(website),
      name: String(
        payload?.name ||
        payload?.businessName ||
        payload?.companyName ||
        row?.name ||
        row?.businessName ||
        ""
      ).trim() || null,
      slug
    };
  } catch {
    return null;
  }
}

async function discoverWebsDocs({ queries = providerQueries(), maxCandidates = 20, pageOffset = 0, fetchImpl = fetch } = {}) {
  const candidates = [];
  const seen = new Set();
  const queryResults = [];
  const limit = Math.max(1, Math.min(Number(maxCandidates) || 20, 40));

  for (const query of queries) {
    if (candidates.length >= limit) break;

    const page = Math.max(1, Math.floor(Math.abs(Number(pageOffset) || 0) / 20) + 1);
    const params = new URLSearchParams({
      country: "ZA",
      city: query.city,
      page: String(page),
      limit: String(Math.min(20, limit - candidates.length))
    });
    // Stage labels are real service searches, not merely diagnostics.
    const searchTerm = String(query.searchTerm || query.label || "").trim();
    if (searchTerm) params.set("q", searchTerm);
    if (query.categorySlug) params.set("category", String(query.categorySlug));

    const response = await fetchWithTimeout(
      fetchImpl,
      WEBS_DOCS_URL + "?" + params.toString(),
      {
        method: "GET",
        headers: {
          Accept: "application/json",
          "User-Agent": "Site Rescue Studio Prospect Discovery/1.0"
        }
      }
    );

    let payload = null;
    try { payload = await response.json(); } catch {}

    if (!response.ok) {
      const error = new Error(
        payload?.message ||
        payload?.error ||
        `WebsDocs discovery returned HTTP ${response.status}.`
      );
      error.status = response.status;
      throw error;
    }

    const rows = collectWebsDocsRows(payload);
    let directAdded = 0;
    let profileEnriched = 0;

    for (const row of rows) {
      if (candidates.length >= limit) break;

      let enriched = null;
      const direct = firstPublicWebsite(row);
      if (!direct) {
        enriched = await fetchWebsDocsProfileWebsite(row, fetchImpl);
      }

      const website = direct || enriched?.website || "";
      const extracted = extractWebsDocsCandidates({
        results: [{ ...row, website }]
      })[0];
      if (!extracted || seen.has(extracted.normalized)) continue;

      seen.add(extracted.normalized);
      candidates.push({
        ...extracted,
        name: extracted.name || enriched?.name || null,
        slug: extracted.slug || enriched?.slug || null
      });

      if (direct) directAdded++;
      else profileEnriched++;
    }

    queryResults.push({
      query: query.label,
      city: query.city,
      page,
      sourceRows: rows.length,
      directWebsiteCandidatesAdded: directAdded,
      profileWebsiteCandidatesAdded: profileEnriched,
      websiteCandidatesAdded: directAdded + profileEnriched,
      hasNext: payload?.pagination?.hasNext ?? payload?.data?.pagination?.hasNext ?? null,
      responseKeys: payload && typeof payload === "object" ? Object.keys(payload).slice(0, 20) : [],
      pagination: payload?.pagination || payload?.data?.pagination || null
    });
  }

  return {
    source: "websdocs",
    candidates,
    queries: queryResults,
    candidateCount: candidates.length
  };
}



function openStreetMapQueriesForStage(stage, queries) {
  const { DEFAULT_DISCOVERY_QUERIES } = require("./prospectDiscovery");
  const requested = Array.isArray(queries) ? queries : [];
  const mapped = requested.map(query => {
    const label = String(query?.label || "").toLowerCase();
    const city = String(query?.city || "").trim();
    const existing = DEFAULT_DISCOVERY_QUERIES.find(item =>
      item.city.toLowerCase() === city.toLowerCase() &&
      item.label.toLowerCase().startsWith(label)
    );
    if (existing) return existing;

    const filterMap = [
      [/auto repair/i, [["shop", "car_repair"]]],
      [/electrician/i, [["craft", "electrician"]]],
      [/security/i, [["office", "security"]]],
      [/accountant/i, [["office", "accountant"]]],
      [/property/i, [["office", "estate_agent"]]],
      [/guesthouse/i, [["tourism", "guest_house"]]],
      [/salon|beauty|wellness/i, [["shop", "hairdresser"],["shop", "beauty"]]],
      [/plumber/i, [["craft", "plumber"]]],
      [/builder|contractor/i, [["craft", "builder"]]],
      [/cleaning/i, [["office", "cleaning"]]],
      [/it companies|marketing agencies/i, [["office", "company"]]],
      [/law firm/i, [["office", "lawyer"]]],
      [/medical practice/i, [["amenity", "doctors"]]],
      [/dental practice/i, [["amenity", "dentist"]]],
      [/veterinarian/i, [["amenity", "veterinary"]]],
      [/gym|fitness/i, [["leisure", "fitness_centre"]]],
      [/photographer/i, [["craft", "photographer"]]],
      [/restaurant/i, [["amenity", "restaurant"]]],
      [/takeaway|food delivery/i, [["amenity", "fast_food"]]],
      [/cafe/i, [["amenity", "cafe"]]],
      [/bakery/i, [["shop", "bakery"]]],
      [/catering/i, [["office", "caterer"]]],
      [/online ordering|ecommerce|online shop/i, [["shop", "department_store"],["shop", "supermarket"]]],
      [/retail store/i, [["shop", "general"]]],
      [/clothing/i, [["shop", "clothes"]]],
      [/furniture/i, [["shop", "furniture"]]],
      [/electronics/i, [["shop", "electronics"]]],
      [/florist/i, [["shop", "florist"]]],
      [/gift/i, [["shop", "gift"]]]
    ];
    const filters = filterMap.find(([pattern]) => pattern.test(label))?.[1];
    if (!filters || !city) return null;
    return {
      id: `${stage.id}-${city}-${label.replace(/\\s+/g, "-")}`,
      label: query.label,
      city,
      areaName: city,
      filters
    };
  }).filter(Boolean);
  return mapped;
}

function providerPageOffsetForAttempt(attemptNumber) {
  // Directory providers interpret pageOffset as a zero-based row/page offset,
  // not a clock value. Keep each attempt bounded to the next 20-row page.
  return Math.max(0, Math.floor(Number(attemptNumber) || 0)) * 20;
}

function preparationProviderOrderForStage(stageId) {
  const id = typeof stageId === "string" ? stageId : String(stageId?.id || "");
  // Use the bounded provider slots on the most useful sources for each stage.
  // Local discovery starts with Pretoria/Centurion coverage; wider stages start
  // with sources that can return fresh regional or national websites.
  if (id === "pretoria_centurion") {
    // Overture provides a large licensed, provenance-filtered Gauteng pool;
    // retain OpenStreetMap as the second independent source and rotate local
    // directories through the remaining bounded slot.
    return ["overture", "openstreetmap", "mycityinfo", "pretoriaeast", "ccbc", "websdocs", "pretoriahub", "hotfrog", "opendi"];
  }
  if (id === "gauteng") {
    // The Overture Gauteng feed and MyCityInfo remain the first two regional
    // sources; other providers rotate behind them.
    return ["overture", "mycityinfo", "openstreetmap", "websdocs", "pretoriahub", "hotfrog", "opendi", "pretoriaeast", "ccbc"];
  }
  // The national stage cannot use the Gauteng-only Overture feed.
  return ["mycityinfo", "openstreetmap", "websdocs", "pretoriahub", "hotfrog", "opendi", "pretoriaeast", "ccbc"];
}

function coreProviderCountForStage(stageId) {
  // Local discovery pins Overture, then alternates Pretoria East and CCBC.
  // The remaining provider slot rotates across independent fallbacks.
  const id = typeof stageId === "string" ? stageId : String(stageId?.id || "");
  return id === "pretoria_centurion" ? 1 : 2;
}

function providerCandidateLimitForStage(stageId, providerIndex, providerCount, maxCandidates, providersAttempted = 0) {
  const total = Math.max(1, Math.floor(Number(maxCandidates) || 20));
  const remainingProviders = Math.max(1, Number(providerCount || 0) - Math.max(0, Number(providerIndex) || 0));
  // Divide only across the provider slots still available in this bounded
  // attempt. If an earlier provider returns fewer fresh sites, later providers
  // receive a larger share of the remaining allowance instead of wasting it.
  const remainingAttemptSlots = Math.max(
    1,
    MAX_PROVIDERS_PER_DISCOVERY_ATTEMPT - Math.max(0, Number(providersAttempted || 0) - 1)
  );
  const slots = Math.min(remainingProviders, remainingAttemptSlots);
  return Math.max(1, Math.ceil(total / slots));
}

function rotateFallbackProviders(providerOrder, stage, offset = 0) {
  const order = Array.isArray(providerOrder) ? providerOrder : [];
  const id = typeof stage === "string" ? stage : String(stage?.id || "");

  if (id === "pretoria_centurion") {
    // Give Pretoria East and CCBC equal, alternating access to a guaranteed
    // bounded slot. Overture remains first; the third provider rotates across
    // OSM, MyCityInfo and the other fallback sources.
    const primary = order.includes("overture") ? ["overture"] : order.slice(0, 1);
    const localDirectories = ["pretoriaeast", "ccbc"].filter(provider => order.includes(provider));
    const selectedLocal = localDirectories.length
      ? localDirectories[Math.abs(Math.floor(Number(offset) || 0)) % localDirectories.length]
      : null;
    const fallbackProviders = order.filter(provider =>
      !primary.includes(provider) && !localDirectories.includes(provider)
    );
    const fallbackOffset = fallbackProviders.length
      ? Math.floor(Math.abs(Math.floor(Number(offset) || 0)) / Math.max(1, localDirectories.length)) % fallbackProviders.length
      : 0;
    return [
      ...primary,
      ...(selectedLocal ? [selectedLocal] : []),
      ...fallbackProviders.slice(fallbackOffset),
      ...fallbackProviders.slice(0, fallbackOffset),
      ...localDirectories.filter(provider => provider !== selectedLocal)
    ];
  }

  const coreCount = Math.min(coreProviderCountForStage(stage), order.length);
  const coreProviders = order.slice(0, coreCount);
  const fallbackProviders = order.slice(coreCount);
  const fallbackOffset = fallbackProviders.length
    ? Math.abs(Math.floor(Number(offset) || 0)) % fallbackProviders.length
    : 0;
  return [
    ...coreProviders,
    ...fallbackProviders.slice(fallbackOffset),
    ...fallbackProviders.slice(0, fallbackOffset)
  ];
}

function preparationProviderStartOffset(attemptNumber = 0, now = Date.now()) {
  // Rotate the starting source every 20-minute preparation interval while
  // preserving the local/Gauteng/national stage order and provider cap.
  const interval = Math.floor(Math.max(0, Number(now) || 0) / (20 * 60 * 1000));
  return interval + Math.max(0, Math.floor(Number(attemptNumber) || 0));
}

function providerSupportsStage(provider, stage) {
  const stageId = typeof stage === "string" ? stage : String(stage?.id || "");
  // These legacy directories are explicitly limited to Pretoria/Centurion:
  // Pretoria East is a Pretoria city listing and CCBC filters detail pages to
  // Pretoria/Centurion. Reusing them for wider stages only recycles old sites.
  if ((provider === "pretoriaeast" || provider === "ccbc") && stageId !== "pretoria_centurion") return false;
  if (provider === "overture" && !["pretoria_centurion", "gauteng"].includes(stageId)) return false;
  return true;
}

function getCandidateRegion(candidate) {
  if (candidate?.region) return candidate.region;
  const city = String(candidate?.city || "").trim().toLowerCase().replace(/\\s+/g, " ");
  if (!city) return null;
  if (city === "south africa") return "south_africa";
  const provinces = {
    pretoria: "gauteng", centurion: "gauteng", johannesburg: "gauteng",
    midrand: "gauteng", sandton: "gauteng", randburg: "gauteng",
    roodepoort: "gauteng", krugersdorp: "gauteng", "kempton park": "gauteng",
    benoni: "gauteng", boksburg: "gauteng", germiston: "gauteng",
    springs: "gauteng", vanderbijlpark: "gauteng", vereeniging: "gauteng",
    bloemfontein: "free_state", "cape town": "western_cape", george: "western_cape",
    durban: "kwazulu_natal", pietermaritzburg: "kwazulu_natal",
    "east london": "eastern_cape", gqeberha: "eastern_cape",
    mbombela: "mpumalanga", nelspruit: "mpumalanga",
    polokwane: "limpopo", kimberley: "northern_cape", rustenburg: "north_west"
  };
  return provinces[city] || null;
}

async function discoverWithProviders({
  maxCandidates=20,
  queries=providerQueries(),
  stage=getDiscoveryStage(),
  isProviderAvailable=async()=>true,
  recordSuccess=async()=>{},
  providerStartOffset=0,
  providerPageOffset=0,
  getProviderPageState=null,
  recordProviderPageResult=null,
  filterFreshCandidates=async candidates=>candidates,
  recordFailure=async()=>{},
  providerOrder=PROVIDER_ORDER,
  fetchImpl=fetch,
  maxHttpRequests=12,
  maxHttpRequestsPerProvider=6,
  reserveHttpRequest=async()=>true
}={}) {
  const errors=[];
  const attempts=[];
  const allCandidates=[];
  const requestTelemetry=[];
  const requestCountsByProvider = new Map();
  const safeHttpRequestLimit = Math.max(1, Math.min(Number(maxHttpRequests) || 12, 30));
  const safeProviderRequestLimit = Math.max(1, Math.min(Number(maxHttpRequestsPerProvider) || 6, safeHttpRequestLimit));
  const seen=new Set();
  const allowInternational=String(process.env.AUTOMATION_ENABLE_INTERNATIONAL_DISCOVERY||"").toLowerCase()==="true";

  if(stage.id==="international"&&!allowInternational){
    const error=new Error("International discovery is staged but disabled. Business and pricing review is required before activation.");
    error.code="INTERNATIONAL_DISCOVERY_DISABLED";
    throw error;
  }

  const rotationOrder = Array.isArray(providerOrder) && providerOrder.length ? providerOrder : PROVIDER_ORDER;
  // Preserve the two stage-specific core sources before rotating fallbacks.
  // Local directories remain in the rotating fallback slots.
  const orderedProviders = rotateFallbackProviders(rotationOrder, stage, providerStartOffset);

  let providersAttempted = 0;
  for (const [providerIndex, provider] of orderedProviders.entries()) {
    if(allCandidates.length>=maxCandidates || providersAttempted>=MAX_PROVIDERS_PER_DISCOVERY_ATTEMPT || requestTelemetry.length >= safeHttpRequestLimit) break;

    if (!providerSupportsStage(provider, stage)) {
      attempts.push({provider,status:"stage_unsupported",stage:stage.id});
      continue;
    }

    const availability = await isProviderAvailable(provider);
    const available = availability === true || availability?.available === true;
    if (!available) {
      const reason = availability && typeof availability === "object"
        ? String(availability.reason || "unavailable")
        : "unavailable";
      attempts.push({
        provider,
        status: reason,
        ...(availability?.details && typeof availability.details === "object" ? availability.details : {})
      });
      continue;
    }

    let providerPage = providerPageOffsetForAttempt(providerPageOffset);
    let providerPageCount = null;
    let providerRequestStart = requestTelemetry.length;
    let httpRequestBudgetExhausted = false;
    let httpRequestBudgetReason = null;
    try{
      providersAttempted++;
      const remaining=Math.max(1,Math.min(Number(maxCandidates)-allCandidates.length,45));
      const providerLimit = providerCandidateLimitForStage(
        stage.id, providerIndex, orderedProviders.length, remaining, providersAttempted
      );
      const providerRemaining = Math.max(1, Math.min(remaining, providerLimit));
      providerRequestStart = requestTelemetry.length;
      const providerFetch = async (url, options = {}) => {
        const providerRequestCount = requestCountsByProvider.get(provider) || 0;
        if (requestTelemetry.length >= safeHttpRequestLimit || providerRequestCount >= safeProviderRequestLimit) {
          const budgetError = new Error(`HTTP request budget exhausted for ${provider}.`);
          budgetError.code = "HTTP_REQUEST_BUDGET_EXHAUSTED";
          httpRequestBudgetExhausted = true;
          httpRequestBudgetReason = "per_attempt_or_provider_cap";
          throw budgetError;
        }
        const dailyReservation = await reserveHttpRequest(provider);
        if (dailyReservation !== true) {
          const budgetError = new Error(`Daily HTTP request budget exhausted for ${provider}.`);
          budgetError.code = "HTTP_DAILY_BUDGET_EXHAUSTED";
          httpRequestBudgetExhausted = true;
          httpRequestBudgetReason = "persistent_daily_or_monthly_cap";
          throw budgetError;
        }
        requestCountsByProvider.set(provider, providerRequestCount + 1);
        const startedAt = Date.now();
        let safeUrl = { host: null, path: null };
        try {
          const parsed = new URL(String(url));
          safeUrl = { host: parsed.hostname.toLowerCase(), path: parsed.pathname };
        } catch {}
        try {
          const response = await fetchImpl(url, options);
          requestTelemetry.push({
            provider,
            host: safeUrl.host,
            path: safeUrl.path,
            method: String(options.method || "GET").toUpperCase(),
            status: Number(response?.status || 0) || null,
            durationMs: Date.now() - startedAt,
            retryAfter: response?.headers?.get?.("retry-after") || null
          });
          return response;
        } catch (error) {
          requestTelemetry.push({
            provider,
            host: safeUrl.host,
            path: safeUrl.path,
            method: String(options.method || "GET").toUpperCase(),
            status: Number(error?.status || 0) || null,
            durationMs: Date.now() - startedAt,
            errorCode: String(error?.code || ""),
            error: String(error?.message || error).slice(0, 240)
          });
          throw error;
        }
      };
      const freeDirectoryPageCounts = { mycityinfo: 100, pretoriahub: 900, websdocs: 100, hotfrog: 100, opendi: 100 };
      if (provider === "overture" && typeof getProviderPageState === "function") {
        // Overture's cursor is a row offset, not a fixed page number. Use a
        // large temporary modulus until the feed returns its exact row count.
        providerPageCount = 1000000;
        const state = await getProviderPageState(provider, providerPageCount);
        providerPage = state.page;
      } else if (provider === "openstreetmap" && typeof getProviderPageState === "function") {
        providerPageCount = Math.max(1, OVERPASS_URLS.length);
        const state = await getProviderPageState(provider, providerPageCount);
        providerPage = state.page;
      } else if (typeof getProviderPageState === "function" && (provider === "pretoriaeast" || provider === "ccbc")) {
        providerPageCount = provider === "pretoriaeast" ? PRETORIA_EAST_PAGE_COUNT : 60;
        const state = await getProviderPageState(provider, providerPageCount);
        providerPage = state.page;
      } else if (typeof getProviderPageState === "function" && freeDirectoryPageCounts[provider]) {
        providerPageCount = freeDirectoryPageCounts[provider];
        const state = await getProviderPageState(provider, providerPageCount);
        providerPage = state.page * 20;
      }
      const result=provider==="overture"
        ? await discoverOverture({maxCandidates:providerRemaining,pageOffset:providerPage,stageId:stage.id,fetchImpl:providerFetch})
        : provider==="pretoriaeast"
          ? await discoverPretoriaEast({maxCandidates:providerRemaining,pageOffset:providerPage,fetchImpl:providerFetch})
        : provider==="ccbc"
          ? await discoverCcbc({maxCandidates:providerRemaining,pageOffset:providerPage,fetchImpl:providerFetch})
          : provider==="openstreetmap"
            ? await (async()=>{
                const osmQueries=openStreetMapQueriesForStage(stage,queries);
                if(!osmQueries.length) throw new Error("OpenStreetMap has no query geometry for this discovery stage.");
                return discoverOpenStreetMap({maxCandidates:providerRemaining,queries:osmQueries,endpointOffset:providerPage,fetchImpl:providerFetch});
              })()
            : provider==="hotfrog"
              ? await discoverHotfrog({maxCandidates:providerRemaining,queries,pageOffset:providerPage,fetchImpl:providerFetch})
              : provider==="opendi"
                ? await discoverOpendi({maxCandidates:providerRemaining,queries,pageOffset:providerPage,fetchImpl:providerFetch})
                : provider==="pretoriahub"
                  ? await discoverPretoriaHub({maxCandidates:providerRemaining,queries,pageOffset:providerPage,fetchImpl:providerFetch})
                  : provider==="mycityinfo"
                    ? await discoverMyCityInfo({
                        maxCandidates:providerRemaining,
                        queries:Array.isArray(stage.queries) && stage.queries.length ? stage.queries : queries,
                        pageOffset:providerPage,
                        fetchImpl:providerFetch,
                        filterCandidates:async candidates=>filterFreshCandidates(candidates,provider)
                      })
                    : provider==="foursquare"
                      ? await discoverFoursquare({maxCandidates:providerRemaining,queries,fetchImpl:providerFetch})
                      : await discoverWebsDocs({maxCandidates:providerRemaining,queries,pageOffset:providerPage,fetchImpl:providerFetch});

      if (provider === "overture" && Number(result?.totalCandidateCount) > 0) {
        providerPageCount = Number(result.totalCandidateCount);
      }
      const providerCandidates=Array.isArray(result?.candidates)?result.candidates:[];
      const freshCandidates=await filterFreshCandidates(providerCandidates,provider);
      let uniqueAdded=0;

      // Filter known/queued websites before filling the per-attempt candidate
      // limit. Otherwise a page of 20 old sites prevents the later providers
      // from ever being queried, even when they could supply fresh prospects.
      for(const candidate of freshCandidates){
        const normalized=normalizeWebsite(candidate?.website||candidate?.normalized||"");
        if(!normalized||seen.has(normalized)) continue;
        seen.add(normalized);
        allCandidates.push({
          ...candidate,
          provider: candidate.provider || provider,
          region: getCandidateRegion(candidate)
        });
        uniqueAdded++;
        if(allCandidates.length>=maxCandidates) break;
      }

      const candidateCount=Number(result?.candidateCount||providerCandidates.length||0);
      // Keep extracted count and deduped count visible, but let the caller
      // measure freshness against Neon before deciding whether this page yielded
      // anything new. Page rotation remains bounded and is never marked depleted.
      if (typeof recordProviderPageResult === "function" && providerPageCount) {
        const pageToRecord = provider === "overture"
          ? (Number(result?.nextOffset) === 0
              ? Number(result?.totalCandidateCount || providerPageCount) - 1
              : Number(result?.nextOffset) - 1)
          : provider === "pretoriaeast"
            ? Number(result?.page ?? providerPage)
            : freeDirectoryPageCounts[provider] ? Math.floor(providerPage / 20) : providerPage;
        const websDocsExhausted = provider === "websdocs" &&
          Array.isArray(result?.queries) &&
          result.queries.length > 0 &&
          result.queries.every(query => query.hasNext === false);
        const cursorPageCount = websDocsExhausted
          ? 1
          : provider === "pretoriaeast" ? Number(result?.pageCount || providerPageCount) : providerPageCount;
        await recordProviderPageResult(provider, pageToRecord, cursorPageCount, uniqueAdded > 0);
      }

      attempts.push({
        provider,
        status:uniqueAdded ? "success" : (candidateCount ? "known_only" : "empty"),
        page: Number(result?.page ?? providerPage),
        candidateCount,
        freshCandidateCount:uniqueAdded,
        uniqueCandidatesAdded:uniqueAdded,
        httpRequestCount: requestTelemetry.length - providerRequestStart,
        httpRequestBudgetExhausted,
        ...(httpRequestBudgetReason ? { httpRequestBudgetReason } : {}),
        telemetry:result?.telemetry || (
          result?.pagesFetched != null || result?.profilesFetched != null
            ? { pagesFetched: result.pagesFetched || 0, profilesFetched: result.profilesFetched || 0 }
            : null
        ),
        queries:result?.queries||null,
        providerDiagnostics:result?.errors||[]
      });
      await recordSuccess(provider);
    }catch(error){
      const message=String(error?.message||error);
      const providerRequests = requestTelemetry.slice(providerRequestStart);
      errors.push({provider,message,status:error?.status||null});
      const dailyHttpBudgetExhausted = error?.code === "HTTP_DAILY_BUDGET_EXHAUSTED";
      const anyHttpBudgetExhausted = dailyHttpBudgetExhausted || error?.code === "HTTP_REQUEST_BUDGET_EXHAUSTED";
      attempts.push({
        provider,
        status: dailyHttpBudgetExhausted ? "daily_http_budget_exhausted" : anyHttpBudgetExhausted ? "http_request_budget_exhausted" : "failed",
        message,
        httpStatus:error?.status||null,
        ...(error?.responseDiagnostics ? { responseDiagnostics: error.responseDiagnostics } : {}),
        ...(Array.isArray(error?.providerErrors) ? { providerErrors: error.providerErrors } : {}),
        httpRequestCount: providerRequests.length
      });
      if (provider === "mycityinfo" && [404, 410].includes(Number(error?.status || 0)) &&
          providerPageCount && typeof recordProviderPageResult === "function") {
        try {
          // A missing archive page is a permanent route miss, not a transient
          // network failure. Advance only this stage's cursor to avoid retrying
          // the same unavailable city/page after every cooldown.
          await recordProviderPageResult(
            provider, Math.floor(providerPage / 20), providerPageCount, false, stage.id
          );
        } catch (cursorError) {
          errors.push({provider, message:"Could not advance MyCityInfo cursor after permanent archive miss: " + String(cursorError?.message || cursorError)});
        }
      }
      if (provider === "openstreetmap" && error?.code !== "HTTP_DAILY_BUDGET_EXHAUSTED" && providerPageCount && typeof recordProviderPageResult === "function") {
        try {
          // A 406/429 must not fan out immediately. Advance the durable cursor
          // so the next cooled-down attempt starts at a different public endpoint.
          await recordProviderPageResult(provider, providerPage, providerPageCount, false);
        } catch (cursorError) {
          errors.push({provider, message:"Could not advance Overpass endpoint cursor: " + String(cursorError?.message || cursorError)});
        }
      }
      if (!anyHttpBudgetExhausted) await recordFailure(provider,error);
    }
  }

  if(!allCandidates.length){
    const error=new Error("No configured discovery provider returned usable website candidates.");
    error.providerErrors=errors;
    error.attempts=attempts;
    error.httpRequests=requestTelemetry;
    throw error;
  }

  return {
    source:"multi_provider",
    provider:"multi_provider",
    candidates:allCandidates,
    candidateCount:allCandidates.length,
    errors,
    attempts,
    stage:stage.id,
    stageLabel:stage.label,
    failoverUsed:attempts.findIndex(item=>item.status==="success")>0,
    httpRequests: requestTelemetry,
    telemetry:{
      httpRequestCount: requestTelemetry.length,
      providersAttempted:attempts.filter(item=>!["unavailable","disabled","cooldown","daily_budget_exhausted","monthly_budget_exhausted","daily_http_budget_exhausted","http_request_budget_exhausted","stage_unsupported"].includes(item.status)).length,
      providersWithCandidates:attempts.filter(item=>item.status==="success").length,
      providersEmpty:attempts.filter(item=>item.status==="empty").length,
      providersFailed:attempts.filter(item=>item.status==="failed").length,
      providersBudgetExhausted:attempts.filter(item=>item.httpRequestBudgetExhausted === true || ["daily_budget_exhausted","monthly_budget_exhausted","daily_http_budget_exhausted","http_request_budget_exhausted"].includes(item.status)).length,
      providersCoolingDown:attempts.filter(item=>item.status==="cooldown").length,
      providersDisabled:attempts.filter(item=>item.status==="disabled").length,
      rawCandidateCount:attempts.reduce((sum,item)=>sum+Number(item.candidateCount||0),0),
      uniqueCandidateCount:allCandidates.length
    }
  };
}

module.exports={
  WEBS_DOCS_URL,FOURSQUARE_URL,FOURSQUARE_MONTHLY_LIMIT,PROVIDER_ORDER,PREPARATION_PROVIDER_ORDER,PRIMARY_DISCOVERY_PROVIDERS,MAX_PROVIDERS_PER_DISCOVERY_ATTEMPT,LOCAL_QUERIES,GAUTENG_QUERIES,SOUTH_AFRICA_QUERIES,DISCOVERY_STAGES,preparationProviderOrderForStage,preparationProviderStartOffset,coreProviderCountForStage,providerCandidateLimitForStage,rotateFallbackProviders,
  getDiscoveryStage,nextEnabledDiscoveryStageId,providerQueries,providerPageOffsetForAttempt,providerSupportsStage,extractWebsDocsCandidates,discoverWebsDocs,extractFoursquareCandidates,discoverFoursquare,openStreetMapQueriesForStage,discoverWithProviders,getCandidateRegion
};
