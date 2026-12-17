const dns = require("node:dns").promises;
const http = require("node:http");
const https = require("node:https");
const net = require("node:net");
const { cleanBusinessName } = require("./prospectIdentity");
const { isExcludedHostname } = require("./discoveryUrl");
const { isStoreLocatorWebsite } = require("./discoveryCandidateQualification");

const MAX_REDIRECTS = 2;
const MAX_RESPONSE_BYTES = 256 * 1024;
const REQUEST_TIMEOUT_MS = 5000;

function ipv6Groups(ip) {
  let value = String(ip || "").toLowerCase().split("%")[0];
  if (value.includes(".")) {
    const lastColon = value.lastIndexOf(":");
    const ipv4 = value.slice(lastColon + 1);
    if (net.isIP(ipv4) !== 4) return null;
    const octets = ipv4.split(".").map(Number);
    value = value.slice(0, lastColon + 1) +
      (((octets[0] << 8) | octets[1]).toString(16)) + ":" +
      (((octets[2] << 8) | octets[3]).toString(16));
  }
  const halves = value.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = 8 - left.length - right.length;
  if ((halves.length === 1 && missing !== 0) || (halves.length === 2 && missing < 1)) return null;
  const parts = [...left, ...Array(missing).fill("0"), ...right];
  if (parts.length !== 8 || parts.some(part => !/^[0-9a-f]{1,4}$/.test(part))) return null;
  return parts.map(part => parseInt(part, 16));
}

function isPrivateOrReservedIp(ip) {
  const version = net.isIP(String(ip || "").split("%")[0]);
  if (version === 4) {
    const [a,b,c] = ip.split(".").map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && (b === 0 || b === 168)) || (a === 192 && b === 88 && c === 99) ||
      (a === 198 && b >= 18 && b <= 19) || (a === 198 && b === 51 && c === 100) ||
      (a === 203 && b === 0 && c === 113) || a >= 224;
  }
  if (version === 6) {
    const groups = ipv6Groups(ip);
    if (!groups) return true;
    const allFirstFiveZero = groups.slice(0, 5).every(group => group === 0);
    const mapped = allFirstFiveZero && groups[5] === 0xffff;
    if (mapped) {
      const v4 = [
        groups[6] >> 8, groups[6] & 255,
        groups[7] >> 8, groups[7] & 255
      ].join(".");
      return isPrivateOrReservedIp(v4);
    }
    const unspecifiedOrLoopback = groups.slice(0, 7).every(group => group === 0) &&
      (groups[7] === 0 || groups[7] === 1);
    const first = groups[0];
    const second = groups[1];
    return unspecifiedOrLoopback ||
      first < 0x2000 || first > 0x3fff ||
      (first & 0xfe00) === 0xfc00 ||
      (first & 0xffc0) === 0xfe80 ||
      (first & 0xff00) === 0xff00 ||
      (first === 0x2001 && second <= 0x01ff) ||
      (first === 0x2001 && second === 0x0db8) ||
      first === 0x2002 ||
      (first === 0x3fff && (second & 0xf000) === 0);
  }
  return true;
}

async function resolvePublicAddresses(hostname, options = {}) {
  const host = String(hostname || "").toLowerCase().replace(/^\[|\]$/g, "");
  if (!host || host === "localhost" || host.endsWith(".local") || host.endsWith(".internal")) {
    return { ok: false, reason: "blocked_hostname" };
  }
  const literalFamily = net.isIP(host);
  if (literalFamily) return isPrivateOrReservedIp(host)
    ? { ok: false, reason: "blocked_address" }
    : { ok: true, addresses: [{ address: host, family: literalFamily }] };
  const resolve4 = options.resolve4 || dns.resolve4.bind(dns);
  const resolve6 = options.resolve6 || dns.resolve6.bind(dns);
  const family = async (resolver, number) => {
    try { return (await resolver(host)).map(address => ({ address, family: number })); }
    catch (error) {
      const code = String(error && error.code || "").toUpperCase();
      if (code === "ENODATA" || code === "ENOTFOUND") return [];
      throw error;
    }
  };
  try {
    let dnsTimer;
    const values = await Promise.race([
      Promise.all([family(resolve4, 4), family(resolve6, 6)]),
      new Promise((_, reject) => {
        dnsTimer = setTimeout(() => {
          const error = new Error("Homepage DNS verification timed out.");
          error.code = "VERIFICATION_DNS_TIMEOUT";
          reject(error);
        }, Math.max(250, Math.min(Number(options.dnsTimeoutMs) || 3000, 5000)));
      })
    ]).finally(() => clearTimeout(dnsTimer));
    const addresses = values.flat();
    if (!addresses.length) return { ok: false, reason: "dns_no_addresses" };
    if (addresses.some(item => isPrivateOrReservedIp(item.address))) return { ok: false, reason: "blocked_address" };
    return { ok: true, addresses };
  } catch (error) {
    return { ok: false, reason: String(error && error.code || "dns_temporary_error").toUpperCase(), deferred: true };
  }
}

function createPinnedLookup(addresses) {
  const safe = (addresses || []).filter(item => net.isIP(item.address) === item.family && !isPrivateOrReservedIp(item.address));
  if (!safe.length) throw new Error("No validated public address is available.");
  return (hostname, options, callback) => {
    const requested = typeof options === "number" ? options : Number(options && options.family || 0);
    const compatible = requested ? safe.filter(item => item.family === requested) : safe;
    if (!compatible.length) {
      const error = new Error("No validated address exists for the requested family.");
      error.code = "ENOTFOUND";
      return callback(error);
    }
    if (options && typeof options === "object" && options.all) return callback(null, compatible);
    return callback(null, compatible[0].address, compatible[0].family);
  };
}

function requestHtml(url, addresses, options = {}) {
  const parsed = new URL(url);
  const transport = parsed.protocol === "https:" ? https : http;
  const timeout = Math.max(500, Math.min(Number(options.timeoutMs) || REQUEST_TIMEOUT_MS, REQUEST_TIMEOUT_MS));
  const limit = Math.max(1024, Math.min(Number(options.maxBytes) || MAX_RESPONSE_BYTES, MAX_RESPONSE_BYTES));
  return new Promise((resolve, reject) => {
    let settled = false;
    let bytes = 0;
    const chunks = [];
    const request = transport.request(parsed, {
      method: "GET",
      lookup: createPinnedLookup(addresses),
      headers: { "User-Agent": "Site Rescue Studio Website Identity Verifier/1.0", Accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.1", "Accept-Encoding": "identity", Connection: "close" },
      ...(parsed.protocol === "https:" && net.isIP(parsed.hostname) === 0 ? { servername: parsed.hostname } : {})
    }, response => {
      const status = Number(response.statusCode || 0);
      const location = response.headers.location || null;
      if (status >= 300 && status < 400 && location) {
        response.resume(); settled = true; clearTimeout(timer);
        resolve({ status, location, contentType: String(response.headers["content-type"] || "").toLowerCase(), body: "" }); return;
      }
      response.on("data", chunk => {
        bytes += chunk.length;
        if (bytes > limit) {
          const remaining = Math.max(0, limit - (bytes - chunk.length));
          if (remaining > 0) chunks.push(chunk.subarray(0, remaining));
          bytes = limit;
          settled = true;
          clearTimeout(timer);
          const body = Buffer.concat(chunks).toString("utf8");
          response.destroy();
          resolve({
            status,
            location: null,
            contentType: String(response.headers["content-type"] || "").toLowerCase(),
            body,
            truncated: true
          });
          return;
        }
        chunks.push(chunk);
      });
      response.on("end", () => {
        if (settled) return;
        settled = true; clearTimeout(timer);
        resolve({
          status,
          location: null,
          contentType: String(response.headers["content-type"] || "").toLowerCase(),
          body: Buffer.concat(chunks).toString("utf8")
        });
      });
      response.on("error", error => {
        if (settled) return;
        settled = true; clearTimeout(timer); reject(error);
      });
    });
    const timer = setTimeout(() => {
      const error = new Error("Homepage verification request timed out.");
      error.code = "VERIFICATION_TIMEOUT";
      request.destroy(error);
    }, timeout);
    request.on("error", error => {
      if (settled) return;
      settled = true; clearTimeout(timer); reject(error);
    });
    request.end();
  });
}

function decodeHtml(value) {
  return String(value || "").replace(/&amp;/gi, "&").replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'").replace(/&lt;/gi, "<").replace(/&gt;/gi, ">");
}

function extractHomepageIdentity(html) {
  const source = String(html || "").slice(0, MAX_RESPONSE_BYTES);
  const structuredSource = source;
  const clean = source.replace(/<(script|style|noscript)\b[^>]*>[\s\S]*?<\/\1>/gi, " ");
  const getText = pattern => decodeHtml((clean.match(pattern) || [])[1] || "").replace(/<[^>]+>/g, " ").trim();
  const title = getText(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
  const h1 = getText(/<h1\b[^>]*>([\s\S]*?)<\/h1>/i);
  const og = clean.match(/<meta\b[^>]*property=["']og:site_name["'][^>]*content=["']([^"']+)["'][^>]*>/i) ||
    clean.match(/<meta\b[^>]*content=["']([^"']+)["'][^>]*property=["']og:site_name["'][^>]*>/i);
  const names = [];
  if (og && og[1]) names.push({ source: "og:site_name", value: decodeHtml(og[1]).trim() });
  if (title) names.push({ source: "title", value: title });
  if (h1) names.push({ source: "h1", value: h1 });
  const structured = structuredSource.match(/<script\b[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/i);
  if (structured && structured[1]) {
    try {
      const parsed = JSON.parse(structured[1]);
      const visit = item => {
        if (!item || typeof item !== "object") return;
        if (typeof item.name === "string") names.push({ source: "json-ld", value: item.name.trim() });
        if (Array.isArray(item)) item.forEach(visit);
        else if (Array.isArray(item["@graph"])) item["@graph"].forEach(visit);
      };
      visit(parsed);
    } catch {}
  }
  const visibleText = decodeHtml(clean.replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").slice(0, 12000);
  return {
    names: names.filter(item => item.value),
    parked: /\b(?:account suspended|website suspended|hosting account suspended|domain parked|parked domain|domain for sale|buy this domain|this domain is for sale)\b/i.test(visibleText)
  };
}

function strongBusinessIdentityMatch(expected, observed) {
  const normalize = value => String(value || "").toLowerCase()
    .replace(/&/g, " and ")
    .replace(/\b(?:pty|ltd|limited|inc|incorporated|cc|corp|corporation|the)\b/g, " ")
    .replace(/[^a-z0-9]+/g, " ").trim();
  const compact = value => normalize(value).replace(/\s+/g, "");
  const firstCompact = compact(expected);
  const secondCompact = compact(observed);
  if (firstCompact.length >= 4 && firstCompact === secondCompact) return true;

  const tokens = value => normalize(value).split(/\s+/).filter(token => token.length > 1).map(token => {
    if (token.length > 5 && token.endsWith("ies")) return token.slice(0, -3) + "y";
    if (token.length > 5 && token.endsWith("s") && !token.endsWith("ss")) return token.slice(0, -1);
    return token;
  });
  const firstTokens = tokens(expected);
  const secondTokens = tokens(observed);
  if (firstTokens.length < 2 || secondTokens.length < 2) return false;

  const first = new Set(firstTokens);
  const second = new Set(secondTokens);
  const weakLeadingTokens = new Set([
    "service", "station", "business", "company", "group", "solution",
    "solutions", "centre", "center", "shop", "store", "school"
  ]);
  const distinctiveLeadingToken =
    firstTokens[0].length >= 4 && !weakLeadingTokens.has(firstTokens[0]);

  // A complete expected name inside a longer title is a strong association.
  if (distinctiveLeadingToken && firstTokens.every(token => second.has(token))) return true;

  // Directory records often append suburb, service or category wording to a
  // real brand name. Accept a shorter homepage brand only when it begins with
  // the expected distinctive name and all of its tokens belong to that name.
  if (
    distinctiveLeadingToken &&
    secondTokens[0] === firstTokens[0] &&
    secondTokens.every(token => first.has(token))
  ) return true;

  // A distinctive two-token brand prefix can remain reliable even when
  // the first token is short (for example, "Top Kids" vs "Top Kids Mondeor").
  const weakBrandTokens = new Set([
    "the", "and", "for", "service", "services", "business", "company",
    "group", "school", "centre", "center", "shop", "store"
  ]);
  if (
    firstTokens.length >= 2 &&
    secondTokens.length >= 2 &&
    firstTokens[0] === secondTokens[0] &&
    firstTokens[1] === secondTokens[1] &&
    firstTokens[0].length + firstTokens[1].length >= 7 &&
    !weakBrandTokens.has(firstTokens[0]) &&
    !weakBrandTokens.has(firstTokens[1])
  ) return true;

  const overlap = [...first].filter(token => second.has(token)).length;
  return overlap >= 2 && overlap / Math.max(first.size, second.size) >= 0.7;
}

async function verifyHomepageCandidate(candidate, options = {}) {
  const expectedName = cleanBusinessName(candidate && (candidate.business_name || candidate.name));
  if (!expectedName) {
    return { status: "manual_review", reason: "expected_business_name_missing", evidence: {} };
  }
  let current;
  try { current = new URL(String(candidate && candidate.website || "")); }
  catch { return { status: "rejected", reason: "invalid_url", evidence: {} }; }
  if (!["http:", "https:"].includes(current.protocol) || current.username || current.password ||
      isExcludedHostname(current.hostname) || isStoreLocatorWebsite(current.href)) {
    return { status: "rejected", reason: "unsafe_url", evidence: {} };
  }
  const maxRedirects = Math.max(0, Math.min(Number(options.maxRedirects === undefined ? MAX_REDIRECTS : options.maxRedirects), MAX_REDIRECTS));
  const request = options.request || requestHtml;
  const reserve = options.reserveRequest || (async () => true);
  const resolve = options.resolvePublicAddresses || resolvePublicAddresses;
  const redirects = [];
  let response = null;
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const expectedPort = current.protocol === "https:" ? "443" : "80";
    if (current.port && current.port !== expectedPort) return { status: "rejected", reason: "nonstandard_port", evidence: { redirects } };
    const dnsResult = await resolve(current.hostname, options);
    if (!dnsResult.ok) return { status: dnsResult.deferred ? "deferred" : "rejected", reason: dnsResult.reason, evidence: { redirects } };
    const reservation = await reserve();
    if (reservation !== true) {
      const reason = reservation && typeof reservation === "object" && reservation.reason
        ? String(reservation.reason) : "verification_budget_exhausted";
      return { status: "deferred", reason, evidence: { redirects } };
    }
    try { response = await request(current.href, dnsResult.addresses, { timeoutMs: options.timeoutMs, maxBytes: options.maxBytes }); }
    catch (error) {
      return { status: "deferred", reason: String(error && error.code || "NETWORK_ERROR").toUpperCase(), evidence: { redirects } };
    }
    if (response.status >= 300 && response.status < 400 && response.location) {
      if (hop >= maxRedirects) return { status: "manual_review", reason: "redirect_limit", evidence: { redirects } };
      let next;
      try { next = new URL(response.location, current); }
      catch { return { status: "manual_review", reason: "invalid_redirect", evidence: { redirects } }; }
      if (!["http:", "https:"].includes(next.protocol) || next.username || next.password ||
          isExcludedHostname(next.hostname) || isStoreLocatorWebsite(next.href)) {
        return { status: "rejected", reason: "unsafe_or_platform_redirect", evidence: { redirects } };
      }
      redirects.push({ from: current.href, to: next.href, status: response.status });
      current = next;
      continue;
    }
    break;
  }
  const status = Number(response && response.status || 0);
  const evidence = { finalUrl: current.href, httpStatus: status, redirects };
  if (status === 404 || status === 410) return { status: "rejected", reason: "http_" + status, evidence };
  if (status === 403 || status === 429 || status >= 500 || status === 0) return { status: "deferred", reason: "http_" + (status || "unknown"), evidence };
  if (status < 200 || status >= 300) return { status: "manual_review", reason: "http_" + status, evidence };
  const contentType = String(response.contentType || "").toLowerCase();
  if (contentType && !/(?:text\/html|application\/xhtml\+xml)/i.test(contentType)) {
    return { status: "manual_review", reason: "homepage_not_html", evidence: { ...evidence, contentType } };
  }
  const extracted = extractHomepageIdentity(response.body);
  evidence.identityCandidates = extracted.names;
  evidence.parked = extracted.parked;
  if (extracted.parked) return { status: "rejected", reason: "parked_or_suspended", evidence };
  const match = extracted.names.find(item => strongBusinessIdentityMatch(expectedName, item.value));
  if (!match) {
    if (response.truncated) {
      return { status: "manual_review", reason: "homepage_response_truncated", evidence };
    }
    return { status: "manual_review", reason: extracted.names.length ? "homepage_identity_mismatch" : "homepage_identity_missing", evidence };
  }
  return { status: "verified", verifiedName: match.value, reason: "homepage_identity_match",
    evidence: { ...evidence, matchedSource: match.source, expectedBusinessName: expectedName } };
}

module.exports = { verifyHomepageCandidate, extractHomepageIdentity, resolvePublicAddresses, isPrivateOrReservedIp, createPinnedLookup, requestHtml, strongBusinessIdentityMatch, REQUEST_TIMEOUT_MS, MAX_REDIRECTS, MAX_RESPONSE_BYTES };
