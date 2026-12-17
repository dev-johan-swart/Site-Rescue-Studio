const { URL } = require("url");
const dns = require("dns").promises;
const net = require("net");
const http = require("node:http");
const https = require("node:https");
const zlib = require("node:zlib");
const { Readable } = require("node:stream");
const { AsyncLocalStorage } = require("node:async_hooks");
const scanDeadlineContext = new AsyncLocalStorage();
function getScanRemainingMs() {
  const deadlineAt = scanDeadlineContext.getStore();
  return Number.isFinite(deadlineAt) ? Math.max(0, deadlineAt - Date.now()) : Infinity;
}

function resolveScanDeadline(requestedDeadlineAt, now = Date.now(), maxDurationMs = 180000) {
  const defaultDeadlineAt = now + maxDurationMs;
  if (requestedDeadlineAt === undefined || requestedDeadlineAt === null) return defaultDeadlineAt;
  const requested = Number(requestedDeadlineAt);
  return Number.isFinite(requested) ? Math.min(requested, defaultDeadlineAt) : now;
}

const { saveProspect } =
  require("../lib/prospectStore");
const { isAllowedScannedDestination } = require("../lib/scannedDestination");
const { cleanBusinessName, emailCandidate, selectPrimaryEmail } = require("../lib/prospectIdentity");
const { runBrowserInspection } = require("../lib/browserInspection");

const USER_AGENT =
  "Site Rescue Studio Website Health Scanner/3.0";

const FETCH_TIMEOUT = 15000;

const MAX_CRAWL_PAGES = 8;
const MAX_DISCOVERED_LINKS = 80;
const MAX_LINKS_TO_TEST = 30;

/*
 * Route reliability is broader than page crawling, but it must
 * remain bounded so a website with many slow internal URLs
 * cannot make the main scan spend minutes waiting on routes.
 */
const MAX_ROUTE_HEALTH_CHECKS = 12;
const ROUTE_HEALTH_FETCH_TIMEOUT = 8000;
const DISCOVERY_FETCH_TIMEOUT = 5000;
const MAX_SITEMAP_CANDIDATES = 3;
const MAX_EVIDENCE_ROUTES = 12;
const EVIDENCE_ROUTE_CONCURRENCY = 4;

function debugTiming(label, startedAt) {
  console.log(
    `[V3 TIMING] ${label} — ${Date.now() - startedAt}ms`
  );
}

function cleanText(value = "") {
  return String(value)
    .replace(/\s+/g, " ")
    .trim();
}

function getAttribute(tag, attribute) {
  const escapedAttribute =
    String(attribute).replace(
      /[.*+?^${}()|[\]\\]/g,
      "\\$&"
    );

  const regex = new RegExp(
    `\\b${escapedAttribute}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>` + "`" + `]+))`,
    "i"
  );

  const match = tag.match(regex);

  if (!match) {
    return "";
  }

  return cleanText(
    match[1] ??
    match[2] ??
    match[3] ??
    ""
  );
}

/*
 * --------------------------------------------------------
 * ACCESSIBLE LINK NAME
 * --------------------------------------------------------
 */

function getAccessibleLinkName(link) {
  const ariaLabel =
    getAttribute(
      link,
      "aria-label"
    ) || "";

  const ariaLabelledby =
    getAttribute(
      link,
      "aria-labelledby"
    ) || "";

  const title =
    getAttribute(
      link,
      "title"
    ) || "";

  const role =
    getAttribute(
      link,
      "role"
    ) || "";

  /*
   * Visible text inside the complete link element.
   *
   * SVG content is removed so SVG <title>/<desc>
   * does not incorrectly become visible link text.
   */
  const visibleText =
    cleanText(
      link
        .replace(
          /<svg[\s\S]*?<\/svg>/gi,
          " "
        )
        .replace(
          /<[^>]+>/g,
          " "
        )
    );

  /*
   * Image alternative text.
   */
  const imageAltMatch =
    link.match(
      /<img\b[^>]*\balt\s*=\s*["']([^"']*)["']/i
    );

  const imageAlt =
    imageAltMatch
      ? cleanText(
          imageAltMatch[1]
        )
      : "";

  /*
   * SVG accessibility information.
   */
  const svgAriaLabelMatch =
    link.match(
      /<svg\b[^>]*\baria-label\s*=\s*["']([^"']+)["']/i
    );

  const svgAriaLabel =
    svgAriaLabelMatch
      ? cleanText(
          svgAriaLabelMatch[1]
        )
      : "";

  const svgTitleMatch =
    link.match(
      /<svg[\s\S]*?<title[^>]*>([\s\S]*?)<\/title>/i
    );

  const svgTitle =
    svgTitleMatch
      ? cleanText(
          svgTitleMatch[1]
        )
      : "";

  const svgDescMatch =
    link.match(
      /<svg[\s\S]*?<desc[^>]*>([\s\S]*?)<\/desc>/i
    );

  const svgDescription =
    svgDescMatch
      ? cleanText(
          svgDescMatch[1]
        )
      : "";

  /*
   * JavaScript interaction.
   */
  const onclick =
    getAttribute(
      link,
      "onclick"
    ) || "";

  /*
   * href.
   */
  const href =
    getAttribute(
      link,
      "href"
    ) || "";

  const hasOnclick =
    Boolean(
      onclick.trim()
    );

  /*
   * SVG presence.
   */
  const hasSvg =
    /<svg\b/i.test(
      link
    );

  /*
   * Icon-only link.
   */
  const isIconLink =
    hasSvg &&
    !visibleText;

  /*
   * JavaScript navigation/control.
   */
  const isJavaScriptControl =
    hasOnclick &&
    (
      !href ||
      href === "#" ||
      /^javascript:/i.test(
        href
      )
    );

  /*
   * An accessible name can come from
   * several valid sources.
   */
  const hasAccessibleName =
    Boolean(
      ariaLabel ||
      ariaLabelledby ||
      visibleText ||
      title ||
      imageAlt ||
      svgAriaLabel ||
      svgTitle ||
      svgDescription
    );

  return {
    ariaLabel,
    ariaLabelledby,
    title,
    role,
    visibleText,
    imageAlt,
    svgAriaLabel,
    svgTitle,
    svgDescription,
    href,
    onclick,
    hasOnclick,
    hasSvg,
    isIconLink,
    isJavaScriptControl,
    hasAccessibleName
  };
}

function extractTags(html, tagName) {
  const regex = new RegExp(
    `<${tagName}\\b[^>]*>`,
    "gi"
  );

  return html.match(regex) || [];
}

function extractElements(html, tagName) {
  const regex = new RegExp(
    `<${tagName}\\b[^>]*>[\\s\\S]*?<\\/${tagName}>`,
    "gi"
  );

  return html.match(regex) || [];
}

function classifyContactLink(link) {
  const href =
    getAttribute(link, "href") || "";

  const dataHref =
    getAttribute(link, "data-href") || "";

  const dataUrl =
    getAttribute(link, "data-url") || "";

  const dataLink =
    getAttribute(link, "data-link") || "";

  const dataWhatsApp =
    getAttribute(link, "data-whatsapp") || "";

  const dataPhone =
    getAttribute(link, "data-phone") || "";

  const dataEmail =
    getAttribute(link, "data-email") || "";

  const onclick =
    getAttribute(link, "onclick") || "";

  const ariaLabel =
    getAttribute(link, "aria-label") || "";

  const title =
    getAttribute(link, "title") || "";

  const visibleText =
    cleanText(
      link
        .replace(
          /<svg[\s\S]*?<\/svg>/gi,
          " "
        )
        .replace(
          /<[^>]+>/g,
          " "
        )
    );

  /*
   * Only destination-bearing attributes are used
   * to establish CLICKABLE contact evidence.
   *
   * Text such as "WhatsApp" alone does not make
   * a link clickable.
   */
  const destinations = [
    href,
    dataHref,
    dataUrl,
    dataLink,
    dataWhatsApp,
    dataPhone,
    dataEmail,
    onclick
  ]
    .filter(Boolean)
    .join(" ");

  const normalizedDestinations =
    destinations
      .replace(/&amp;/gi, "&")
      .replace(/&#x2F;/gi, "/")
      .replace(/&#47;/gi, "/")
      .trim();

  const normalizedText =
    `${visibleText} ${ariaLabel} ${title}`
      .toLowerCase();

  /*
   * PHONE
   *
   * Recognise normal tel: links as well as
   * JavaScript/data-attribute representations
   * containing an explicit telephone destination.
   */
  const clickablePhone =
    /(?:^|[\s"'=(])tel\s*:/i.test(
      normalizedDestinations
    ) ||
    /\b(?:tel|telephone|phone|call)\s*[:=]\s*["']?\+?\d/i.test(
      normalizedDestinations
    );

  /*
   * EMAIL
   *
   * mailto: remains the strongest signal.
   * A data/onClick destination containing a
   * genuine email address is also accepted.
   */
  const clickableEmail =
    /(?:^|[\s"'=(])mailto\s*:/i.test(
      normalizedDestinations
    ) ||
    /\b(?:mailto|email)\s*[:=]\s*["']?[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i.test(
      normalizedDestinations
    );

  /*
   * WHATSAPP
   *
   * Cover the common official and redirect
   * formats used by real websites.
   */
  const clickableWhatsApp =
    /(?:wa\.me|wa\.link|api\.whatsapp\.com|web\.whatsapp\.com|chat\.whatsapp\.com|whatsapp:\/\/)/i.test(
      normalizedDestinations
    );

  /*
   * Keep text/accessibility evidence separate.
   *
   * This does NOT make the link clickable.
   */
  const mentionsWhatsApp =
    /\bwhatsapp\b/i.test(
      normalizedText
    );

  return {
    href,
    clickablePhone,
    clickableEmail,
    clickableWhatsApp,
    mentionsWhatsApp
  };
}

function extractTextBetween(html, tagName) {
  const regex = new RegExp(
    `<${tagName}\\b[^>]*>([\\s\\S]*?)<\\/${tagName}>`,
    "gi"
  );

  const results = [];

  let match;

  while ((match = regex.exec(html)) !== null) {
    const text = cleanText(
      match[1]
        .replace(/<[^>]+>/g, " ")
        .replace(/&nbsp;/gi, " ")
    );

    if (text) {
      results.push(text);
    }
  }

  return results;
}

function getMetaContent(html, name) {
  const escapedName = name.replace(
    /[.*+?^${}()|[\]\\]/g,
    "\\$&"
  );

  const regex = new RegExp(
    `<meta\\b[^>]*(?:name|property)\\s*=\\s*["']${escapedName}["'][^>]*>`,
    "i"
  );

  const match = html.match(regex);

  if (!match) {
    return "";
  }

  return getAttribute(match[0], "content");
}

function hasMeta(html, name) {
  return Boolean(
    getMetaContent(html, name)
  );
}

function finding(
  title,
  description,
  status,
  weight = 1,
  severity = "info"
) {
  return {
    title,
    description,
    status,
    weight,
    severity
  };
}


function calculateWeightedScore(checks) {
  if (!Array.isArray(checks) || !checks.length) {
    return 0;
  }

  let totalWeight = 0;
  let earnedWeight = 0;

  for (const check of checks) {
    const weight =
      typeof check.weight === "number" &&
      Number.isFinite(check.weight)
        ? check.weight
        : 0;

    totalWeight += weight;

    if (check.status === "pass") {
      earnedWeight += weight;
    } else if (check.status === "warning") {
      earnedWeight += weight * 0.5;
    }
  }

  if (totalWeight <= 0) {
    return 0;
  }

  return Math.round(
    (earnedWeight / totalWeight) * 100
  );
}

function calculateRouteReliabilityScore(routeHealthSummary) {
  if (!routeHealthSummary || !Array.isArray(routeHealthSummary.routes)) {
    return null;
  }
  const scoreableRoutes =
    routeHealthSummary.routes.filter(
      route =>
        route?.status === "working" ||
        route?.status === "broken" ||
        route?.status === "unreachable"
    );
  if (scoreableRoutes.length < 3) {
    return null;
  }
  const workingRoutes =
    scoreableRoutes.filter(
      route => route.status === "working"
    ).length;
  return Math.round(
    (workingRoutes / scoreableRoutes.length) * 100
  );
}

function stripIpBrackets(hostname) {
  return String(hostname || "").replace(/^\[|\]$/g, "");
}

function isBlockedHostname(hostname) {
  const host =
    String(hostname || "").toLowerCase();

  const blockedHosts = [
    "localhost",
    "localhost.localdomain",
    "0.0.0.0",
    "127.0.0.1",
    "::1",
    "[::1]"
  ];

  if (blockedHosts.includes(host)) {
    return true;
  }

  if (
    host.endsWith(".local") ||
    host.endsWith(".internal")
  ) {
    return true;
  }

  return false;
}

function isHttpUrl(value) {
  try {
    const parsed = new URL(value);

    return (
      parsed.protocol === "http:" ||
      parsed.protocol === "https:"
    );
  } catch {
    return false;
  }
}

function normalizeUrl(value, baseUrl = null) {
  try {
    const parsed = baseUrl
      ? new URL(value, baseUrl)
      : new URL(value);

    if (
      parsed.protocol !== "http:" &&
      parsed.protocol !== "https:"
    ) {
      return null;
    }

    /*
     * Remove fragments.
     *
     * #contact does not represent another
     * page and should not be crawled separately.
     */

    parsed.hash = "";

    /*
     * Remove common tracking parameters.
     */

    const trackingParameters = [
      "utm_source",
      "utm_medium",
      "utm_campaign",
      "utm_term",
      "utm_content",
      "fbclid",
      "gclid",
      "mc_cid",
      "mc_eid"
    ];

    for (const parameter of trackingParameters) {
      parsed.searchParams.delete(parameter);
    }

    /*
     * Normalize trailing slash except for root.
     */

    if (
      parsed.pathname.length > 1 &&
      parsed.pathname.endsWith("/")
    ) {
      parsed.pathname =
        parsed.pathname.slice(0, -1);
    }

    return parsed.href;
  } catch {
    return null;
  }
}

function isSameOrigin(urlA, urlB) {
  try {
    return (
      new URL(urlA).origin ===
      new URL(urlB).origin
    );
  } catch {
    return false;
  }
}

function getPathname(url) {
  try {
    return new URL(url).pathname || "/";
  } catch {
    return "/";
  }
}

function analyzeCanonicalDomain(pageUrl, canonical) {
  try {
    const publicUrl = new URL(pageUrl);
    const canonicalUrl = new URL(canonical, pageUrl);
    const normalizeHostname = hostname =>
      String(hostname || "").toLowerCase().replace(/^www\./, "");
    const publicHostname = normalizeHostname(publicUrl.hostname);
    const canonicalHostname = normalizeHostname(canonicalUrl.hostname);
    return {
      mismatch: Boolean(publicHostname) && Boolean(canonicalHostname) &&
        publicHostname !== canonicalHostname,
      publicHostname,
      canonicalHostname,
      canonicalUrl: canonicalUrl.href
    };
  } catch {
    return {
      mismatch: false,
      publicHostname: "",
      canonicalHostname: "",
      canonicalUrl: canonical || null
    };
  }
}

function sleep(ms) {
  return new Promise(resolve =>
    setTimeout(resolve, ms)
  );
}

async function fetchWithTimeout(
  url,
  options = {},
  timeout = FETCH_TIMEOUT
) {
  const remainingMs = getScanRemainingMs();
  if (remainingMs <= 0) {
    const error = new Error("Scan hard deadline exceeded.");
    error.code = "SCAN_DEADLINE_EXCEEDED";
    throw error;
  }
  timeout = Math.max(1, Math.min(timeout, remainingMs));
  const controller =
    new AbortController();

  const timer = setTimeout(
    () => controller.abort(),
    timeout
  );

  try {
    return await fetch(url, {
      ...options,
      signal: controller.signal
    });
  } finally {
    clearTimeout(timer);
  }
}

function createPinnedLookup(addresses) {
  const safe = (Array.isArray(addresses) ? addresses : [])
    .filter(item => item && net.isIP(item.address) === Number(item.family))
    .filter(item => !isPrivateOrReservedIp(item.address));
  if (!safe.length) throw new Error("No validated public IP address is available for this connection.");
  return (hostname, options, callback) => {
    const requestedFamily = typeof options === "number"
      ? options
      : Number(options?.family || 0);
    const compatible = requestedFamily
      ? safe.filter(item => item.family === requestedFamily)
      : safe;
    if (!compatible.length) {
      const error = new Error("No validated address exists for the requested IP family.");
      error.code = "ENOTFOUND";
      return callback(error);
    }
    if (options && typeof options === "object" && options.all) {
      return callback(null, compatible);
    }
    const selected = compatible[0];
    return callback(null, selected.address, selected.family);
  };
}

async function fetchPinnedWithTimeout(url, options = {}, timeout = FETCH_TIMEOUT, addresses = []) {
  const remainingMs = getScanRemainingMs();
  if (remainingMs <= 0) {
    const error = new Error("Scan hard deadline exceeded.");
    error.code = "SCAN_DEADLINE_EXCEEDED";
    throw error;
  }
  const parsed = new URL(url);
  const transport = parsed.protocol === "https:" ? https : http;
  const lookup = createPinnedLookup(addresses);
  const headers = {
    ...(options.headers && typeof options.headers.forEach === "function"
      ? Object.fromEntries(options.headers.entries())
      : (options.headers || {}))
  };
  if (!Object.keys(headers).some(key => key.toLowerCase() === "accept-encoding")) {
    headers["Accept-Encoding"] = "gzip, deflate, br";
  }
  const safeTimeout = Math.max(1, Math.min(Number(timeout) || FETCH_TIMEOUT, remainingMs));
  return new Promise((resolve, reject) => {
    let settled = false;
    const request = transport.request(parsed, {
      method: options.method || "GET",
      headers,
      lookup,
      autoSelectFamily: true,
      autoSelectFamilyAttemptTimeout: 250,
      ...(parsed.protocol === "https:" && net.isIP(stripIpBrackets(parsed.hostname)) === 0
        ? { servername: stripIpBrackets(parsed.hostname) }
        : {})
    }, response => {
      const responseHeaders = new Headers();
      for (const [key, value] of Object.entries(response.headers || {})) {
        if (value !== undefined) {
          if (Array.isArray(value)) value.forEach(item => responseHeaders.append(key, String(item)));
          else responseHeaders.set(key, String(value));
        }
      }
      settled = true;
      const responseStatus = response.statusCode || 502;
      let responseStream = response;
      if (![204, 205, 304].includes(responseStatus)) {
        const encoding = String(response.headers?.["content-encoding"] || "").toLowerCase();
        if (encoding === "gzip") responseStream = response.pipe(zlib.createGunzip());
        else if (encoding === "deflate") responseStream = response.pipe(zlib.createInflate());
        else if (encoding === "br") responseStream = response.pipe(zlib.createBrotliDecompress());
        if (responseStream !== response) {
          responseHeaders.delete("content-encoding");
          responseHeaders.delete("content-length");
        }
        responseStream.once("end", () => clearTimeout(timer));
        responseStream.once("close", () => clearTimeout(timer));
      } else {
        response.resume();
        clearTimeout(timer);
      }
      const responseBody = [204, 205, 304].includes(responseStatus) ? null : Readable.toWeb(responseStream);
      resolve(new Response(responseBody, {
        status: responseStatus,
        statusText: response.statusMessage || "",
        headers: responseHeaders
      }));
    });
    const timer = setTimeout(() => {
      const error = new Error("Website connection exceeded its time budget.");
      error.code = "SCAN_FETCH_TIMEOUT";
      request.destroy(error);
    }, safeTimeout);
    request.once("error", error => {
      clearTimeout(timer);
      if (!settled) reject(error);
    });
    request.once("close", () => {
      if (!request.res) clearTimeout(timer);
    });
    if (options.signal) {
      if (options.signal.aborted) request.destroy(new Error("Website request aborted."));
      else options.signal.addEventListener("abort", () => request.destroy(new Error("Website request aborted.")), { once: true });
    }
    if (options.body !== undefined && options.body !== null) request.write(options.body);
    request.end();
  });
}

async function fetchPublicUrl(
  startUrl,
  options = {},
  timeout = FETCH_TIMEOUT,
  maxRedirects = 5
) {
  let currentUrl =
    String(startUrl);

  for (
    let redirectCount = 0;
    redirectCount <= maxRedirects;
    redirectCount++
  ) {
    const parsed =
      new URL(currentUrl);

    if (
      parsed.protocol !== "http:" &&
      parsed.protocol !== "https:"
    ) {
      throw new Error(
        "Only HTTP and HTTPS URLs can be scanned."
      );
    }

    const redirectedHostnameCheck = await isPublicHostname(parsed.hostname);
    if (!redirectedHostnameCheck.ok) {
      throw new Error(
        "The website redirected to an address that cannot be scanned [" +
          redirectedHostnameCheck.reason + "]."
      );
    }

    const response =
      await fetchPinnedWithTimeout(
        currentUrl,
        options,
        timeout,
        redirectedHostnameCheck.addresses
      );

    if (
      response.status < 300 ||
      response.status >= 400
    ) {
      try { Object.defineProperty(response, "url", { value: currentUrl, configurable: true }); } catch {}
      return response;
    }

    const location =
      response.headers.get(
        "location"
      );

    if (!location) {
      try { Object.defineProperty(response, "url", { value: currentUrl, configurable: true }); } catch {}
      return response;
    }
    try { await response.body?.cancel(); } catch {}

    let nextUrl;

    try {
      nextUrl =
        new URL(
          location,
          currentUrl
        ).href;
    } catch {
      throw new Error(
        "The website returned an invalid redirect."
      );
    }

    currentUrl =
      nextUrl;
  }

  throw new Error(
    "The website redirected too many times."
  );
}

function detectPageAccessIssue(
  html,
  response
) {
  const status =
    Number(response?.status || 0);

  const body =
    String(html || "").toLowerCase();

  /*
   * HTTP statuses that mean the scanner did not
   * receive normal page content.
   *
   * These are access/server limitations, not
   * automatic evidence that the customer's
   * website content is missing.
   */
  const limitedStatuses =
    new Set([
      401,
      403,
      429,
      500,
      502,
      503,
      504
    ]);

  const statusLimited =
    limitedStatuses.has(status);

  /*
   * Only use strong challenge indicators.
   *
   * We deliberately avoid generic phrases such as
   * "security check" because those can legitimately
   * appear in normal website content.
   */
  const challengePatterns = [
    /just a moment/i,
    /cf-chl-/i,
    /__cf_chl_/i,
    /challenge-platform/i,
    /checking your browser/i,
    /verify you are human/i,
    /verifying you are human/i
  ];

  const challengeDetected =
    challengePatterns.some(
      pattern =>
        pattern.test(body)
    );

  if (
    statusLimited ||
    challengeDetected
  ) {
    let reason =
      "";

    if (statusLimited) {
      reason =
        `The page returned HTTP ${status}.`;
    } else {
      reason =
        "The returned page appears to be an automated-access or security challenge.";
    }

    return {
      limited:
        true,

      status,

      challengeDetected,

      reason
    };
  }

  return {
    limited:
      false,

    status,

    challengeDetected:
      false,

    reason:
      ""
  };
}

/*
 * --------------------------------------------------------
 * SECURITY & TRUST ANALYSIS
 * --------------------------------------------------------
 */

function analyzeSecurity(
  html,
  response,
  targetUrl,
  finalUrl
) {

  const headers = response.headers;

  const protocol =
      new URL(finalUrl).protocol;

  const isHttps =
      protocol === "https:";

  const contentSecurityPolicy =
      headers.get("content-security-policy");

  const strictTransportSecurity =
      headers.get("strict-transport-security");

  const xContentTypeOptions =
      headers.get("x-content-type-options");

  const referrerPolicy =
      headers.get("referrer-policy");

  const permissionsPolicy =
      headers.get("permissions-policy");

  const frameOptions =
      headers.get("x-frame-options");

  const crossOriginOpenerPolicy =
      headers.get("cross-origin-opener-policy");

  const serverHeader =
      headers.get("server");

  const poweredByHeader =
      headers.get("x-powered-by");

  const insecureResourceMatches =
      html.match(
          /<(?:script|img|iframe|embed|object|video|audio|source|track)\b[^>]*(?:src|data)\s*=\s*["']http:\/\//gi
      ) || [];

  const insecureStylesheetMatches =
      html.match(
          /<link\b[^>]*rel\s*=\s*["'][^"']*stylesheet[^"']*["'][^>]*href\s*=\s*["']http:\/\//gi
      ) || [];

  const insecureFormMatches =
      html.match(
          /<form\b[^>]*action\s*=\s*["']http:\/\//gi
      ) || [];

  const metaRefreshHttp =
      /<meta\b[^>]*http-equiv\s*=\s*["']refresh["'][^>]*http:\/\//i.test(
          html
      );

  const checks = [];

  /*
   * HTTPS
   */

  checks.push(
      isHttps
          ? finding(
              "HTTPS",
              "The website is served over HTTPS.",
              "pass",
              15
          )
          : finding(
              "HTTPS",
              "The website is not currently being served over HTTPS.",
              "fail",
              15,
              "high"
          )
  );

  /*
   * HTTP → HTTPS redirect
   *
   * Only meaningful when the supplied URL was HTTP.
   */

  let httpRedirectStatus = "not_applicable";
  let httpRedirectMessage =
      "The supplied website URL already uses HTTPS.";

  try {

      const suppliedUrl =
          new URL(targetUrl);

      if (
          suppliedUrl.protocol ===
          "http:"
      ) {

          if (
              new URL(finalUrl).protocol ===
              "https:"
          ) {

              httpRedirectStatus =
                  "pass";

              httpRedirectMessage =
                  "The HTTP address redirects to HTTPS.";

          } else {

              httpRedirectStatus =
                  "warning";

              httpRedirectMessage =
                  "The HTTP address did not finish on an HTTPS URL.";
          }
      }

  } catch {}

  if (
      httpRedirectStatus ===
      "pass"
  ) {

      checks.push(
          finding(
              "HTTP to HTTPS redirect",
              httpRedirectMessage,
              "pass",
              8
          )
      );

  } else if (
      httpRedirectStatus ===
      "warning"
  ) {

      checks.push(
          finding(
              "HTTP to HTTPS redirect",
              httpRedirectMessage,
              "warning",
              8,
              "medium"
          )
      );

  }

  /*
   * HSTS
   */

  if (!isHttps) {

      checks.push(
          finding(
              "HSTS",
              "HSTS could not be meaningfully assessed because the final page is not HTTPS.",
              "warning",
              8,
              "medium"
          )
      );

  } else if (
      strictTransportSecurity
  ) {

      checks.push(
          finding(
              "HSTS",
              "Strict-Transport-Security is present.",
              "pass",
              8
          )
      );

  } else {

      checks.push(
          finding(
              "HSTS",
              "No Strict-Transport-Security header was detected.",
              "warning",
              8,
              "low"
          )
      );
  }

  /*
   * Content Security Policy
   */

  checks.push(
      contentSecurityPolicy
          ? finding(
              "Content Security Policy",
              "A Content-Security-Policy header was detected.",
              "pass",
              8
          )
          : finding(
              "Content Security Policy",
              "No Content-Security-Policy header was detected. Consider reviewing whether a CSP can be safely introduced.",
              "warning",
              8,
              "low"
          )
  );

  /*
   * X-Content-Type-Options
   */

  checks.push(
      /nosniff/i.test(
          xContentTypeOptions || ""
      )
          ? finding(
              "X-Content-Type-Options",
              "X-Content-Type-Options: nosniff is present.",
              "pass",
              6
          )
          : finding(
              "X-Content-Type-Options",
              "X-Content-Type-Options: nosniff was not detected.",
              "warning",
              6,
              "low"
          )
  );

  /*
   * Referrer Policy
   */

  checks.push(
      referrerPolicy
          ? finding(
              "Referrer Policy",
              `A Referrer-Policy header was detected: ${referrerPolicy}.`,
              "pass",
              5
          )
          : finding(
              "Referrer Policy",
              "No Referrer-Policy header was detected.",
              "warning",
              5,
              "low"
          )
  );

  /*
   * Permissions Policy
   */

  checks.push(
      permissionsPolicy
          ? finding(
              "Permissions Policy",
              "A Permissions-Policy header was detected.",
              "pass",
              5
          )
          : finding(
              "Permissions Policy",
              "No Permissions-Policy header was detected.",
              "warning",
              5,
              "low"
          )
  );

  /*
   * Clickjacking protection
   */

  const hasFrameProtection =
      Boolean(
          frameOptions ||
          (
              contentSecurityPolicy &&
              /frame-ancestors/i.test(
                  contentSecurityPolicy
              )
          )
      );

  checks.push(
      hasFrameProtection
          ? finding(
              "Clickjacking protection",
              "Frame protection was detected through X-Frame-Options or CSP frame-ancestors.",
              "pass",
              6
          )
          : finding(
              "Clickjacking protection",
              "No X-Frame-Options or CSP frame-ancestors protection was detected.",
              "warning",
              6,
              "low"
          )
  );

  /*
   * Cross-Origin Opener Policy
   */

  checks.push(
      crossOriginOpenerPolicy
          ? finding(
              "Cross-Origin Opener Policy",
              `A Cross-Origin-Opener-Policy header was detected: ${crossOriginOpenerPolicy}.`,
              "pass",
              4
          )
          : finding(
              "Cross-Origin Opener Policy",
              "No Cross-Origin-Opener-Policy header was detected.",
              "warning",
              4,
              "low"
          )
  );

  /*
   * Mixed / insecure resources
   */

  if (
      isHttps &&
      insecureResourceMatches.length > 0
  ) {

      checks.push(
          finding(
              "Insecure resources",
              `${insecureResourceMatches.length} HTTP resource reference(s) were detected on an HTTPS page.`,
              "fail",
              12,
              "high"
          )
      );

  } else {

      checks.push(
          finding(
              "Insecure resources",
              "No obvious HTTP resource references were detected in the page HTML.",
              "pass",
              12
          )
      );
  }

  /*
   * Insecure form submission
   */

  if (
      insecureFormMatches.length > 0
  ) {

      checks.push(
          finding(
              "Insecure form submission",
              `${insecureFormMatches.length} form action(s) were detected using HTTP.`,
              "fail",
              10,
              "high"
          )
      );

  } else {

      checks.push(
          finding(
              "Insecure form submission",
              "No HTTP form submission endpoints were detected.",
              "pass",
              10
          )
      );
  }

  /*
   * Meta refresh to HTTP
   */

  checks.push(
      metaRefreshHttp
          ? finding(
              "Insecure redirect reference",
              "A meta refresh referencing an HTTP destination was detected.",
              "warning",
              5,
              "medium"
          )
          : finding(
              "Insecure redirect reference",
              "No obvious HTTP meta-refresh destination was detected.",
              "pass",
              5
          )
  );

  /*
   * Server information disclosure
   *
   * This is deliberately LOW priority.
   */

  if (
      serverHeader ||
      poweredByHeader
  ) {

      const disclosed = [];

      if (serverHeader) {
          disclosed.push(
              `Server: ${serverHeader}`
          );
      }

      if (poweredByHeader) {
          disclosed.push(
              `X-Powered-By: ${poweredByHeader}`
          );
      }

      checks.push(
          finding(
              "Server information disclosure",
              `Server technology information was exposed in response headers (${disclosed.join("; ")}).`,
              "warning",
              4,
              "low"
          )
      );

  } else {

      checks.push(
          finding(
              "Server information disclosure",
              "No Server or X-Powered-By disclosure was detected.",
              "pass",
              4
          )
      );
  }

  /*
   * SECURITY SCORE
   */

  const securityScore =
      calculateWeightedScore(
          checks
      );

  return {
      score:
          securityScore,

      checks,

      headers: {
          hsts:
              Boolean(
                  strictTransportSecurity
              ),
          csp:
              Boolean(
                  contentSecurityPolicy
              ),
          xContentTypeOptions:
              Boolean(
                  /nosniff/i.test(
                      xContentTypeOptions || ""
                  )
              ),
          referrerPolicy:
              Boolean(
                  referrerPolicy
              ),
          permissionsPolicy:
              Boolean(
                  permissionsPolicy
              ),
          frameProtection:
              hasFrameProtection,
          crossOriginOpenerPolicy:
              Boolean(
                  crossOriginOpenerPolicy
              )
      },

      evidence: {
          insecureResources:
              insecureResourceMatches.length + insecureStylesheetMatches.length,

          insecureForms:
              insecureFormMatches.length,

          serverHeader:
              serverHeader || null,

          poweredBy:
              poweredByHeader || null
      }
  };
}

/*
 * --------------------------------------------------------
 * STRUCTURED DATA
 * --------------------------------------------------------
 */

function analyzeStructuredData(html) {
  const scripts =
    extractTextBetween(
      html,
      "script"
    );

  const schemaTypes =
    new Set();

  let jsonLdCount = 0;
  let validJsonLdCount = 0;

  for (const script of scripts) {
    const trimmed =
      script.trim();

    if (!trimmed) {
      continue;
    }

    const looksLikeJsonLd =
      /"@context"\s*:\s*"https?:\/\/schema\.org/i.test(
        trimmed
      ) ||
      /"@type"\s*:/i.test(
        trimmed
      );

    if (!looksLikeJsonLd) {
      continue;
    }

    jsonLdCount += 1;

    try {
      const data =
        JSON.parse(trimmed);

      validJsonLdCount += 1;

      const collectTypes = (
        value,
        visited = new Set()
      ) => {
        if (!value) {
          return;
        }

        if (
          typeof value === "object"
        ) {
          if (visited.has(value)) {
            return;
          }

          visited.add(value);
        }

        if (Array.isArray(value)) {
          for (const item of value) {
            collectTypes(
              item,
              visited
            );
          }

          return;
        }

        if (
          typeof value !== "object"
        ) {
          return;
        }

        const type =
          value["@type"];

        if (
          typeof type === "string"
        ) {
          schemaTypes.add(
            type.trim()
          );
        }

        if (Array.isArray(type)) {
          for (const item of type) {
            if (
              typeof item === "string"
            ) {
              schemaTypes.add(
                item.trim()
              );
            }
          }
        }

        if (value["@graph"]) {
          collectTypes(
            value["@graph"],
            visited
          );
        }

        for (
          const key of Object.keys(value)
        ) {
          if (
            key !== "@graph" &&
            key !== "@type" &&
            typeof value[key] === "object"
          ) {
            collectTypes(
              value[key],
              visited
            );
          }
        }
      };

      collectTypes(data);
    } catch {
      /*
       * Invalid JSON-LD is ignored.
       */
    }
  }

  const supportedTypes = [
    "LocalBusiness",
    "Organization",
    "WebSite",
    "FAQPage",
    "BreadcrumbList",
    "Product",
    "Article",
    "WebPage",
    "ContactPage",
    "AboutPage",
    "Service",
    "Person",
    "Review",
    "AggregateRating",
    "ImageObject",
    "VideoObject",
    "Event",
    "Recipe",
    "JobPosting",
    "MedicalBusiness",
    "Dentist",
    "Restaurant",
    "Store"
  ];

  const detectedTypes =
    supportedTypes.filter(type =>
      [...schemaTypes].some(
        detected =>
          detected.toLowerCase() ===
          type.toLowerCase()
      )
    );

  const otherTypes =
    [...schemaTypes].filter(
      type =>
        !supportedTypes.some(
          supported =>
            supported.toLowerCase() ===
            type.toLowerCase()
        )
    );

  return {
    present:
      jsonLdCount > 0,

    jsonLdCount,

    validJsonLdCount,

    detectedTypes,

    otherTypes,

    valid:
      validJsonLdCount > 0
  };
}

/*
 * --------------------------------------------------------
 * PAGE CATEGORY / PRIORITY
 * --------------------------------------------------------
 */

function scorePageCandidate( url, anchorText = "" ) { const path = getPathname(url).toLowerCase(); const text = cleanText(anchorText).toLowerCase(); const combined = `${path} ${text}`; let score = 0; /* * -------------------------------------------------- * STRONG BUSINESS PAGE SIGNALS * -------------------------------------------------- */ const strongSignals = [ { pattern: /\bcontact(?:-us)?\b/, score: 100 }, { pattern: /\bquote\b|\bget-a-quote\b|\brequest-a-quote\b/, score: 95 }, { pattern: /\bbook(?:ing)?\b|\bappointment\b|\bschedule\b/, score: 90 }, { pattern: /\blocation\b|\bdirections\b/, score: 85 }, { pattern: /\bservices?\b/, score: 75 }, { pattern: /\babout\b|\bwho-we-are\b/, score: 70 }, { pattern: /\bpricing\b|\bprices\b/, score: 60 }, { pattern: /\bteam\b/, score: 45 }, { pattern: /\bfaq\b/, score: 35 } ]; for ( const signal of strongSignals ) { if ( signal.pattern.test(combined) ) { score = Math.max( score, signal.score ); } } /* * -------------------------------------------------- * NAVIGATION LABEL SIGNALS * -------------------------------------------------- * * These give additional weight when the * visible navigation text confirms the * purpose of the page. */ if ( /\bcontact\b|\bcontact us\b/.test(text) ) { score += 30; } if ( /\bservices?\b/.test(text) ) { score += 20; } if ( /\babout\b/.test(text) ) { score += 15; } if ( /\bquote\b|\bget a quote\b/.test(text) ) { score += 25; } if ( /\bbook\b|\bappointment\b|\bschedule\b/.test(text) ) { score += 20; } if ( /\blocation\b|\bdirections\b/.test(text) ) { score += 20; } /* * -------------------------------------------------- * LOW-PRIORITY / NON-BUSINESS PAGES * -------------------------------------------------- * * These pages should normally not consume * crawler capacity. */ const lowPrioritySignals = [ /\/privacy(?:\.html)?$/i, /\/terms(?:\.html)?$/i, /\/login(?:\.html)?$/i, /\/signin(?:\.html)?$/i, /\/register(?:\.html)?$/i, /\/checkout(?:\.html)?$/i, /\/cart(?:\.html)?$/i, /\/account(?:\.html)?$/i, /\/feed(?:\.html)?$/i, /\/tag\//i, /\/category\//i, /\/author\//i ]; for ( const pattern of lowPrioritySignals ) { if ( pattern.test(path) ) { score -= 100; } } /* * -------------------------------------------------- * GENERIC INTERNAL PAGE * -------------------------------------------------- * * A real internal HTML page that does not * match a strong business signal still gets * a small baseline score. * * This is important because the crawler should * be able to inspect legitimate pages that use * unusual URL names. */ if ( score === 0 && path !== "/" && !lowPrioritySignals.some( pattern => pattern.test(path) ) ) { score = 10; } return score; }

/*
 * --------------------------------------------------------
 * INTERNAL PAGE DISCOVERY
 * --------------------------------------------------------
 */

function extractAnchorElements(html) {
  const regex =
    /<a\b[^>]*>[\s\S]*?<\/a>/gi;

  return html.match(regex) || [];
}

function discoverInternalPages(
  html,
  baseUrl
) {
  
  const links =
    extractAnchorElements(
    html
  );

  const candidates =
    new Map();

  for (const link of links) {
    const href =
  getAttribute(
    link,
    "href"
  ) || "";

const onclick =
  getAttribute(
    link,
    "onclick"
  ) || "";

const trimmedHref =
  href.trim();

/*
 * Some websites use JavaScript navigation
 * instead of href attributes.
 *
 * Example:
 *
 * onclick="navigateTo('services')"
 *
 * Identify the destination, but do not assume
 * it is a real server-side page yet.
 */
let javascriptDestination = "";

const navigationMatch =
  onclick.match(
    /(?:navigateTo|goTo|openPage|showPage|loadPage)\s*\(\s*['"]([^'"]+)['"]\s*\)/i
  );

if (
  navigationMatch
) {
  javascriptDestination =
    navigationMatch[1].trim();
}

/*
 * If there is no href and no recognised
 * JavaScript destination, this is not a
 * crawlable internal page.
 */
if (
  !trimmedHref &&
  !javascriptDestination
) {
  continue;
}

/*
 * JavaScript navigation destinations may
 * represent SPA sections rather than actual
 * URLs.
 *
 * We record them separately rather than
 * blindly converting them into URLs.
 */
if (
  !trimmedHref &&
  javascriptDestination
) {
  
  continue;
}

    if (
      trimmedHref.startsWith("#") ||
      trimmedHref.startsWith("mailto:") ||
      trimmedHref.startsWith("tel:") ||
      trimmedHref.startsWith("javascript:")
    ) {
      continue;
    }

    const normalized =
      normalizeUrl(
        trimmedHref,
        baseUrl
      );

    if (!normalized) {
      continue;
    }

    if (
      !isSameOrigin(
        normalized,
        baseUrl
      )
    ) {
      continue;
    }

    const parsed =
      new URL(normalized);

    /*
     * Skip obvious files.
     */

    const extension =
      parsed.pathname
        .split(".")
        .pop()
        .toLowerCase();

    const ignoredExtensions = [
      "jpg",
      "jpeg",
      "png",
      "gif",
      "webp",
      "svg",
      "ico",
      "pdf",
      "zip",
      "doc",
      "docx",
      "xls",
      "xlsx",
      "ppt",
      "pptx",
      "mp3",
      "mp4",
      "webm",
      "avi",
      "mov",
      "css",
      "js",
      "json",
      "xml"
    ];

    if (
      ignoredExtensions.includes(
        extension
      )
    ) {
      continue;
    }

    const anchorText =
      cleanText(
        link
          .replace(
            /<svg[\s\S]*?<\/svg>/gi,
            " "
          )
          .replace(
            /<[^>]+>/g,
            " "
          )
      );

    const score =
      scorePageCandidate(
        normalized,
        anchorText
      );

    const existing =
      candidates.get(
        normalized
      );

    if (
      !existing ||
      score > existing.score
    ) {
      candidates.set(
        normalized,
        {
          url: normalized,
          anchorText,
          score
        }
      );
    }
  }

  return [
    ...candidates.values()
  ]
    .sort(
      (a, b) =>
        b.score - a.score
    )
    .slice(
      0,
      MAX_DISCOVERED_LINKS
    );
}

/*
 * --------------------------------------------------------
 * BUSINESS SIGNAL ANALYSIS
 * --------------------------------------------------------
 */

function classifyFormEvidence(
  formHtml,
  source = "server-html"
) {
  const htmlValue = String(formHtml || "");
  const formText = cleanText(
    htmlValue
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<[^>]+>/g, " ")
  );
  const tags = htmlValue.match(/<(?:input|textarea|select)\b[^>]*>/gi) || [];
  const fields = tags.map(tag => ({
    type: (
      getAttribute(tag,"type") ||
      (/^<textarea/i.test(tag) ? "textarea" : /^<select/i.test(tag) ? "select" : "text")
    ).toLowerCase(),
    name: getAttribute(tag,"name"),
    placeholder: getAttribute(tag,"placeholder"),
    ariaLabel: getAttribute(tag,"aria-label")
  }));
  const fieldText = fields.map(f => [f.name,f.placeholder,f.ariaLabel].join(" ")).join(" ");
  const combined = (formText+" "+fieldText).toLowerCase();
  const hasMessage = fields.some(f => f.type==="textarea" || /message|comment|enquir|question|details|request/i.test([f.name,f.placeholder,f.ariaLabel].join(" ")));
  const hasEmail = fields.some(f => f.type==="email" || /email|e-mail/i.test([f.name,f.placeholder,f.ariaLabel].join(" ")));
  const hasPhone = fields.some(f => f.type==="tel" || /phone|telephone|mobile|cell|contact-number/i.test([f.name,f.placeholder,f.ariaLabel].join(" ")));
  const hasName = fields.some(f => /(^|[-_ ])name|full.?name|first.?name|surname/i.test([f.name,f.placeholder,f.ariaLabel].join(" ")));
  const hasPassword = fields.some(f => f.type==="password");
  const hasSearch = fields.some(f => f.type==="search" || /(^|[-_ ])search|(^|[-_ ])query|(^|[-_ ])q$/i.test(f.name));
  const quote = /request.?a?.?quote|get.?a?.?quote|quote/i.test(combined);
  const booking = /book|booking|appointment|schedule/i.test(combined);
  const enquiry = /contact|enquir|reach.?us|get.?in.?touch|send.?message|request/i.test(combined);
  const submitText = cleanText(htmlValue.match(/<button\b[^>]*>([\s\S]*?)<\/button>/i)?.[1] || "");
  const hasSubmit = /<button\b/i.test(htmlValue) || /<input\b[^>]*type\s*=\s*["']?submit\b/i.test(htmlValue);
  const searchOnly = hasSearch && !hasMessage && !hasEmail && !hasPhone && !hasName && !quote && !booking && !enquiry;
  let type = "generic";
  if (searchOnly) type="search";
  else if (hasPassword && !hasMessage && !quote && !booking && !enquiry) type="login";
  else if (quote) type="quote";
  else if (booking) type="booking";
  else if (enquiry || hasMessage) type="contact";
  else if (hasEmail && /subscribe|newsletter|updates/i.test(combined)) type="newsletter";
  const contactIntent = !searchOnly && type!=="login" && type!=="newsletter" &&
    (hasMessage || hasName || hasPhone || hasEmail || quote || booking || enquiry);
  const confidence =
    (hasMessage && (hasEmail || hasPhone || hasName)) || quote || booking || (hasName && hasEmail)
      ? "high" : contactIntent ? "medium" : "low";
  return {
    source,type,confidence,contactIntent,fields:fields.length,
    fieldTypes:fields.map(f=>f.type),
    fieldLabels:fields.map(f=>f.name||f.placeholder||f.ariaLabel||"").filter(Boolean).slice(0,12),
    hasSubmit,
    action:getAttribute(htmlValue,"action") || null,
    submitText:submitText || null
  };
}


function cleanCompanyName(value) {
  const name = cleanText(String(value || "").replace(/&amp;/gi, "&").replace(/&#\d+;/g, " "));
  if (!name || name.length > 160) return null;
  if (/^(?:head office|office|address|contact us|home|welcome|about us)$/i.test(name)) return null;
  // Address-shaped strings are contact/location evidence, not business names.
  const addressPrefix = /^(?:head office|registered office|office address|main office)\s*[:\-]/i.test(name);
  const addressTerms = /\b(?:street|st\.?|road|rd\.?|avenue|ave\.?|drive|dr\.?|boulevard|blvd\.?|lane|ln\.?|crescent|close|parkway|suite|unit|po box|postal code)\b/i.test(name);
  const numberedAddress = /^\d{1,5}\s+\S+/.test(name);
  const addressContext = addressTerms && /\b\d{1,5}\b/.test(name);
  const postalAddress = addressTerms && /,\s*[^,]+,\s*\d{4}\b/.test(name);
  if (addressPrefix || numberedAddress || addressContext || postalAddress) return null;
  return name;
}

function extractContactValues(html, pageUrl) {
  const result = { companyName: null, contactName: null, emails: [], phones: [] };
  const add = (kind, raw, source, confidence = "high") => {
    const value = String(raw || "").trim();
    if (!value) return;
    if (kind === "email") {
      const match = value.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i);
      if (!match) return;
      const normalized = match[0].toLowerCase();
      const candidate = emailCandidate({ value: match[0], normalized, url: pageUrl, source, confidence });
      if (!candidate) return;
      if (!result.emails.some(item => item.normalized === normalized)) result.emails.push(candidate);
      return;
    }
    const match = value.match(/(?:\+27|0)\s?(?:\(?\d{2}\)?)[\s-]?\d{3}[\s-]?\d{4}/);
    if (!match) return;
    const normalized = match[0].replace(/[^\d+]/g, "");
    if (!result.phones.some(item => item.normalized === normalized)) result.phones.push({ value: match[0].trim(), normalized, url: pageUrl, source, confidence });
  };
  for (const link of extractElements(String(html || ""), "a")) {
    const href = getAttribute(link, "href").replace(/&amp;/gi, "&");
    const email = href.match(/^mailto:([^?]+)/i);
    const phone = href.match(/^tel:([^?]+)/i);
    if (email) { try { add("email", decodeURIComponent(email[1]), "mailto"); } catch { add("email", email[1], "mailto"); } }
    if (phone) { try { add("phone", decodeURIComponent(phone[1]), "tel"); } catch { add("phone", phone[1], "tel"); } }
    add("email", getAttribute(link, "data-email"), "data-email");
    add("phone", getAttribute(link, "data-phone"), "data-phone");
  }
  const visibleText = String(html || "")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;|&#160;/gi, " ")
    .replace(/&amp;/gi, "&");
  (visibleText.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi) || []).forEach(value => add("email", value, "visible-text", "medium"));
  (visibleText.match(/(?:\+27|0)\s?(?:\(?\d{2}\)?)[\s-]?\d{3}[\s-]?\d{4}/g) || []).forEach(value => add("phone", value, "visible-text", "medium"));
  const visited = new Set();
  const walk = (value, contactContext = false) => {
    if (!value || typeof value !== "object" || visited.has(value)) return;
    visited.add(value);
    if (Array.isArray(value)) { value.forEach(walk); return; }
    const rawType = value["@type"];
    const types = (Array.isArray(rawType) ? rawType : [rawType]).filter(Boolean).map(type => String(type).toLowerCase());
    const isBusiness = types.some(type => /organization|localbusiness|store|restaurant|professionalservice|medicalbusiness/.test(type));
    if (isBusiness && !result.companyName && typeof value.name === "string") result.companyName = cleanBusinessName(value.name);
    if ((types.includes("contactpoint") || (contactContext && types.includes("person"))) && !result.contactName && typeof value.name === "string") result.contactName = value.name.trim().slice(0, 160) || null;
    (Array.isArray(value.email) ? value.email : [value.email]).forEach(item => add("email", item, "json-ld"));
    (Array.isArray(value.telephone) ? value.telephone : [value.telephone]).forEach(item => add("phone", item, "json-ld"));
    Object.keys(value).forEach(key => {
      if (key !== "@type" && value[key] && typeof value[key] === "object") {
        walk(value[key], contactContext || key.toLowerCase() === "contactpoint");
      }
    });
  };
  for (const script of extractTextBetween(String(html || ""), "script")) {
    if (!/"@type"\s*:/.test(script)) continue;
    try { walk(JSON.parse(script)); } catch {}
  }
  if (!result.companyName) {
    result.companyName = cleanBusinessName(
      getMetaContent(html, "og:site_name") ||
      getMetaContent(html, "application-name")
    );
  }
  return result;
}

function analyzeBusinessSignals(
  html,
  pageUrl
 ) {
  const contactValues = extractContactValues(html, pageUrl);
  const pageText =
    cleanText(
      html
        .replace(
          /<script[\s\S]*?<\/script>/gi,
          " "
        )
        .replace(
          /<style[\s\S]*?<\/style>/gi,
          " "
        )
        .replace(
          /<[^>]+>/g,
          " "
        )
    );

    /*
   * CONTACT LINKS
   *
   * Use the actual extracted <a> elements instead
   * of relying on one exact HTML representation.
   */
    const links =
    extractElements(
      html,
      "a"
    );

  const contactLinks =
    links.map(
      link =>
        classifyContactLink(
          link
        )
    );

  const hasClickablePhone =
    contactLinks.some(
      link =>
        link.clickablePhone
    );

  const hasClickableEmail =
    contactLinks.some(
      link =>
        link.clickableEmail
    );

  const hasClickableWhatsApp =
    contactLinks.some(
      link =>
        link.clickableWhatsApp
    );

  /*
   * PHONE
   *
   * Text detection remains independent from
   * clickable detection.
   */
  const phonePattern =
    /(?:\+27|0)\s?\d{2}[\s-]?\d{3}[\s-]?\d{4}/i;

  const hasPhone =
    phonePattern.test(
      pageText
    ) ||
    phonePattern.test(
      html
    ) ||
    hasClickablePhone;

  /*
   * EMAIL
   *
   * Text detection remains independent from
   * clickable detection.
   */
  const emailPattern =
    /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i;

  const hasEmail =
    emailPattern.test(
      pageText
    ) ||
    emailPattern.test(
      html
    ) ||
    hasClickableEmail;

  /*
   * WHATSAPP
   *
   * A recognised WhatsApp destination is
   * definitive link evidence. Text mentioning
   * WhatsApp remains separate evidence.
   */
  const hasWhatsApp =
    contactLinks.some(
      link =>
        link.clickableWhatsApp
    ) ||
    /\bwhatsapp\b/i.test(
      pageText
    );

  /*
   * ADDRESS / LOCATION
   *
   * Stronger evidence than the old broad
   * "Pretoria means address" test.
   */

  const hasAddressElement =
    /<address\b/i.test(
      html
    );

  const hasMapLink =
    /google\.[^"' ]*maps|maps\.google|goo\.gl\/maps|googleusercontent\.com\/maps/i.test(
      html
    );

  const hasMapEmbed =
    /<iframe\b[^>]*(?:google\.com\/maps|google\.co\.[^/]+\/maps|maps\.google)/i.test(
      html
    );

  const addressPattern =
    /\b\d{1,5}\s+[A-Za-z0-9.'-]+(?:\s+[A-Za-z0-9.'-]+){0,5}\s+(?:street|road|avenue|ave|drive|close|lane|boulevard|blvd|crescent|parkway|place|way)\b/i;

  const regionalLocationPattern =
    /\b(?:Pretoria|Centurion|Johannesburg|Cape Town|Durban|Gauteng|South Africa)\b/i;

  const hasAddress =
    hasAddressElement ||
    hasMapLink ||
    hasMapEmbed ||
    addressPattern.test(
      pageText
    );

  /*
   * We only use a regional name as supporting evidence
   * when it occurs on a likely contact/location page.
   */

  const likelyLocationPage =
    /\b(?:contact|location|directions|find us|where we are)\b/i.test(
      pageText
    ) ||
    /\b(?:contact|location|directions)\b/i.test(
      getPathname(pageUrl)
    );

  const hasRegionalLocation =
    likelyLocationPage &&
    regionalLocationPattern.test(
      pageText
    );

  /*
   * FORM
   */

  const formMatches =
    html.match(
      /<form\b[^>]*>[\s\S]*?<\/form>/gi
    ) || [];

  const forms =
    formMatches.map(
      form => {
        const classifiedForm =
          classifyFormEvidence(
            form,
            "server-html"
          );

        return classifiedForm;
      }
    );

  const hasForm =
    forms.length > 0;

  const hasUsableForm =
    forms.some(
      form =>
        form.fields > 0 &&
        form.hasSubmit &&
        form.contactIntent
    );

  /*
   * CTA
   *
   * Avoid matching words buried inside scripts/styles.
   */

  const hasCTA =
    /\b(?:contact us|get in touch|request a quote|get a quote|request quote|book now|book an appointment|schedule|call us|enquire|enquiry|learn more|buy now|shop now|get started)\b/i.test(
      pageText
    );

  /*
   * Return evidence with source.
   */

  return {
    url: pageUrl,
    contacts: contactValues,

    phone: {
      found: hasPhone,
      clickable: hasClickablePhone
    },

    email: {
      found: hasEmail,
      clickable: hasClickableEmail
    },

    whatsapp: {
      found: hasWhatsApp,
      clickable: hasClickableWhatsApp
    },

    location: {
      found:
        hasAddress ||
        hasRegionalLocation,
      addressElement:
        hasAddressElement,
      mapLink:
        hasMapLink,
      mapEmbed:
        hasMapEmbed
    },

    form: {
      found: hasForm,
      usable: hasUsableForm,
      count: forms.length,
      entries: forms
    },

    cta: {
      found: hasCTA
    }
  };
}

async function testLinks(
  linkResults,
  maxLinks = MAX_LINKS_TO_TEST
) {
  const linksToTest =
    linkResults
      .filter(
        link =>
          link.status === "pending"
      )
      .slice(
        0,
        maxLinks
      );

  /*
   * Test several links at the same time.
   *
   * This keeps link coverage intact while
   * preventing 30 requests from running
   * completely sequentially.
   */
  const CONCURRENCY = 6;

  async function testSingleLink(
    link
  ) {
    try {
      /*
       * FIRST ATTEMPT
       *
       * HEAD is lightweight and avoids
       * downloading the full destination.
       */

      let linkResponse =
        await fetchWithTimeout(
          link.url,
          {
            method:
              "HEAD",
            redirect:
              "follow",
            headers: {
              "User-Agent":
                USER_AGENT
            }
          },
          8000
        );

      /*
       * Some servers reject HEAD even though
       * the actual page works.
       *
       * Retry with GET.
       */

      if (
        linkResponse.status ===
          403 ||
        linkResponse.status ===
          404 ||
        linkResponse.status ===
          405 ||
        linkResponse.status ===
          410 ||
        linkResponse.status ===
          501
      ) {
        linkResponse =
          await fetchWithTimeout(
            link.url,
            {
              method:
                "GET",
              redirect:
                "follow",
              headers: {
                "User-Agent":
                  USER_AGENT
              }
            },
            8000
          );

        link.testMethod =
          "GET";
      } else {
        link.testMethod =
          "HEAD";
      }

      link.statusCode =
        linkResponse.status;

      link.finalUrl =
        linkResponse.url ||
        link.url;

      link.redirected =
        Boolean(
          linkResponse.url &&
          linkResponse.url !==
            link.url
        );

      /*
       * Successful destination.
       */

      if (
        linkResponse.ok
      ) {
        link.status =
          "working";
      }

      /*
       * Automated verification blocked.
       *
       * This does NOT automatically mean
       * the customer's link is broken.
       */

      else if (
        linkResponse.status ===
          403 ||
        linkResponse.status ===
          405 ||
        linkResponse.status ===
          429
      ) {
        link.status =
          "blocked";

        link.note =
          "The destination did not allow automated verification. This does not necessarily mean the link is broken.";
      }

      /*
       * Only a repeated 404/410 after retrying with GET is
       * strong enough to label a destination broken. Other
       * HTTP errors can reflect authentication, bot controls,
       * server-side rules, or transient failures, so keep them
       * inconclusive instead of turning them into sales claims.
       */

      else if (
        linkResponse.status === 404 ||
        linkResponse.status === 410
      ) {
        link.status = "broken";
        link.error = `HTTP ${linkResponse.status} after GET verification`;
        link.note = "The destination returned a missing/gone status on both the initial check and GET verification. Manually verify before contacting the business.";
      } else {
        link.status = "verification_inconclusive";
        link.note = `Automated verification returned HTTP ${linkResponse.status}; this is not confirmation that the destination is broken.`;
      }

    } catch (
      error
    ) {
      if (error?.name === "AbortError") {
        link.status =
          "verification_timeout";

        link.note =
          "The scanner stopped waiting before the destination could be verified. This is not confirmation that the link is broken.";
      } else {
        link.status =
          "unreachable";

        link.error =
          error.message ||
          "Request failed.";
      }
    }
  }

  /*
   * Process links in controlled batches.
   *
   * Six requests run concurrently,
   * then the next six begin.
   *
   * This is much faster than testing every
   * link sequentially while avoiding an
   * uncontrolled burst of requests.
   */

  for (
    let i = 0;
    i < linksToTest.length;
    i += CONCURRENCY
  ) {
    const batch =
      linksToTest.slice(
        i,
        i + CONCURRENCY
      );

    await Promise.all(
      batch.map(
        testSingleLink
      )
    );
  }
}

/*
 * --------------------------------------------------------
 * PAGE ANALYSIS
 * --------------------------------------------------------
 */

async function analyzePage(
  html,
  pageUrl,
  response,
  responseTime
 ) {
  const analysisStart =
  Date.now();

console.log(
  "[V3 PROFILE] analyzePage START:",
  pageUrl
);

  const titleMatches =
    extractTextBetween(
      html,
      "title"
    );

  const title =
    titleMatches[0] || "";

  const description =
    getMetaContent(
      html,
      "description"
    );

  const viewport =
    getMetaContent(
      html,
      "viewport"
    );

  const h1s =
    extractTextBetween(
      html,
      "h1"
    );

  const h2s =
    extractTextBetween(
      html,
      "h2"
    );

  const images =
    extractTags(
      html,
      "img"
    );

  const links =
    extractElements(
      html,
      "a"
    );

  const scripts =
    extractTags(
      html,
      "script"
    );

  const stylesheets =
    (
      html.match(
        /<link\b[^>]*rel\s*=\s*["'][^"']*stylesheet[^"']*["'][^>]*>/gi
      ) || []
    );

  const canonicalMatch =
    html.match(
      /<link\b[^>]*rel\s*=\s*["']canonical["'][^>]*>/i
    );

  const canonical =
    canonicalMatch
      ? getAttribute(
          canonicalMatch[0],
          "href"
        )
      : "";

  const languageMatch =
    html.match(
      /<html\b[^>]*lang\s*=\s*["']([^"']+)["']/i
    );

  const language =
    languageMatch
      ? languageMatch[1]
      : "";

  const structuredData =
    analyzeStructuredData(
      html
    );

  const hasStructuredData =
    structuredData.present &&
    structuredData.valid;

  const hasFavicon =
    /<link\b[^>]*rel\s*=\s*["'][^"']*icon[^"']*["']/i.test(
      html
    );

  const hasOpenGraph =
    hasMeta(
      html,
      "og:title"
    ) ||
    hasMeta(
      html,
      "og:description"
    );

    console.log(
      "[V3 PROFILE] Basic extraction:",
      Date.now() - analysisStart,
      "ms"
    );

  const mixedContent =
    response.url?.startsWith("https://") &&
    (
      /<(?:script|img|iframe|embed|object|video|audio|source|track)\b[^>]*(?:src|data)\s*=\s*["']http:\/\//i.test(html) ||
      /<link\b[^>]*rel\s*=\s*["'][^"']*stylesheet[^"']*["'][^>]*href\s*=\s*["']http:\/\//i.test(html)
    );

  let imagesWithoutAlt = 0;

  for (
    const image of images
  ) {
    if (
      !getAttribute(
        image,
        "alt"
      )
    ) {
      imagesWithoutAlt++;
    }
  }

  const security =
    analyzeSecurity(
        html,
        response,
        pageUrl,
        response.url || pageUrl
    );

  console.log(
    "[V3 PROFILE] Image analysis:",
    Date.now() - analysisStart,
    "ms",
    "images:",
    images.length
  );

  let emptyLinks = 0;

for (const link of links) {
  const href =
    getAttribute(
      link,
      "href"
    ) || "";

  const accessibleName =
    getAccessibleLinkName(
      link
    );

  const trimmedHref =
    href.trim();

  const isSpecialLink =
    /^tel:|^mailto:|^javascript:/i.test(
      trimmedHref
    );

  const isPlaceholder =
    trimmedHref === "#" ||
    trimmedHref === "";

  /*
   * JavaScript controls are not traditional
   * href navigation links.
   *
   * They should not be counted as empty
   * hyperlinks simply because href is missing.
   */
  const isJavaScriptControl =
    accessibleName.isJavaScriptControl;

  /*
   * Only count genuine navigational links
   * that have a destination and no accessible
   * name.
   *
   * Do NOT count:
   * - tel:
   * - mailto:
   * - javascript:
   * - # placeholders
   * - onclick navigation controls
   */
  if (
    trimmedHref &&
    !isSpecialLink &&
    !isPlaceholder &&
    !isJavaScriptControl &&
    !accessibleName.hasAccessibleName
  ) {
    emptyLinks++;
  }

  //console.log(
  //  "LINK DEBUG:",
  //  {
  //    href: trimmedHref,
  //    ...accessibleName,
  //    html: link
  //  }
  //);
}

/* PROFILE — AFTER the entire link loop */
console.log(
  "[V3 PROFILE] Link analysis:",
  Date.now() - analysisStart,
  "ms",
  "links:",
  links.length
);

  /*
   * ------------------------------------------------------
   * SEO
   * ------------------------------------------------------
   */

  const seoChecks = [];

  seoChecks.push(
    title
      ? finding(
          "Page title",
          `Title found: "${title.slice(
            0,
            100
          )}"`,
          "pass",
          20
        )
      : finding(
          "Missing page title",
          "Add a unique and descriptive title element.",
          "fail",
          20,
          "high"
        )
  );

  seoChecks.push(
    title.length >= 30 &&
    title.length <= 65
      ? finding(
          "Title length",
          "The title length is within a useful range.",
          "pass",
          10
        )
      : finding(
          "Title length",
          `Current title length: ${title.length} characters.`,
          "warning",
          10,
          "medium"
        )
  );

  seoChecks.push(
    description
      ? finding(
          "Meta description",
          "A meta description was found.",
          "pass",
          15
        )
      : finding(
          "Missing meta description",
          "Add a useful description of the page.",
          "fail",
          15,
          "high"
        )
  );

  seoChecks.push(
    h1s.length === 1
      ? finding(
          "Single H1",
          "Exactly one H1 heading was found.",
          "pass",
          15
        )
      : h1s.length === 0
      ? finding(
          "Missing H1",
          "Add one clear primary H1 heading.",
          "fail",
          15,
          "high"
        )
      : finding(
          "Multiple H1 headings",
          `${h1s.length} H1 headings were found.`,
          "warning",
          15,
          "medium"
        )
  );

  const canonicalDomain =
    analyzeCanonicalDomain(
      pageUrl,
      canonical
    );

  seoChecks.push(
    canonical
      ? finding(
          "Canonical URL",
          canonicalDomain.mismatch
            ? `A canonical URL was found, but it points to a different hostname (${canonicalDomain.canonicalHostname}) than the public website (${canonicalDomain.publicHostname}).`
            : "A canonical URL was found on the same hostname as the public website.",
          "pass",
          10
        )
      : finding(
          "Missing canonical URL",
          "Consider adding a canonical URL.",
          "warning",
          10,
          "low"
        )
  );

  if (canonicalDomain.mismatch) {
    seoChecks.push(
      finding(
        "Canonical domain mismatch",
        `The public website hostname is ${canonicalDomain.publicHostname}, but the canonical URL points to ${canonicalDomain.canonicalHostname}. This may be intentional, but the domain and hosting configuration should be reviewed.`,
        "warning",
        0,
        "low"
      )
    );
  }

  seoChecks.push(
    hasOpenGraph
      ? finding(
          "Social sharing metadata",
          "Open Graph metadata was found.",
          "pass",
          5
        )
      : finding(
          "Missing Open Graph metadata",
          "Add Open Graph metadata for social sharing.",
          "warning",
          5,
          "low"
        )
  );

  seoChecks.push(
    hasStructuredData
      ? finding(
          "Structured data",
          `JSON-LD structured data was found${
            structuredData.detectedTypes.length
              ? `: ${structuredData.detectedTypes.join(
                  ", "
                )}`
              : "."
          }`,
          "pass",
          15
        )
      : finding(
          "Structured data",
          structuredData.present
            ? "JSON-LD was detected, but no valid structured data could be confirmed."
            : "No JSON-LD structured data was detected.",
          "warning",
          15,
          "medium"
        )
  );

  seoChecks.push(
    h2s.length > 0
      ? finding(
          "Heading structure",
          `${h2s.length} H2 heading(s) detected.`,
          "pass",
          10
        )
      : finding(
          "Heading structure",
          "No H2 headings were detected.",
          "warning",
          10,
          "low"
        )
  );

  console.log(
    "[V3 PROFILE] SEO checks:",
    Date.now() - analysisStart,
    "ms"
  );

  /*
   * ------------------------------------------------------
   * ACCESSIBILITY
   * ------------------------------------------------------
   */

  const accessibilityChecks = [];

  accessibilityChecks.push(
    language
      ? finding(
          "Document language",
          `HTML language is set to "${language}".`,
          "pass",
          20
        )
      : finding(
          "Missing document language",
          "Add a lang attribute to the HTML element.",
          "warning",
          20,
          "medium"
        )
  );

  accessibilityChecks.push(
    imagesWithoutAlt === 0
      ? finding(
          "Image alternative text",
          "All detected images have alt attributes.",
          "pass",
          35
        )
      : finding(
          "Images missing alt text",
          `${imagesWithoutAlt} image(s) do not have alt text.`,
          "fail",
          35,
          "high"
        )
  );

  accessibilityChecks.push(
    emptyLinks === 0
      ? finding(
          "Link accessibility",
          "No obvious empty links were detected.",
          "pass",
          25
        )
      : finding(
          "Empty links",
          `${emptyLinks} link(s) appear to have no accessible text.`,
          "warning",
          25,
          "medium"
        )
  );

  accessibilityChecks.push(
    viewport
      ? finding(
          "Responsive viewport",
          "A responsive viewport was detected.",
          "pass",
          20
        )
      : finding(
          "Missing viewport",
          "Add a responsive viewport meta tag.",
          "fail",
          20,
          "high"
        )
  );

  /*
   * ------------------------------------------------------
   * TECHNICAL
   * ------------------------------------------------------
   */

  const technicalChecks = [];

  let pageProtocol = "https:";

  try {
    pageProtocol =
      new URL(pageUrl).protocol;
  } catch {}

  technicalChecks.push(
    pageProtocol === "https:"
      ? finding(
          "HTTPS",
          "The page uses HTTPS.",
          "pass",
          25
        )
      : finding(
          "HTTPS",
          "The page is not using HTTPS.",
          "fail",
          25,
          "high"
        )
  );

  technicalChecks.push(
    response.ok
      ? finding(
          "HTTP response",
          `The page returned HTTP ${response.status}.`,
          "pass",
          20
        )
      : finding(
          "HTTP response",
          `The page returned HTTP ${response.status}.`,
          "fail",
          20,
          "high"
        )
  );

  technicalChecks.push(
    responseTime < 1000
      ? finding(
          "Server response time",
          `Initial response took ${responseTime}ms.`,
          "pass",
          25
        )
      : responseTime < 2000
      ? finding(
          "Server response time",
          `Initial response took ${responseTime}ms.`,
          "warning",
          25,
          "medium"
        )
      : finding(
          "Server response time",
          `Initial response took ${responseTime}ms.`,
          "fail",
          25,
          "high"
        )
  );

  technicalChecks.push(
    !mixedContent
      ? finding(
          "Mixed content",
          "No obvious HTTP resources were detected.",
          "pass",
          15
        )
      : finding(
          "Mixed content",
          "HTTP resources were detected on an HTTPS page.",
          "fail",
          15,
          "high"
        )
  );

  technicalChecks.push(
    hasFavicon
      ? finding(
          "Favicon",
          "A favicon was detected.",
          "pass",
          5
        )
      : finding(
          "Favicon",
          "No favicon was detected.",
          "warning",
          5,
          "low"
        )
  );

  /*
   * ------------------------------------------------------
   * MOBILE
   * ------------------------------------------------------
   */

  const mobileChecks = [];

  const hasResponsiveViewport =
    /<meta\b[^>]*name\s*=\s*["']viewport["'][^>]*content\s*=\s*["'][^"']*width\s*=\s*device-width/i.test(
      html
    );

  mobileChecks.push({
    title:
      "Responsive viewport",
    passed:
      hasResponsiveViewport,
    status:
      hasResponsiveViewport
        ? "pass"
        : "fail",
    weight: 20,
    severity:
      hasResponsiveViewport
        ? "info"
        : "high",
    description:
      hasResponsiveViewport
        ? "A responsive viewport was detected."
        : "No responsive viewport was detected."
  });

  const fixedWidthRisk =
    /\b(?:width|min-width)\s*:\s*(?:[4-9]\d{2}|\d{4,})px\b/gi.test(
      html
    );

  mobileChecks.push({
    title:
      "Fixed-width layout risk",
    passed:
      !fixedWidthRisk,
    status:
      fixedWidthRisk
        ? "warning"
        : "pass",
    weight: 15,
    severity:
      fixedWidthRisk
        ? "medium"
        : "info",
    description:
      fixedWidthRisk
        ? "Large fixed-width CSS values may cause horizontal scrolling."
        : "No obvious large fixed-width layout values were detected."
  });

  const hasResponsiveCss =
    /@media\s*(?:screen\s*)?\(/i.test(
      html
    ) ||
    /@container\s*[^{]*\{/i.test(
      html
    );

  mobileChecks.push({
    title:
      "Responsive CSS",
    passed:
      hasResponsiveCss,
    status:
      hasResponsiveCss
        ? "pass"
        : "warning",
    weight: 10,
    severity:
      hasResponsiveCss
        ? "info"
        : "low",
    description:
      hasResponsiveCss
        ? "Responsive CSS rules were detected."
        : "No media queries or container queries were detected."
  });

  const hasFlexibleLayout =
    /\bdisplay\s*:\s*(?:flex|grid)\b/i.test(
      html
    );

  mobileChecks.push({
    title:
      "Flexible layout",
    passed:
      true,
    status:
      "pass",
    weight: 10,
    severity:
      "info",
    description:
      hasFlexibleLayout
        ? "Flexbox or CSS Grid layout was detected."
        : "No obvious Flexbox or Grid layout was detected; this heuristic does not by itself establish a mobile layout problem."
  });

  const hasResponsiveUnits =
    /\b(?:width|max-width|min-width|padding|margin)\s*:\s*[^;]*(?:%|vw|vh|vmin|vmax|rem|em)\b/i.test(
      html
    );

  mobileChecks.push({
    title:
      "Responsive sizing",
    passed:
      true,
    status:
      "pass",
    weight: 10,
    severity:
      "info",
    description:
      hasResponsiveUnits
        ? "Responsive or scalable CSS units were detected."
        : "No obvious responsive CSS units were detected; this heuristic does not by itself establish a mobile layout problem."
  });

  const hasTinyTextRisk =
    /font-size\s*:\s*(?:[0-9]|1[0-1])px\b/i.test(
      html
    );

  mobileChecks.push({
    title:
      "Text size",
    passed:
      !hasTinyTextRisk,
    status:
      hasTinyTextRisk
        ? "warning"
        : "pass",
    weight: 10,
    severity:
      hasTinyTextRisk
        ? "medium"
        : "info",
    description:
      hasTinyTextRisk
        ? "Very small font-size values may reduce mobile readability."
        : "No obviously tiny font-size values were detected."
  });

  const smallTouchTargetRisk =
    /(?:button|\.btn|\.button)[^{]*\{[^}]*?(?:width|height)\s*:\s*(?:[0-2]?\d)px/i.test(
      html
    );

  mobileChecks.push({
    title:
      "Touch target sizing",
    passed:
      !smallTouchTargetRisk,
    status:
      smallTouchTargetRisk
        ? "warning"
        : "pass",
    weight: 10,
    severity:
      smallTouchTargetRisk
        ? "medium"
        : "info",
    description:
      smallTouchTargetRisk
        ? "Some buttons may be too small for comfortable touch interaction."
        : "No obviously undersized button dimensions were detected."
  });

  const imagesAreResponsive =
    !/<img\b[^>]*style\s*=\s*["'][^"']*\bwidth\s*:\s*(?:[4-9]\d{2}|\d{4,})px/i.test(
      html
    );

  mobileChecks.push({
    title:
      "Responsive images",
    passed:
      imagesAreResponsive,
    status:
      imagesAreResponsive
        ? "pass"
        : "warning",
    weight: 5,
    severity:
      imagesAreResponsive
        ? "info"
        : "medium",
    description:
      imagesAreResponsive
        ? "No obvious large fixed-width image styles were detected."
        : "One or more images may use large fixed widths."
  });

  const imagesHaveDimensions =
    images.length === 0 ||
    images.every(
      image =>
        /(?:width|height)\s*=\s*["']\d+["']/i.test(
          image
        )
    );

  mobileChecks.push({
    title:
      "Image layout stability",
    passed:
      imagesHaveDimensions,
    status:
      imagesHaveDimensions
        ? "pass"
        : "warning",
    weight: 5,
    severity:
      imagesHaveDimensions
        ? "info"
        : "low",
    description:
      imagesHaveDimensions
        ? "Detected images include dimensions that can help reduce layout shifts."
        : "Some images may lack explicit dimensions."
  });

  const formControlsAreResponsive =
    !/<(?:input|select|textarea|button)\b[^>]*style\s*=\s*["'][^"']*(?:width\s*:\s*)(?:[4-9]\d{2}|\d{4,})px/i.test(
      html
    );

  mobileChecks.push({
    title:
      "Form control sizing",
    passed:
      formControlsAreResponsive,
    status:
      formControlsAreResponsive
        ? "pass"
        : "warning",
    weight: 5,
    severity:
      formControlsAreResponsive
        ? "info"
        : "medium",
    description:
      formControlsAreResponsive
        ? "No obvious oversized fixed-width form controls were detected."
        : "Some form controls may use large fixed widths."
  });

  const hasTables =
    /<table\b/i.test(
      html
    );

  const tablesHaveResponsiveWrapper =
    !hasTables ||
    /(?:overflow-x\s*:\s*auto|overflow-x\s*:\s*scroll|table-responsive)/i.test(
      html
    );

  mobileChecks.push({
    title:
      "Responsive tables",
    passed:
      tablesHaveResponsiveWrapper,
    status:
      tablesHaveResponsiveWrapper
        ? "pass"
        : "warning",
    weight: 5,
    severity:
      tablesHaveResponsiveWrapper
        ? "info"
        : "medium",
    description:
      !hasTables
        ? "No tables were detected."
        : tablesHaveResponsiveWrapper
        ? "Tables appear to have a responsive overflow strategy."
        : "A table was detected without an obvious responsive overflow strategy."
  });

  const hasEmbeds =
    /<(?:iframe|embed|object)\b/i.test(
      html
    );

  const embedsAreResponsive =
    !hasEmbeds ||
    /(?:width\s*=\s*["']100%["']|width\s*:\s*100%|max-width\s*:\s*100%)/i.test(
      html
    );

  mobileChecks.push({
    title:
      "Responsive embedded content",
    passed:
      embedsAreResponsive,
    status:
      embedsAreResponsive
        ? "pass"
        : "warning",
    weight: 5,
    severity:
      embedsAreResponsive
        ? "info"
        : "medium",
    description:
      !hasEmbeds
        ? "No embedded iframe or external object content was detected."
        : embedsAreResponsive
        ? "Embedded content appears to use responsive sizing."
        : "Embedded content may use fixed dimensions."
  });

  const hasNavigation =
    /<nav\b/i.test(
      html
    );

  const hasResponsiveNavigation =
    !hasNavigation ||
    /(?:@media|mobile|hamburger|menu-toggle|nav-toggle|menu-btn|mobile-menu)/i.test(
      html
    );

  mobileChecks.push({
    title:
      "Mobile navigation",
    passed:
      hasResponsiveNavigation,
    status:
      hasResponsiveNavigation
        ? "pass"
        : "warning",
    weight: 5,
    severity:
      hasResponsiveNavigation
        ? "info"
        : "medium",
    description:
      !hasNavigation
        ? "No navigation element was detected."
        : hasResponsiveNavigation
        ? "Navigation appears to include responsive behavior."
        : "Navigation was detected without obvious mobile-specific behavior."
  });

  const hasForms =
    /<form\b/i.test(
      html
    );

  const hasUsefulInputTypes =
    !hasForms ||
    /<input\b[^>]*type\s*=\s*["'](?:email|tel|number|url|search)["']/i.test(
      html
    );

  mobileChecks.push({
    title:
      "Mobile-friendly input types",
    passed:
      hasUsefulInputTypes,
    status:
      hasUsefulInputTypes
        ? "pass"
        : "warning",
    weight: 5,
    severity:
      hasUsefulInputTypes
        ? "info"
        : "low",
    description:
      !hasForms
        ? "No forms were detected."
        : hasUsefulInputTypes
        ? "Mobile-friendly input types were detected."
        : "Form inputs may not be optimized for mobile keyboards."
  });

  const restrictsZoom =
    /<meta\b[^>]*name\s*=\s*["']viewport["'][^>]*content\s*=\s*["'][^"']*(?:user-scalable\s*=\s*no|max(?:imum)?-scale\s*=\s*1(?:\.0)?)[^"']*/i.test(
      html
    );

  mobileChecks.push({
    title:
      "Viewport zoom accessibility",
    passed:
      !restrictsZoom,
    status:
      restrictsZoom
        ? "warning"
        : "pass",
    weight: 5,
    severity:
      restrictsZoom
        ? "medium"
        : "info",
    description:
      restrictsZoom
        ? "The viewport appears to restrict user zooming."
        : "No obvious restriction on user zooming was detected."
  });

  const hasResponsiveFontSizing =
    /font-size\s*:\s*[^;]*(?:rem|em|vw|clamp\s*\()/i.test(
      html
    );

  mobileChecks.push({
    title:
      "Responsive typography",
    passed:
      true,
    status:
      "pass",
    weight: 5,
    severity:
      "info",
    description:
      hasResponsiveFontSizing
        ? "Responsive font sizing was detected."
        : "No obvious responsive font sizing was detected; this heuristic does not by itself establish a typography problem."
  });

  const mobileHtmlScore =
    calculateWeightedScore(
      mobileChecks
    );

  /*
   * ------------------------------------------------------
   * LINK HEALTH
   * ------------------------------------------------------
   */

  const linkResults = [];

  for (const link of links) {
    const href =
      getAttribute(
        link,
        "href"
      );

    if (!href) {
      continue;
    }

    const trimmedHref =
      href.trim();

    if (
      trimmedHref.startsWith("#") ||
      trimmedHref.startsWith("mailto:") ||
      trimmedHref.startsWith("tel:") ||
      trimmedHref.startsWith("javascript:")
    ) {
      linkResults.push({
        href:
          trimmedHref,
        type:
          trimmedHref.startsWith("#")
            ? "anchor"
            : trimmedHref.startsWith(
                "mailto:"
              )
            ? "email"
            : trimmedHref.startsWith(
                "tel:"
              )
            ? "phone"
            : "javascript",
        status:
          trimmedHref === "#"
            ? "placeholder"
            : "not_tested"
      });

      continue;
    }

    const absoluteUrl =
      normalizeUrl(
        trimmedHref,
        pageUrl
      );

    if (!absoluteUrl) {
      linkResults.push({
        href:
          trimmedHref,
        type:
          "invalid",
        status:
          "invalid"
      });

      continue;
    }

    const sourceUrl =
      new URL(
        pageUrl
      );

    const destinationUrl =
      new URL(
        absoluteUrl
      );

    const type =
      sourceUrl.origin ===
      destinationUrl.origin
        ? "internal"
        : "external";

    linkResults.push({
      href:
        trimmedHref,
      url:
        absoluteUrl,
      type,
      status:
        "pending"
    });
  }

  /*
   * Anchor validation.
   */

  const pageIds =
    new Set();

  const idMatches =
    html.match(
      /\bid\s*=\s*["']([^"']+)["']/gi
    ) || [];

  for (
    const match of idMatches
  ) {
    const idMatch =
      match.match(
        /\bid\s*=\s*["']([^"']+)["']/i
      );

    if (idMatch) {
      pageIds.add(
        idMatch[1]
      );
    }
  }

  for (
    const link of linkResults
  ) {
    if (
      link.type !==
      "anchor"
    ) {
      continue;
    }

    const href =
      link.href || "";

    if (
      href === "#" ||
      href.trim() === ""
    ) {
      link.status =
        "placeholder";

      link.reason =
        "This link has no destination URL and may be used for a UI control or JavaScript action.";

      continue;
    }

    const targetId =
      href.startsWith("#")
        ? href.slice(1)
        : "";

    if (
      pageIds.has(
        targetId
      )
    ) {
      link.status =
        "working";

      link.reason =
        "Internal anchor target exists.";
    } else {
      link.status =
        "broken";

      link.reason =
        `No element with id="${targetId}" was found.`;
    }
  }

  return {
    url:
      pageUrl,

    title,

    description,

    viewport,

    canonical,

    language,

    h1s,

    h2s,

    structuredData,

    images:
      images.length,

    imagesWithoutAlt,

    links:
      links.length,

    scripts:
      scripts.length,

    stylesheets:
      stylesheets.length,

    seoChecks,

    accessibilityChecks,

    technicalChecks,

    security: security,

    mobileChecks,

    mobileHtmlScore,

    linkResults,

    business:
      analyzeBusinessSignals(
        html,
        pageUrl
      ),

    pageSize:
      Buffer.byteLength(
        html,
        "utf8"
      )
  };
}

/*
 * --------------------------------------------------------
 * CRAWLABILITY / DISCOVERY
 * --------------------------------------------------------
 */
async function fetchDiscoveryResource(finalUrl, pathname) {
  try {
    const resource = new URL(pathname, finalUrl);
    const base = new URL(finalUrl);
    if (resource.origin !== base.origin) return { available:false,status:null,text:"",url:resource.href,reason:"cross-origin-resource" };
    const response = await fetchPublicUrl(resource.href,{headers:{"User-Agent":USER_AGENT,"Accept":"text/plain,application/xml,text/xml,*/*;q=0.8"}},DISCOVERY_FETCH_TIMEOUT,3);
    return { available:response.ok,status:response.status,text:await response.text(),url:response.url||resource.href,reason:response.ok?"":"HTTP "+response.status };
  } catch(error) {
    return { available:false,status:null,text:"",url:new URL(pathname,finalUrl).href,reason:error?.message||"Resource could not be reached." };
  }
}
function analyzeRobotsText(text,targetUrl) {
  const lines=String(text||"").split(/\r?\n/).map(line=>line.replace(/#.*$/,"").trim()).filter(Boolean);
  let active=false; const disallow=[]; const allow=[]; const sitemaps=[];
  for(const line of lines){
    const colon=line.indexOf(":"); if(colon<0) continue;
    const key=line.slice(0,colon).trim().toLowerCase(), value=line.slice(colon+1).trim();
    if(key==="user-agent"){active=value==="*";continue;}
    if(key==="sitemap"){sitemaps.push(value);continue;}
    if(!active) continue;
    if(key==="disallow"&&value) disallow.push(value);
    if(key==="allow"&&value) allow.push(value);
  }
  const path=new URL(targetUrl).pathname||"/";
  const matches=rule=>{const clean=String(rule||"").trim();if(!clean)return false;if(clean==="/")return true;if(clean.endsWith("*"))return path.startsWith(clean.slice(0,-1));return path.startsWith(clean);};
  const blocked=disallow.filter(matches).sort((a,b)=>b.length-a.length)[0]||"";
  const allowed=allow.filter(matches).sort((a,b)=>b.length-a.length)[0]||"";
  return {allowsTarget:!blocked||allowed.length>blocked.length,sitemapReferences:Array.from(new Set(sitemaps)).slice(0,10)};
}
function extractSitemapLocs(xml, baseUrl) {
  const urls = [];
  const regex = /<loc[^>]*>\s*([\s\S]*?)\s*<\/loc>/gi;
  let match;
  while ((match = regex.exec(String(xml || "")))) {
    const value = cleanText(match[1])
      .replace(/&amp;/gi, "&")
      .replace(/&#x2F;/gi, "/");
    try {
      const parsed = new URL(value, baseUrl);
      if (["http:", "https:"].includes(parsed.protocol)) {
        parsed.hash = "";
        urls.push(parsed.toString());
      }
    } catch {}
  }
  return [...new Set(urls)];
}

function scoreEvidenceRoute(url, anchorText = "") {
  const value = String(url || "") + " " + String(anchorText || "");
  const scores = [
    [/contact|contact-us|contactus/i, 100],
    [/enquir|inquir|quote|quotation/i, 95],
    [/book|booking|appointment|schedule/i, 90],
    [/get-in-touch|reach-us|find-us|location|directions/i, 85],
    [/service|support|about|team/i, 50]
  ];
  return scores.reduce((score, [pattern, weight]) => pattern.test(value) ? Math.max(score, weight) : score, 0);
}

async function discoverEvidenceRoutes({
  homepageHtml,
  finalUrl,
  crawlability,
  renderedRoutes = []
} = {}) {
  const routes = new Map();

  const add = (url, anchorText = "", source = "html") => {
    try {
      const parsed = new URL(url, finalUrl);
      if (parsed.origin !== new URL(finalUrl).origin) return;
      parsed.hash = "";
      const normalized = parsed.toString();
      if (normalized === finalUrl) return;
      const score = scoreEvidenceRoute(normalized, anchorText);
      const existing = routes.get(normalized);
      if (!existing || score > existing.score) {
        routes.set(normalized, { url: normalized, anchorText, source, score });
      }
    } catch {}
  };

  for (const candidate of discoverInternalPages(homepageHtml, finalUrl)) {
    if (scoreEvidenceRoute(candidate.url, candidate.anchorText) > 0) {
      add(candidate.url, candidate.anchorText, "homepage-link");
    }
  }

  for (const route of renderedRoutes || []) {
    if (route?.url) add(route.url, route.text || route.anchorText || "", "browser-rendered");
  }

  const sitemapUrl = crawlability?.sitemap?.url;
  if (sitemapUrl) {
    try {
      const response = await fetchPublicUrl(
        sitemapUrl,
        { headers: { "User-Agent": USER_AGENT, Accept: "application/xml,text/xml,text/plain,*/*;q=0.8" } },
        DISCOVERY_FETCH_TIMEOUT,
        2
      );
      if (response.ok) {
        const xml = await response.text();
        for (const url of extractSitemapLocs(xml, sitemapUrl)) {
          if (scoreEvidenceRoute(url) > 0) add(url, "", "sitemap");
        }
      }
    } catch {}
  }

  return [...routes.values()]
    .sort((a, b) => b.score - a.score)
    .slice(0, MAX_EVIDENCE_ROUTES);
}

async function analyzeCrawlability(finalUrl) {
  const robots=await fetchDiscoveryResource(finalUrl,"/robots.txt");
  const analysis=robots.available?analyzeRobotsText(robots.text,finalUrl):null;
  const candidates=[...(analysis?.sitemapReferences||[]),new URL("/sitemap.xml",finalUrl).href];
  let sitemap={found:false,url:null,status:null,reason:"No XML sitemap could be confirmed."};
  for(const candidate of Array.from(new Set(candidates)).slice(0,MAX_SITEMAP_CANDIDATES)){
    try{
      const parsed=new URL(candidate,finalUrl); if(parsed.origin!==new URL(finalUrl).origin) continue;
      const response=await fetchPublicUrl(parsed.href,{headers:{"User-Agent":USER_AGENT,"Accept":"application/xml,text/xml,text/plain,*/*;q=0.8"}},DISCOVERY_FETCH_TIMEOUT,3);
      const text=await response.text();
      if(response.ok&&/<sitemapindex\b|<urlset\b/i.test(text)){sitemap={found:true,url:response.url||parsed.href,status:response.status,reason:""};break;}
      if(sitemap.status===null){sitemap.status=response.status;sitemap.reason=response.ok?"A sitemap resource was reached, but XML sitemap content was not confirmed.":"HTTP "+response.status;}
    }catch(error){if(sitemap.status===null)sitemap.reason=error?.message||"Sitemap could not be reached.";}
  }
  return {robots:{found:robots.available,url:robots.url,status:robots.status,allowsTarget:analysis?.allowsTarget??null,sitemapReferences:analysis?.sitemapReferences||[],reason:robots.available?"":robots.reason},sitemap};
}
function detectTechnologies(html,response) {
  const source=String(html||""), lower=source.toLowerCase(), results=[];
  const add=(name,evidence)=>{if(!results.some(item=>item.name===name))results.push({name,evidence});};
  const server=response?.headers?.get("server")||"", poweredBy=response?.headers?.get("x-powered-by")||"";
  if(/wp-content|wp-includes|wordpress/i.test(source))add("WordPress","WordPress asset or markup signature detected.");
  if(/elementor/i.test(lower))add("Elementor","Elementor asset or markup signature detected.");
  if(/shopify/i.test(lower))add("Shopify","Shopify asset or markup signature detected.");
  if(/wixstatic|_wix_browser_sess/i.test(lower))add("Wix","Wix asset or runtime signature detected.");
  if(/squarespace/i.test(lower))add("Squarespace","Squarespace asset or markup signature detected.");
  if(/webflow/i.test(lower))add("Webflow","Webflow asset or markup signature detected.");
  if(/drupalsettings|sites\/default\/files/i.test(lower))add("Drupal","Drupal asset or runtime signature detected.");
  if(/joomla/i.test(lower))add("Joomla","Joomla asset or markup signature detected.");
  if(/__next_data__|next\/static/i.test(lower))add("Next.js","Next.js runtime signature detected.");
  if(/_nuxt\/|__nuxt__/i.test(lower))add("Nuxt","Nuxt runtime signature detected.");
  if(server)add("Server","Response header Server: "+server);
  if(poweredBy)add("X-Powered-By","Response header X-Powered-By: "+poweredBy);
  return results;
}
function buildPerformanceDiagnostics(pageSpeed) {
  if(!pageSpeed?.success)return [];
  const vitals=pageSpeed.vitals||{}, numeric=value=>{const match=String(value||"").match(/[0-9]+(?:\.[0-9]+)?/);return match?Number(match[0]):null;};
  const diagnostics=[], lcp=numeric(vitals.lcp), fcp=numeric(vitals.fcp), cls=numeric(vitals.cls), tbt=numeric(vitals.tbt);
  if(lcp!==null)diagnostics.push({metric:"LCP",status:lcp<=2.5?"good":lcp<=4?"warning":"poor",message:lcp>4?"Largest Contentful Paint is above 4 seconds.":lcp>2.5?"Largest Contentful Paint is above the commonly used 2.5-second target.":"Largest Contentful Paint is within the commonly used target range."});
  if(fcp!==null)diagnostics.push({metric:"FCP",status:fcp<=1.8?"good":fcp<=3?"warning":"poor",message:fcp>3?"First Contentful Paint is above 3 seconds.":fcp>1.8?"First Contentful Paint is above the commonly used 1.8-second target.":"First Contentful Paint is within the commonly used target range."});
  if(cls!==null)diagnostics.push({metric:"CLS",status:cls<=0.1?"good":cls<=0.25?"warning":"poor",message:cls>0.25?"Cumulative Layout Shift is high.":cls>0.1?"Cumulative Layout Shift is above the commonly used 0.1 target.":"Cumulative Layout Shift is within the commonly used target range."});
  if(tbt!==null)diagnostics.push({metric:"TBT",status:tbt<=200?"good":tbt<=600?"warning":"poor",message:tbt>600?"Total Blocking Time is high.":tbt>200?"Total Blocking Time is elevated.":"Total Blocking Time is within the commonly used target range."});
  return diagnostics;
}
/*
 * --------------------------------------------------------
 * PAGESPEED
 * --------------------------------------------------------
 */

function isOptionalPageSpeedTimeout(error) {
  return error?.name === "AbortError" || error?.code === "SCAN_DEADLINE_EXCEEDED";
}

async function runPageSpeed(url) {
  const endpoint =
    "https://www.googleapis.com/pagespeedonline/v5/runPagespeed";

  const params =
    new URLSearchParams();

  params.set(
    "url",
    url
  );

  params.set(
    "strategy",
    "mobile"
  );

  if (
    process.env.PAGESPEED_API_KEY
  ) {
    params.set(
      "key",
      process.env.PAGESPEED_API_KEY
    );
  }

  params.append(
    "category",
    "performance"
  );

  params.append(
    "category",
    "accessibility"
  );

  params.append(
    "category",
    "best-practices"
  );

  params.append(
    "category",
    "seo"
  );

  try {
    const response =
      await fetchWithTimeout(
        `${endpoint}?${params.toString()}`,
        {
          headers: {
            "User-Agent":
              USER_AGENT,
            "Accept":
              "application/json"
          }
        },
        30000
      );

    const responseText =
      await response.text();

    if (!response.ok) {
      let googleMessage =
        "";

      try {
        const errorData =
          JSON.parse(
            responseText
          );

        googleMessage =
          errorData.error?.message ||
          "";
      } catch {}

      return {
        success:
          false,

        error:
          googleMessage
            ? `PageSpeed returned HTTP ${response.status}: ${googleMessage}`
            : `PageSpeed returned HTTP ${response.status}.`
      };
    }

    let data;

    try {
      data =
        JSON.parse(
          responseText
        );
    } catch {
      return {
        success:
          false,

        error:
          "PageSpeed returned an invalid response."
      };
    }

    const lighthouse =
      data.lighthouseResult;

    if (!lighthouse) {
      return {
        success:
          false,

        error:
          "PageSpeed returned no Lighthouse results."
      };
    }

    const categories =
      lighthouse.categories ||
      {};

    const audits =
      lighthouse.audits ||
      {};

    const performance =
      categories.performance?.score;

    const accessibility =
      categories.accessibility?.score;

    const bestPractices =
      categories[
        "best-practices"
      ]?.score;

    const seo =
      categories.seo?.score;

    if (
      typeof performance !==
      "number"
    ) {
      return {
        success:
          false,

        error:
          "PageSpeed returned no performance score."
      };
    }

    const mobileAudits = {
      viewport:
        audits[
          "viewport"
        ] || null,

      fontSizes:
        audits[
          "font-size"
        ] || null,

      tapTargets:
        audits[
          "tap-targets"
        ] || null,

      contentWidth:
        audits[
          "content-width"
        ] || null,

      overflow:
        audits[
          "viewport"
        ] || null,

      responsiveImages:
        audits[
          "uses-responsive-images"
        ] || null,

      imageAspectRatio:
        audits[
          "image-size-responsive"
        ] || null
    };

    return {
      success:
        true,

      scores: {
        performance:
          Math.round(
            performance * 100
          ),

        accessibility:
          typeof accessibility ===
          "number"
            ? Math.round(
                accessibility * 100
              )
            : null,

        bestPractices:
          typeof bestPractices ===
          "number"
            ? Math.round(
                bestPractices * 100
              )
            : null,

        seo:
          typeof seo ===
          "number"
            ? Math.round(
                seo * 100
              )
            : null
      },

      vitals: {
        lcp:
          audits[
            "largest-contentful-paint"
          ]?.displayValue ||
          "Not available",

        cls:
          audits[
            "cumulative-layout-shift"
          ]?.displayValue ||
          "Not available",

        inp:
          audits[
            "interaction-to-next-paint"
          ]?.displayValue ||
          audits[
            "experimental-interaction-to-next-paint"
          ]?.displayValue ||
          "Not available",

        fcp:
          audits[
            "first-contentful-paint"
          ]?.displayValue ||
          "Not available",

        tbt:
          audits[
            "total-blocking-time"
          ]?.displayValue ||
          "Not available"
      },

      mobileAudits
    };
  } catch (error) {
    const optionalTimeout = isOptionalPageSpeedTimeout(error);
    const message = error?.code === "SCAN_DEADLINE_EXCEEDED"
      ? "PageSpeed skipped because the scan hard deadline was reached."
      : error?.name === "AbortError"
        ? "PageSpeed request timed out."
        : `PageSpeed could not be reached: ${error?.message || "Unknown error"}`;

    // PageSpeed is an optional external audit. A timeout or exhausted
    // scan budget means this metric is unavailable, not a target-site
    // defect. Keep expected deadline exhaustion out of the red error log.
    if (optionalTimeout) {
      console.warn("PageSpeed unavailable for this scan:", message);
    } else {
      console.error("PageSpeed error:", message);
    }

    return {
      success: false,
      error: message
    };
  }
}

/*
 * --------------------------------------------------------
 * BUSINESS WEBSITE AGGREGATION
 * --------------------------------------------------------
 */

function aggregateBusinessEvidence(
  analyzedPages
 ) {
  const evidence = {
    companyName: null,
    contactName: null,
    emailValues: [],
    phoneValues: [],
    phone: [],
    email: [],
    whatsapp: [],
    form: [],
    location: [],
    cta: []
  };

  for (
    const page of analyzedPages
  ) {
    const contacts = page.business.contacts || {};
    if (!evidence.companyName && contacts.companyName) evidence.companyName = cleanBusinessName(contacts.companyName);
    if (!evidence.contactName && contacts.contactName) evidence.contactName = contacts.contactName;
    for (const item of contacts.emails || []) {
      if (!evidence.emailValues.some(existing => existing.normalized === item.normalized)) evidence.emailValues.push(item);
    }
    for (const item of contacts.phones || []) {
      if (!evidence.phoneValues.some(existing => existing.normalized === item.normalized)) evidence.phoneValues.push(item);
    }
    if (
      page.business.phone.found
    ) {
      evidence.phone.push({
        url:
          page.url,
        clickable:
          page.business.phone.clickable
      });
    }

    if (
      page.business.email.found
    ) {
      evidence.email.push({
        url:
          page.url,
        clickable:
          page.business.email.clickable
      });
    }

    if (
      page.business.whatsapp.found
    ) {
      evidence.whatsapp.push({
        url:
          page.url,
        clickable:
          page.business.whatsapp.clickable
      });
    }

    if (
      page.business.form.found
    ) {
      page.business.form.entries.forEach(form => {
        evidence.form.push({
          url: page.url,
          ...form,
          usable: Boolean(form.contactIntent && form.hasSubmit)
        });
      });
    }

    if (
      page.business.location.found
    ) {
      evidence.location.push({
        url:
          page.url,
        addressElement:
          page.business.location.addressElement,
        mapLink:
          page.business.location.mapLink,
        mapEmbed:
          page.business.location.mapEmbed
      });
    }

    if (
      page.business.cta.found
    ) {
      evidence.cta.push({
        url:
          page.url
      });
    }
  }

  const primaryEmail = selectPrimaryEmail(evidence.emailValues, analyzedPages[0]?.url);
  if (primaryEmail) {
    evidence.emailValues = [primaryEmail, ...evidence.emailValues.filter(item => item.normalized !== primaryEmail.normalized)];
  }
  return evidence;
}

/*
 * --------------------------------------------------------
 * BUSINESS CHECKS
 * --------------------------------------------------------
 */

function buildBusinessChecks(
  evidence,
  routeHealthSummary = null
) {
  const businessChecks = [];

  /*
   * CONTACT FORM
   *
   * Keep the three meaningful states separate:
   * 1. No form was found on accessible pages.
   * 2. A contact/conversion route is broken, so its form
   *    cannot be verified.
   * 3. A form exists, but a working submit mechanism could
   *    not be confirmed.
   *
   * This prevents a broken /contact or /book route from
   * being reported as if the scanner had inspected a healthy
   * contact page and simply found no form.
   */

  const failedConversionRoute =
    routeHealthSummary &&
    Array.isArray(routeHealthSummary.routes)
      ? routeHealthSummary.routes.find(
          route =>
            (route?.status === "broken" ||
              route?.status === "unreachable" ||
              route?.status === "blocked") &&
            /\/(?:contact|quote|booking|book|appointment)(?:\/|$)/i.test(
              route.path || ""
            )
        )
      : null;

  if (
    evidence.form.length === 0 &&
    failedConversionRoute
  ) {
    const routeResponse =
      failedConversionRoute.statusCode
        ? "HTTP " +
          failedConversionRoute.statusCode
        : "an unreachable or blocked response";

    businessChecks.push(
      finding(
        "Contact form",
        "No confirmed contact/enquiry form was detected on the pages that could be scanned. The discovered contact/conversion route " +
          failedConversionRoute.path +
          " could not be verified because it returned " +
          routeResponse +
          " when tested directly.",
        "warning",
        20,
        "medium"
      )
    );
  } else if (
    evidence.form.length === 0
  ) {
    businessChecks.push(
      finding(
        "Contact form",
        "No contact/enquiry form was detected in the HTML of the accessible pages inspected. Dynamically rendered or embedded forms may not be visible to this check. Form submission was not tested.",
        "warning",
        20,
        "medium"
      )
    );
  } else if (
    evidence.form.some(
      item =>
        item.usable
    )
  ) {
    const usableForm =
      evidence.form.find(
        item =>
          item.usable
      );

    businessChecks.push(
      finding(
        "Contact form",
        "A usable contact/enquiry form was detected on " +
          getPathname(usableForm.url) +
          ".",
        "pass",
        20
      )
    );
  } else {
    businessChecks.push(
      finding(
        "Contact form",
        "A contact/enquiry form was detected on " +
          getPathname(evidence.form[0].url) +
          ", but a working submit mechanism could not be confirmed.",
        "warning",
        20,
        "medium"
      )
    );
  }

  /*
   * PHONE
   */

  if (
    evidence.phone.length === 0
  ) {
    businessChecks.push(
      finding(
        "Phone number",
        "No obvious phone number was detected across the pages scanned.",
        "warning",
        20,
        "medium"
      )
    );
  } else if (
    evidence.phone.some(
      item =>
        item.clickable
    )
  ) {
    const source =
      evidence.phone.find(
        item =>
          item.clickable
      );

    businessChecks.push(
      finding(
        "Phone number",
        `A phone number with a clickable call link was detected on ${getPathname(
          source.url
        )}.`,
        "pass",
        20
      )
    );
  } else {
    businessChecks.push(
      finding(
        "Phone number",
        `A phone number was detected on ${getPathname(
          evidence.phone[0].url
        )}, but no clickable call link was found.`,
        "warning",
        20,
        "medium"
      )
    );
  }

  /*
   * EMAIL
   */

  if (
    evidence.email.length === 0
  ) {
    businessChecks.push(
      finding(
        "Email address",
        "No obvious email address was detected across the pages scanned.",
        "warning",
        15,
        "medium"
      )
    );
  } else if (
    evidence.email.some(
      item =>
        item.clickable
    )
  ) {
    const source =
      evidence.email.find(
        item =>
          item.clickable
      );

    businessChecks.push(
      finding(
        "Email address",
        `An email address with a mailto link was detected on ${getPathname(
          source.url
        )}.`,
        "pass",
        15
      )
    );
  } else {
    businessChecks.push(
      finding(
        "Email address",
        `An email address was detected on ${getPathname(
          evidence.email[0].url
        )}, but no mailto link was found.`,
        "warning",
        15,
        "medium"
      )
    );
  }

  /*
   * WHATSAPP
   */

  if (
    evidence.whatsapp.length === 0
  ) {
    businessChecks.push(
      finding(
        "WhatsApp",
        "No WhatsApp reference was detected across the pages scanned.",
        "warning",
        10,
        "low"
      )
    );
  } else if (
    evidence.whatsapp.some(
      item =>
        item.clickable
    )
  ) {
    const source =
      evidence.whatsapp.find(
        item =>
          item.clickable
      );

    businessChecks.push(
      finding(
        "WhatsApp",
        `A WhatsApp contact link was detected on ${getPathname(
          source.url
        )}.`,
        "pass",
        10
      )
    );
  } else {
    businessChecks.push(
      finding(
        "WhatsApp",
        `A WhatsApp reference was detected on ${getPathname(
          evidence.whatsapp[0].url
        )}, but no direct link was found.`,
        "warning",
        10,
        "low"
      )
    );
  }

  /*
   * LOCATION
   */

  if (
    evidence.location.length > 0
  ) {
    const source =
      evidence.location.find(
        item =>
          item.mapLink ||
          item.mapEmbed ||
          item.addressElement
      ) ||
      evidence.location[0];

    let locationDescription =
      `Business location information was detected on ${getPathname(
        source.url
      )}.`;

    if (
      source.mapLink ||
      source.mapEmbed
    ) {
      locationDescription +=
        " A map reference was also detected.";
    }

    businessChecks.push(
      finding(
        "Business location",
        locationDescription,
        "pass",
        15
      )
    );
  } else {
    businessChecks.push(
      finding(
        "Business location",
        "No strong business location or map evidence was detected across the pages scanned.",
        "warning",
        15,
        "medium"
      )
    );
  }

  /*
   * CTA
   */

  if (
    evidence.cta.length > 0
  ) {
    businessChecks.push(
      finding(
        "Call to action",
        `Conversion-focused wording was detected on ${getPathname(
          evidence.cta[0].url
        )}.`,
        "pass",
        20
      )
    );
  } else {
    businessChecks.push(
      finding(
        "Call to action",
        "No clear conversion-focused call to action was detected across the pages scanned.",
        "warning",
        20,
        "medium"
      )
    );
  }

  return businessChecks;
}

/*
 * --------------------------------------------------------
 * RECOMMENDATIONS
 * --------------------------------------------------------
 */

function buildRecommendation(check) {
  const recommendations = {
    "Website reliability issue": {
      why:
        "Visitors may encounter failed internal URLs when opening a page directly or refreshing it.",
      action:
        "Review the routing, rewrite and hosting configuration for the affected internal URLs and ensure valid routes return the expected pages.",
      service:
        "Website Rescue"
    },


    "Missing page title": {
      why:
        "The page does not have a clear title for search engines and visitors.",
      action:
        "Add a unique, descriptive title that explains the page and business.",
      service:
        "SEO optimisation"
    },

    "Title length": {
      why:
        "Very short or very long titles may be less effective in search results.",
      action:
        "Create a concise title that clearly describes the page and its main service.",
      service:
        "SEO optimisation"
    },

    "Missing meta description": {
      why:
        "Search engines may have less useful information when generating search-result snippets.",
      action:
        "Add a unique description summarising the page, service and location where relevant.",
      service:
        "SEO optimisation"
    },

    "Missing H1": {
      why:
        "The page lacks a clear primary heading describing its main purpose.",
      action:
        "Add one prominent H1 that clearly describes the page.",
      service:
        "Content and SEO optimisation"
    },

    "Multiple H1 headings": {
      why:
        "Multiple primary headings can make the page structure less clear.",
      action:
        "Review the heading hierarchy and use one clear primary H1.",
      service:
        "SEO and content optimisation"
    },

    "Missing canonical URL": {
      why:
        "Search engines may have less guidance about the preferred version of the page.",
      action:
        "Add a canonical link pointing to the preferred page URL.",
      service:
        "Technical SEO"
    },

    "Missing Open Graph metadata": {
      why:
        "Social platforms may generate less useful previews when the page is shared.",
      action:
        "Add Open Graph title, description and image metadata.",
      service:
        "Social and SEO optimisation"
    },

    "Structured data": {
      why:
        "Structured data can help search engines understand important information about a page or business.",
      action:
        "Add appropriate JSON-LD structured data such as LocalBusiness or Organization markup.",
      service:
        "Technical SEO"
    },

    "Heading structure": {
      why:
        "Clear heading structure helps visitors and search engines understand the content hierarchy.",
      action:
        "Use logical H1, H2 and H3 headings throughout the page.",
      service:
        "Content optimisation"
    },

    "Images missing alt text": {
      why:
        "Images without useful alternative text can reduce accessibility.",
      action:
        "Add meaningful alt text to informative images and mark decorative images appropriately.",
      service:
        "Accessibility optimisation"
    },

    "Empty links": {
      why:
        "Links without an accessible name can be difficult for assistive technologies to understand.",
      action:
        "Give icon and image links a clear accessible name.",
      service:
        "Accessibility optimisation"
    },

    "Missing document language": {
      why:
        "Assistive technologies use the document language to interpret page content correctly.",
      action:
        "Add the appropriate lang attribute to the HTML element.",
      service:
        "Accessibility optimisation"
    },

    "Missing viewport": {
      why:
        "Without a responsive viewport configuration, mobile browsers may not display the page correctly.",
      action:
        "Add a responsive viewport meta tag.",
      service:
        "Mobile optimisation"
    },

    "HTTPS": {
      why:
        "HTTPS protects visitors and is an important baseline for a modern website.",
      action:
        "Configure the website to use HTTPS across all pages.",
      service:
        "Website security"
    },

    "Server response time": {
      why:
        "Slow server responses can delay the beginning of page loading.",
      action:
        "Review hosting, caching, server configuration and backend requests.",
      service:
        "Performance optimisation"
    },

    "Mixed content": {
      why:
        "HTTP resources on an HTTPS page can create security and browser warnings.",
      action:
        "Update insecure HTTP resources to HTTPS.",
      service:
        "Website security"
    },

   "HTTP to HTTPS redirect": {
     why:
      "A consistent redirect from HTTP to HTTPS helps ensure visitors and search engines reach the secure version of the website.",
    action:
      "Configure the HTTP version of the website to redirect to the HTTPS version using a permanent redirect where appropriate.",
    service:
      "Website security"
  },

  "HSTS": {
    why:
      "HSTS tells compatible browsers to use HTTPS for future visits, strengthening HTTPS enforcement.",
    action:
      "Review the website's HTTPS configuration and consider adding a suitable Strict-Transport-Security header.",
    service:
      "Website security"
  },

  "Content Security Policy": {
    why:
      "A Content-Security-Policy can help control which resources a browser is allowed to load and reduce certain classes of browser-side attacks.",
    action:
      "Review the site's scripts, styles, images and third-party resources, then introduce a suitable Content-Security-Policy.",
    service:
      "Website security"
  },

  "X-Content-Type-Options": {
    why:
      "The nosniff response header helps prevent browsers from incorrectly interpreting certain resources as a different content type.",
    action:
      "Add the X-Content-Type-Options: nosniff response header.",
    service:
      "Website security"
  },

  "Referrer Policy": {
    why:
      "A Referrer-Policy controls how much referring-page information browsers send with requests.",
    action:
      "Add a suitable Referrer-Policy header based on the website's privacy and analytics requirements.",
    service:
      "Website security"
  },

  "Permissions Policy": {
    why:
      "A Permissions-Policy can restrict access to browser features such as camera, microphone and geolocation.",
    action:
      "Review the browser features the website actually needs and configure an appropriate Permissions-Policy.",
    service:
      "Website security"
  },

  "Clickjacking protection": {
    why:
      "Frame protection can help prevent a website from being embedded in an unexpected frame.",
    action:
      "Review whether the site should allow framing and configure X-Frame-Options or an appropriate CSP frame-ancestors policy.",
    service:
      "Website security"
  },

  "Cross-Origin Opener Policy": {
    why:
      "Cross-Origin-Opener-Policy can provide additional isolation between a website and other browsing contexts.",
    action:
      "Review the site's cross-origin requirements and consider an appropriate Cross-Origin-Opener-Policy header.",
    service:
      "Website security"
  },

  "Insecure resources": {
    why:
      "HTTP resources referenced by an HTTPS page can create security and browser compatibility concerns.",
    action:
      "Update HTTP resource references such as scripts, stylesheets, images and other assets to HTTPS.",
    service:
      "Website security"
  },

  "Insecure form submission": {
    why:
      "Submitting form data to an HTTP endpoint can expose information while it is being transmitted.",
    action:
      "Ensure forms submit to HTTPS endpoints and review any external form-processing services.",
    service:
      "Website security"
  },

  "Insecure redirect reference": {
    why:
      "HTTP redirect references can send visitors toward an insecure destination.",
    action:
      "Review the redirect reference and update the destination to HTTPS where appropriate.",
    service:
      "Website security"
  },

  "Server information disclosure": {
    why:
      "Detailed server technology information in response headers can unnecessarily reveal implementation details.",
    action:
      "Review response headers and minimise unnecessary Server or X-Powered-By technology disclosure.",
    service:
      "Website security"
  },

    "Favicon": {
      why:
        "A favicon helps identify the website in browser tabs and bookmarks.",
      action:
        "Add a properly configured favicon.",
      service:
        "Website polish"
    },

    "Phone number": {
      why:
        "Customers benefit from an obvious way to contact the business.",
      action:
        "Add a clearly visible click-to-call phone number, preferably on the contact page and key conversion areas.",
      service:
        "Conversion optimisation"
    },

    "Email address": {
      why:
        "A visible email option provides another direct way for customers to contact the business.",
      action:
        "Add a clearly visible business email address and consider making it clickable.",
      service:
        "Conversion optimisation"
    },

    "WhatsApp": {
      why:
        "WhatsApp can provide a convenient direct contact channel for customers.",
      action:
        "Consider adding a clearly labelled WhatsApp contact option where appropriate.",
      service:
        "Conversion optimisation"
    },

    "Business location": {
      why:
        "Location information helps local customers understand where the business operates.",
      action:
        "Display the service area or business location clearly and consider appropriate local structured data.",
      service:
        "Local SEO"
    },

    "Contact form": {
      why:
        "An easy enquiry method can reduce friction for potential customers.",
      action:
        "Add a simple contact, quote-request or booking form on an appropriate contact/conversion page.",
      service:
        "Conversion optimisation"
    },

    "Call to action": {
      why:
        "Visitors need a clear next step if the website is expected to generate enquiries.",
      action:
        "Add clear calls to action such as Request a Quote, Book Now or Contact Us.",
      service:
        "Conversion optimisation"
    },

    "Fixed-width layout risk": {
      why:
        "Fixed-width elements can force content beyond the screen on smaller devices.",
      action:
        "Replace rigid widths with responsive sizing such as max-width, percentages and flexible layouts.",
      service:
        "Mobile optimisation"
    },

    "Image layout stability": {
      why:
        "Images without reserved dimensions can shift page content while loading.",
      action:
        "Set appropriate width and height attributes or use CSS aspect-ratio.",
      service:
        "Performance optimisation"
    },

    "Text size": {
  why:
    "Very small text can make content harder to read, especially on mobile devices.",
  action:
    "Review small font sizes and use readable responsive typography that remains comfortable across screen sizes.",
  service:
    "Mobile optimisation"
},

"Touch target sizing": {
  why:
    "Small buttons and controls can be difficult to tap accurately on phones and other touch devices.",
  action:
    "Increase the size and spacing of interactive controls so they are easier to use on touch screens.",
  service:
    "Mobile optimisation"
},

"Responsive typography": {
  why:
    "Fixed or non-responsive font sizing can make text less comfortable to read across different screen sizes.",
  action:
    "Use responsive typography with scalable units such as rem, em, or clamp() where appropriate.",
  service:
    "Mobile optimisation"
},

"Responsive CSS": {
  why:
    "Without responsive CSS rules, layouts may not adapt well to different screen sizes.",
  action:
    "Add appropriate media queries or container queries to adapt the layout for smaller screens.",
  service:
    "Mobile optimisation"
},

"Flexible layout": {
  why:
    "Rigid layouts can make content harder to use on smaller screens.",
  action:
    "Use flexible layout techniques such as Flexbox or CSS Grid where appropriate.",
  service:
    "Mobile optimisation"
},

"Responsive sizing": {
  why:
    "Fixed sizing can cause content to become cramped or overflow on smaller screens.",
  action:
    "Use flexible units such as percentages, rem, em, vw, or max-width where appropriate.",
  service:
    "Mobile optimisation"
},

"Responsive images": {
  why:
    "Images that do not adapt to available space can contribute to horizontal scrolling or poor mobile presentation.",
  action:
    "Make images fluid and prevent them from exceeding their available container width.",
  service:
    "Mobile optimisation"
},

"Form control sizing": {
  why:
    "Oversized fixed-width form controls can force users to scroll horizontally on smaller screens.",
  action:
    "Use responsive widths for inputs, selects, textareas and buttons.",
  service:
    "Mobile optimisation"
},

"Responsive tables": {
  why:
    "Wide tables can overflow the screen and make information difficult to use on mobile devices.",
  action:
    "Place wide tables inside a responsive scrolling container or use an alternative mobile-friendly layout.",
  service:
    "Mobile optimisation"
},

"Responsive embedded content": {
  why:
    "Fixed-size embedded content can extend beyond the available screen width.",
  action:
    "Make maps, videos, iframes and other embedded content responsive.",
  service:
    "Mobile optimisation"
},

"Mobile navigation": {
  why:
    "Navigation that does not adapt to smaller screens can make important pages difficult to reach.",
  action:
    "Provide a responsive mobile navigation pattern that remains easy to use on smaller screens.",
  service:
    "Mobile optimisation"
},

"Mobile-friendly input types": {
  why:
    "Using appropriate input types can make forms easier to complete on mobile devices.",
  action:
    "Use suitable input types such as email, tel, number, URL and search where appropriate.",
  service:
    "Mobile optimisation"
},

"Viewport zoom accessibility": {
  why:
    "Restricting browser zoom can make content harder to read and reduce accessibility for users who need magnification.",
  action:
    "Avoid unnecessarily restricting user zooming in the viewport configuration.",
  service:
    "Accessibility optimisation"
},
  };

  const recommendation =
    recommendations[
      check.title
    ];

  if (!recommendation) {
    return null;
  }

  return {
    title:
      check.title,

    severity:
      check.severity,

    status:
      check.status,

    why:
      recommendation.why,

    action:
      recommendation.action,

    service:
      recommendation.service
  };
}

/*
 * --------------------------------------------------------
 * SSRF / PUBLIC HOST PROTECTION
 * --------------------------------------------------------
 */

function isPrivateOrReservedIp(ip) {
  const version =
    net.isIP(ip);

  if (version === 4) {
    const parts =
      ip.split(".").map(Number);

    if (parts.length !== 4) {
      return true;
    }

    const a = parts[0];
    const b = parts[1];
    const c = parts[2];

    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 &&
        b >= 64 &&
        b <= 127) ||
      (a === 169 &&
        b === 254) ||
      (a === 172 &&
        b >= 16 &&
        b <= 31) ||
      (a === 192 &&
        (b === 0 || b === 168)) ||
      (a === 192 && b === 88 && c === 99) ||
      (a === 198 &&
        b >= 18 &&
        b <= 19) ||
      (a === 198 &&
        b === 51 &&
        c === 100) ||
      (a === 203 &&
        b === 0 &&
        c === 113) ||
      a >= 224
    );
  }

  if (version === 6) {
    const normalized = ip.toLowerCase();
    const firstHextet = Number.parseInt(normalized.split(":")[0] || "0", 16);
    const secondHextet = Number.parseInt(normalized.split(":")[1] || "0", 16);
    // Permit only global-unicast 2000::/3. This also blocks IPv4-mapped,
    // ULA, link-local, multicast, unspecified, loopback and other special ranges.
    if (!Number.isFinite(firstHextet) || firstHextet < 0x2000 || firstHextet > 0x3fff) return true;
    if (firstHextet === 0x2001 && (secondHextet <= 0x03ff || secondHextet === 0x0db8)) return true;
    if (firstHextet === 0x2002 || normalized.startsWith("3fff:")) return true;
    return false;
  }

  return true;
}

function areResolvedAddressesPublic(addresses) {
  if (!Array.isArray(addresses) || addresses.length === 0) return false;
  return addresses.every(item =>
    item &&
    net.isIP(item.address) === Number(item.family) &&
    !isPrivateOrReservedIp(item.address)
  );
}

async function isPublicHostname(hostname) {
  const host = String(hostname || "").trim().toLowerCase();

  if (!host) {
    return { ok: false, reason: "MALFORMED_HOSTNAME" };
  }

  const normalizedHost = stripIpBrackets(host);
  if (isBlockedHostname(host) || isBlockedHostname(normalizedHost)) {
    return { ok: false, reason: "BLOCKED_HOSTNAME" };
  }

  const literalIp = net.isIP(normalizedHost);
  if (literalIp && isPrivateOrReservedIp(normalizedHost)) {
    return { ok: false, reason: "BLOCKED_PRIVATE_OR_RESERVED_ADDRESS" };
  }

  if (literalIp) return { ok: true, reason: null, addresses: [{ address: normalizedHost, family: literalIp }] };
  const lookupStartedAt = Date.now();
  const resolveFamily = async method => {
    try {
      return await dns[method](host);
    } catch (error) {
      const code = String(error?.code || "").toUpperCase();
      if (code === "ENODATA" || code === "ENOTFOUND") return [];
      throw error;
    }
  };
  try {
    // resolve4/resolve6 use the asynchronous DNS resolver rather than
    // getaddrinfo's libuv thread-pool path. Query both families and fail
    // closed if either family has a transient resolver error.
    const remainingMs = getScanRemainingMs();
    if (remainingMs <= 0) {
      return { ok: false, reason: "SCAN_DEADLINE_EXCEEDED", diagnosticCode: "SCAN_DEADLINE_EXCEEDED", diagnosticAttempts: 0, diagnosticDurationMs: Date.now() - lookupStartedAt };
    }
    let dnsTimer;
    const resolvedFamilies = await Promise.race([
      Promise.all([resolveFamily("resolve4"), resolveFamily("resolve6")]),
      new Promise((_, reject) => {
        dnsTimer = setTimeout(() => {
          const error = new Error("DNS resolution exceeded the scan deadline.");
          error.code = "SCAN_DEADLINE_EXCEEDED";
          reject(error);
        }, Math.max(1, Math.min(remainingMs, 12000)));
      })
    ]).finally(() => clearTimeout(dnsTimer));
    const allAddresses = resolvedFamilies.flatMap((familyAddresses, index) =>
      familyAddresses.map(address => ({ address, family: index === 0 ? 4 : 6 }))
    );
    if (!allAddresses.length) {
      return { ok: false, reason: "DNS_NO_ADDRESSES", diagnosticCode: "ENODATA", diagnosticAttempts: 2, diagnosticDurationMs: Date.now() - lookupStartedAt };
    }
    if (!areResolvedAddressesPublic(allAddresses)) {
      return { ok: false, reason: "BLOCKED_PRIVATE_OR_RESERVED_ADDRESS", diagnosticAttempts: 2, diagnosticDurationMs: Date.now() - lookupStartedAt };
    }
    return { ok: true, reason: null, addresses: allAddresses, diagnosticAttempts: 2, diagnosticDurationMs: Date.now() - lookupStartedAt };
  } catch (error) {
    const code = String(error?.code || "").toUpperCase();
    return {
      ok: false,
      reason: ["ENOTFOUND", "EAI_AGAIN", "ENODATA", "ESERVFAIL"].includes(code) ? "DNS_LOOKUP_FAILED" : "DNS_LOOKUP_ERROR",
      diagnosticCode: code || "UNKNOWN_DNS_ERROR",
      diagnosticAttempts: 2,
      diagnosticDurationMs: Date.now() - lookupStartedAt
    };
  }
}

/*
 * --------------------------------------------------------
 * MAIN HANDLER
 * --------------------------------------------------------
 */

module.exports =
  async function handler(
    req,
    res
  ) {
    if (
      req.method !==
      "POST"
    ) {
      return res.status(
        405
      ).json({
        success:
          false,
        error:
          "Method not allowed."
      });
    }

    const scanStartedAt = Date.now();
    const deadlineAt = resolveScanDeadline(req.body?.deadlineAt, scanStartedAt);
    return scanDeadlineContext.run(deadlineAt, async () => {
    let scanStage = "request validation";

    try {
      const {
        url
      } =
        req.body || {};

      if (
        !url ||
        typeof url !==
          "string"
      ) {
        return res.status(
          400
        ).json({
          success:
            false,
          error:
            "Please provide a website URL."
        });
      }

      let targetUrl;

      try {
        targetUrl =
          new URL(
            url.startsWith(
              "http://"
            ) ||
            url.startsWith(
              "https://"
            )
              ? url
              : `https://${url}`
          );
      } catch {
        return res.status(
          400
        ).json({
          success:
            false,
          error:
            "That does not appear to be a valid website URL."
        });
      }

      if (
        ![
          "http:",
          "https:"
        ].includes(
          targetUrl.protocol
        )
      ) {
        return res.status(
          400
        ).json({
          success:
            false,
          error:
            "Only HTTP and HTTPS websites can be scanned."
        });
      }

      if (
        isBlockedHostname(
          targetUrl.hostname
        )
      ) {
        return res.status(400).json({
          success: false,
          error: "That website address cannot be scanned.",
          failureCode: "BLOCKED_HOSTNAME"
        });
      }

      const hostnameValidationStarted = Date.now();

      const hostnameValidation = await isPublicHostname(targetUrl.hostname);
      if (!hostnameValidation.ok) {
        return res.status(400).json({
          success: false,
          error: "That website address cannot be scanned.",
          failureCode: hostnameValidation.reason,
          diagnosticCode: hostnameValidation.diagnosticCode || null,
          diagnosticAttempts: hostnameValidation.diagnosticAttempts ?? null,
          diagnosticDurationMs: hostnameValidation.diagnosticDurationMs ?? null
        });
      }

      const started =
        Date.now();

      debugTiming(
        "Public-hostname validation complete",
        hostnameValidationStarted
      );

      /*
       * --------------------------------------------------
       * FETCH HOMEPAGE
       * --------------------------------------------------
       */

      scanStage = "homepage fetch";

      let response;

      try {
        response =
          await fetchPublicUrl(
            targetUrl.href,
            {
              headers: {
                "User-Agent":
                  USER_AGENT,

                Accept:
                  "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8"
              }
            }
          );
      } catch (error) {
        console.error("Homepage fetch failed:", {
          name: error?.name || "Error",
          message: error?.message || "Unknown error",
          url: targetUrl.href
        });

        return res.status(
          error?.name === "AbortError" ? 408 : 502
        ).json({
          success: false,
          error:
            error?.name === "AbortError"
              ? "The website took too long to respond."
              : "The website could not be reached from the scanner. The site may be unavailable, blocking automated requests, or experiencing a network connection problem."
        });
      }

        debugTiming(
          "Homepage fetch complete",
          started
        );

      const responseTime =
        Date.now() -
        started;

      const html =
        await response.text();

      if (!html) {
        return res.status(
          422
        ).json({
          success:
            false,
          error:
            "The website returned an empty response."
        });
      }

      const finalUrl =
        response.url ||
        targetUrl.href;

      /*
       * Prevent redirected requests to
       * local/internal hosts.
       */

      try {
        const finalHostname =
          new URL(
            finalUrl
          ).hostname;

        if (
          isBlockedHostname(
            finalHostname
          )
        ) {
          return res.status(
            400
          ).json({
            success:
              false,
            error:
              "The website redirected to an address that cannot be scanned."
          });
        }
      } catch {}

      /*
 * --------------------------------------------------
 * VALIDATE HOMEPAGE ACCESS
 * --------------------------------------------------
 */

const pageAccess =
  detectPageAccessIssue(
    html,
    response
  );

console.log(
  "[V3 ACCESS]",
  {
    status:
      response.status,
    limited:
      pageAccess.limited,
    challengeDetected:
      pageAccess.challengeDetected,
    reason:
      pageAccess.reason
  }
);

/*
 * --------------------------------------------------
 * ANALYSE HOMEPAGE
 * --------------------------------------------------
 */

scanStage = "homepage analysis";

const homepageAnalysisStarted =
  Date.now();

const homepage =
  await analyzePage(
    html,
    finalUrl,
    response,
    responseTime
  );

debugTiming(
  "Homepage analysis complete",
  homepageAnalysisStarted
);

/*
 * If the scanner received a blocked/challenge page,
 * do not treat content-dependent findings as confirmed
 * website findings.
 *
 * The response itself is still retained for diagnostics,
 * but the normal page-content analysis is not trusted.
 */
if (
  pageAccess.limited
) {
  homepage.accessLimited =
    true;

  homepage.accessIssue =
    pageAccess.reason;

  homepage.challengeDetected =
    pageAccess.challengeDetected;

  homepage.contentAnalysisTrusted =
    false;
} else {
  homepage.accessLimited =
    false;

  homepage.accessIssue =
    "";

  homepage.challengeDetected =
    false;

  homepage.contentAnalysisTrusted =
    true;
}

  let linkHealth = {
  total:
    0,
  tested:
    0,
  working:
    0,
  broken:
    0,
  placeholder:
    0,
  blocked:
    0,
  unreachable:
    0,
  redirected:
    0,
  internal:
    0,
  external:
    0,
  anchors:
    0
};

if (
  !pageAccess.limited
) {
  const homepageLinkTestingStarted =
    Date.now();

  console.log(
    "[V3 TIMING] Starting homepage link testing —",
    homepage.linkResults.length,
    "links found"
  );

  const linkTestStarted =
    Date.now();

  await testLinks(
    homepage.linkResults
  );

  console.log(
    "[V3 TIMING] Homepage link testing complete —",
    Date.now() -
      linkTestStarted,
    "ms"
  );

  linkHealth = {
    total:
      homepage.linkResults.length,

    tested:
      homepage.linkResults.filter(
        link =>
          link.status === "working" ||
          link.status === "broken" ||
          link.status === "unreachable" ||
          link.status === "blocked" ||
          link.status === "verification_inconclusive"
      ).length,

    verificationTimeout:
      homepage.linkResults.filter(
        link =>
          link.status === "verification_timeout"
      ).length,

    working:
      homepage.linkResults.filter(
        link =>
          link.status === "working"
      ).length,

    broken:
      homepage.linkResults.filter(
        link =>
          link.status === "broken" &&
          link.type !== "anchor"
      ).length,

    placeholder:
      homepage.linkResults.filter(
        link =>
          link.status === "placeholder"
      ).length,

    blocked:
      homepage.linkResults.filter(
        link =>
          link.status === "blocked"
      ).length,

    unreachable:
      homepage.linkResults.filter(
        link =>
          link.status === "unreachable"
      ).length,

    redirected:
      homepage.linkResults.filter(
        link =>
          link.redirected
      ).length,

    internal:
      homepage.linkResults.filter(
        link =>
          link.type === "internal"
      ).length,

    external:
      homepage.linkResults.filter(
        link =>
          link.type === "external"
      ).length,

    anchors:
      homepage.linkResults.filter(
        link =>
          link.type === "anchor"
      ).length
  };

  debugTiming(
    "Homepage link testing complete",
    homepageLinkTestingStarted
  );
} else {
  console.log(
    "[V3 ACCESS] Homepage link testing skipped because page access is limited."
  );
}

      /*
       * --------------------------------------------------
       * DISCOVER INTERNAL PAGES
       * --------------------------------------------------
       */

      const discoveryStarted =
        Date.now();

        const candidates =
        pageAccess.limited
          ? []
          : discoverInternalPages(
              html,
              finalUrl
            );

      debugTiming(
        `Internal-page discovery complete — ${candidates.length} candidates`,
        discoveryStarted
      );

        console.log(
          "CRAWL DEBUG — finalUrl:",
          finalUrl
        );

        const pages =
[
  {
    url:
      finalUrl,

    path:
      getPathname(
        finalUrl
      ),

    type:
      "homepage",

    score:
      Infinity,

    scanned:
      !pageAccess.limited,

    accessLimited:
      pageAccess.limited,

    accessIssue:
      pageAccess.reason,

    ...homepage
  }
];

      const scannedUrls =
        new Set([
          normalizeUrl(
            finalUrl
          )
        ]);

        const routeHealth = [];

      /*
       * --------------------------------------------------
       * CRAWL RELEVANT PAGES
       * --------------------------------------------------
       */

      for (
        const candidate of candidates.slice(
          0,
          MAX_ROUTE_HEALTH_CHECKS
        )
      ) {
        const shouldCrawlPage =
          pages.length <
          MAX_CRAWL_PAGES + 1;

        const normalized =
          normalizeUrl(
            candidate.url
          );

        if (!normalized) {
          continue;
        }

        if (
          scannedUrls.has(
            normalized
          )
        ) {
          continue;
        }

        if (
          !isSameOrigin(
            normalized,
            finalUrl
          )
        ) {
          continue;
        }

        /*
         * Only crawl useful candidates.
         *
         * This keeps the scanner from wandering through
         * an entire website.
         */

        console.log(
          "CRAWL DEBUG — evaluating candidate:",
          candidate
        );
        
        
        if (
          candidate.score < 0
        ) {
          console.log(
            "CRAWL DEBUG — SKIPPED: low-priority page:",
            candidate
          );
          continue;
        }

        
        scannedUrls.add(
          normalized
        );
        
        try {
          const pageStarted =
            Date.now();
        
          console.log(
            "CRAWL DEBUG — FETCHING candidate:",
            normalized
          );
        
          const pageResponse =
            await fetchPublicUrl(
              normalized,
              {
                headers: {
                  "User-Agent":
                    USER_AGENT,

                  Accept:
                    "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8"
                }
              },
              ROUTE_HEALTH_FETCH_TIMEOUT
            );

            debugTiming(
              `Crawled page fetch complete — ${normalized}`,
              pageStarted
            );
        
          console.log(
            "CRAWL DEBUG — response:",
            normalized,
            pageResponse.status,
            pageResponse.ok,
            pageResponse.headers.get("content-type")
          );
        
          const pageResponseTime =
            Date.now() -
            pageStarted;

            const routeFinalUrl =
            pageResponse.url ||
            normalized;

          let routeStatus =
            "working";

          if (
            [401, 403, 405, 407, 408, 423, 429, 451].includes(pageResponse.status)
          ) {
            routeStatus = "blocked";
          } else if (
            pageResponse.status === 404 ||
            pageResponse.status === 410
          ) {
            routeStatus = "broken";
          } else if (
            pageResponse.status >= 400
          ) {
            // 4xx/5xx responses other than a missing/gone page
            // are not proof that a customer-facing route is broken.
            routeStatus = "verification_inconclusive";
          } else if (
            routeFinalUrl !== normalized
          ) {
            routeStatus = "redirected";
          }

          routeHealth.push({
            url:
              normalized,

            path:
              getPathname(
                normalized
              ),

            status:
              routeStatus,

            statusCode:
              pageResponse.status,

            finalUrl:
              routeFinalUrl,

            redirected:
              routeFinalUrl !==
              normalized,

            responseTime:
              pageResponseTime,

            anchorText:
              candidate.anchorText
          });

          /*
           * Route reliability is tested for every selected
           * internal candidate, but full page analysis remains
           * capped by MAX_CRAWL_PAGES.
           */

          if (
            !shouldCrawlPage
          ) {
            continue;
          }

          /*
           * We only analyse successful HTML pages.
           */

          if (
            !pageResponse.ok
          ) {
            continue;
          }

          const contentType =
            pageResponse.headers.get(
              "content-type"
            ) || "";

          if (
            contentType &&
            !contentType.includes(
              "text/html"
            ) &&
            !contentType.includes(
              "application/xhtml+xml"
            )
          ) {
            continue;
          }

          const pageHtml =
            await pageResponse.text();

          if (
            !pageHtml
          ) {
            continue;
          }

          const pageAccess =
            detectPageAccessIssue(
              pageHtml,
              pageResponse
          );

          if (
            pageAccess.limited
          ) {
            console.log(
              "[V3 ACCESS] Crawled page access limited:",
              normalized,
              pageAccess.reason
            );

            pages.push({
              url:
                normalized,

              path:
                getPathname(
                  normalized
                ),

              type:
                "internal",

              score:
                candidate.score,

              scanned:
                false,

              accessLimited:
                true,

              accessIssue:
                pageAccess.reason,

              challengeDetected:
                pageAccess.challengeDetected
            });

            continue;
          }

          const pageFinalUrl =
            pageResponse.url ||
            normalized;

          if (
            !isSameOrigin(
              pageFinalUrl,
              finalUrl
            )
          ) {
            continue;
          }

          const page =
            await analyzePage(
              pageHtml,
              pageFinalUrl,
              pageResponse,
              pageResponseTime
            );

            debugTiming(
              `Crawled page analysis complete — ${pageFinalUrl}`,
              pageStarted
            );

          pages.push({
            url:
              pageFinalUrl,

            path:
              getPathname(
                pageFinalUrl
              ),

            type:
              candidate.score >=
              85
                ? "priority"
                : "internal",

            score:
              candidate.score,

            anchorText:
              candidate.anchorText,

            scanned:
              true,

            ...page
          });

          console.log(
            "CRAWL DEBUG — PAGE SCANNED SUCCESSFULLY:",
            pageFinalUrl,
            "pages.length:",
            pages.length
          );

          /*
           * Small delay keeps the crawler polite.
           */

          await sleep(100);
        } catch (error) {
          const isVerificationTimeout =
            error?.name === "AbortError";

          routeHealth.push({
            url:
              normalized,

            path:
              getPathname(
                normalized
              ),

            status:
              isVerificationTimeout
                ? "verification_timeout"
                : "unreachable",

            statusCode:
              null,

            finalUrl:
              normalized,

            redirected:
              false,

            responseTime:
              null,

            anchorText:
              candidate.anchorText,

            error:
              isVerificationTimeout
                ? "The scanner stopped waiting before this route could be verified. This is not confirmation that the route is broken."
                : (
                    error.message ||
                    "Route could not be reached."
                  )
          });

          if (!isVerificationTimeout) {
            pages.push({
              url:
                normalized,

              path:
                getPathname(
                  normalized
                ),

              type:
                "internal",

              score:
                candidate.score,

              scanned:
                false,

              error:
                error.message ||
                "Page could not be scanned."
            });
          }
        }
      }

      const routeReliabilityScore =
        calculateRouteReliabilityScore({
          routes: routeHealth
        });

      const routeHealthSummary = {
        tested:
          routeHealth.length,

        working:
          routeHealth.filter(
            route =>
              route.status ===
              "working"
          ).length,

        redirected:
          routeHealth.filter(
            route =>
              route.status ===
              "redirected"
          ).length,

        broken:
          routeHealth.filter(
            route =>
              route.status ===
              "broken"
          ).length,

        blocked:
          routeHealth.filter(
            route =>
              route.status ===
              "blocked"
          ).length,

        unreachable:
          routeHealth.filter(
            route =>
              route.status ===
              "unreachable"
          ).length,

        verificationTimeout:
          routeHealth.filter(
            route =>
              route.status ===
              "verification_timeout"
          ).length,

        failed:
          routeHealth.filter(
            route =>
              route.status ===
                "broken" ||
              route.status ===
                "unreachable"
          ).length,

        routes:
          routeHealth,

        reliabilityScore:
          routeReliabilityScore
      };

      /*
       * --------------------------------------------------
       * WEBSITE BUSINESS EVIDENCE
       * --------------------------------------------------
       */

      function drawBusinessEvidence(
        doc,
        businessEvidence
      ) {
      
        businessEvidence =
          businessEvidence || {};
      
      
        sectionTitle(
          doc,
          "Business Evidence",
          "Business contact and conversion signals detected across the website."
        );
      
      
        const categories = [
          {
            title: "Phone number",
            key: "phone",
            empty:
              "No phone number was detected."
          },
      
          {
            title: "Email address",
            key: "email",
            empty:
              "No email address was detected."
          },
      
          {
            title: "WhatsApp",
            key: "whatsapp",
            empty:
              "No WhatsApp contact link was detected."
          },
      
          {
            title: "Contact form",
            key: "form",
            empty:
              "No usable contact form was detected."
          },
      
          {
            title: "Business location",
            key: "location",
            empty:
              "No business location evidence was detected."
          },
      
          {
            title: "Call to action",
            key: "cta",
            empty:
              "No obvious call-to-action evidence was detected."
          }
        ];
      
      
        categories.forEach(
          category => {
      
            const entries =
              Array.isArray(
                businessEvidence[
                  category.key
                ]
              )
                ? businessEvidence[
                    category.key
                  ]
                : [];
      
      
            ensureSpace(
              doc,
              65
            );
      
      
            drawSubheading(
              doc,
              category.title
            );
      
      
            if (!entries.length) {
      
              drawEvidenceMessage(
                doc,
                category.empty,
                false
              );
      
              doc.moveDown(0.7);
      
              return;
      
            }
      
      
            entries.forEach(
              entry => {
      
                const evidence =
                  formatBusinessEvidence(
                    category.key,
                    entry
                  );
      
      
                const height =
                  getEvidenceHeight(
                    doc,
                    evidence
                  );
      
      
                ensureSpace(
                  doc,
                  height + 8
                );
      
      
                drawEvidenceCard(
                  doc,
                  evidence
                );
      
              }
            );
      
      
            doc.moveDown(0.7);
      
          }
        );
      
      }

      /*
 * ============================================================
 * BUSINESS EVIDENCE HELPERS
 * ============================================================
 */

function formatBusinessEvidence(
  key,
  entry
 ) {

  entry =
    entry || {};


  const url =
    entry.url ||
    "Unknown page";


  let details = [];


  if (
    key === "phone"
  ) {

    details.push(
      entry.clickable
        ? "Clickable phone link detected."
        : "Phone number detected."
    );

  }


  if (
    key === "email"
  ) {

    details.push(
      entry.clickable
        ? "Clickable email link detected."
        : "Email address detected."
    );

  }


  if (
    key === "whatsapp"
  ) {

    details.push(
      entry.clickable
        ? "Clickable WhatsApp link detected."
        : "WhatsApp reference detected."
    );

  }


  if (
    key === "form"
  ) {

    details.push(
      entry.usable
        ? "Usable contact form detected."
        : "Contact form detected."
    );


    if (
      Number.isFinite(
        Number(entry.count)
      )
    ) {

      details.push(
        `Forms detected: ${entry.count}`
      );

    }

  }


  if (
    key === "location"
  ) {

    if (
      entry.addressElement
    ) {

      details.push(
        "Address information detected."
      );

    }


    if (
      entry.mapLink
    ) {

      details.push(
        "Map link detected."
      );

    }


    if (
      entry.mapEmbed
    ) {

      details.push(
        "Embedded map detected."
      );

    }


    if (!details.length) {

      details.push(
        "Location evidence detected."
      );

    }

  }


  if (
    key === "cta"
  ) {

    details.push(
      "Conversion-focused call-to-action detected."
    );

  }


  return {
    url,
    details:
      details.join(" ")
  };

}


function getEvidenceHeight(
  doc,
  evidence
) {

  const details =
    evidence.details ||
    "";


  const detailsHeight =
    doc.heightOfString(
      details,
      {
        width: 450,
        font: "Helvetica",
        fontSize: 9.5,
        lineGap: 2
      }
    );


  const urlHeight =
    doc.heightOfString(
      evidence.url,
      {
        width: 450,
        font: "Helvetica",
        fontSize: 8.5
      }
    );


  return Math.max(
    55,
    28 +
      detailsHeight +
      urlHeight +
      12
  );

}


function drawEvidenceCard(
  doc,
  evidence
) {

  const startY =
    doc.y;


  const height =
    getEvidenceHeight(
      doc,
      evidence
    );


  doc
    .roundedRect(
      PAGE.left,
      startY,
      PAGE.width,
      height,
      7
    )
    .fillColor(BRAND.lighter)
    .fill();


  doc
    .roundedRect(
      PAGE.left,
      startY,
      PAGE.width,
      height,
      7
    )
    .lineWidth(1)
    .strokeColor(BRAND.border)
    .stroke();


  doc
    .fillColor(BRAND.dark)
    .font("Helvetica-Bold")
    .fontSize(9.5)
    .text(
      evidence.details ||
        "Business evidence detected.",
      PAGE.left + 14,
      startY + 12,
      {
        width: PAGE.width - 28
      }
    );


  doc
    .fillColor(BRAND.muted)
    .font("Helvetica")
    .fontSize(8.5)
    .text(
      `Found on: ${evidence.url}`,
      PAGE.left + 14,
      startY + 31,
      {
        width: PAGE.width - 28,
        link: evidence.url
      }
    );


  doc.y =
    startY + height;

}


function drawEvidenceMessage(
  doc,
  message,
  positive
) {

  const startY =
    doc.y;


  const height =
    42;


  doc
    .roundedRect(
      PAGE.left,
      startY,
      PAGE.width,
      height,
      7
    )
    .fillColor(
      positive
        ? BRAND.greenLight
        : BRAND.lighter
    )
    .fill();


  doc
    .roundedRect(
      PAGE.left,
      startY,
      PAGE.width,
      height,
      7
    )
    .lineWidth(1)
    .strokeColor(BRAND.border)
    .stroke();


  doc
    .fillColor(
      positive
        ? BRAND.green
        : BRAND.muted
    )
    .font("Helvetica")
    .fontSize(9.5)
    .text(
      message,
      PAGE.left + 14,
      startY + 14,
      {
        width: PAGE.width - 28
      }
    );


  doc.y =
    startY + height;

}

      const crawlabilityStarted = Date.now();
      const pageSpeedStarted = Date.now();

      /*
       * These two analyses are independent once the homepage
       * response is available. Run them together so a slow
       * robots/sitemap check cannot unnecessarily wait for
       * PageSpeed, or vice versa.
       */
      const [
        crawlabilityResult,
        pageSpeedResult
      ] = await Promise.allSettled([
        analyzeCrawlability(finalUrl),
        runPageSpeed(finalUrl)
      ]);

      const crawlability =
        crawlabilityResult.status === "fulfilled"
          ? crawlabilityResult.value
          : {
              robots: {
                found: false,
                url: new URL("/robots.txt", finalUrl).href,
                status: null,
                allowsTarget: null,
                sitemapReferences: [],
                reason: crawlabilityResult.reason?.message || "Crawlability could not be verified."
              },
              sitemap: {
                found: false,
                url: null,
                status: null,
                reason: crawlabilityResult.reason?.message || "Sitemap could not be verified."
              }
            };

      const pageSpeed =
        pageSpeedResult.status === "fulfilled"
          ? pageSpeedResult.value
          : {
              success: false,
              error: pageSpeedResult.reason?.message || "PageSpeed could not be reached."
            };

      debugTiming(
        "Crawlability analysis complete",
        crawlabilityStarted
      );

      debugTiming(
        "PageSpeed complete",
        pageSpeedStarted
      );

      const technologies =
        detectTechnologies(
          html,
          response
        );

      const analyzedPages =
        pages.filter(
          page =>
            page.scanned &&
            page.business
        );

      let businessEvidence =
        aggregateBusinessEvidence(
          analyzedPages
        );
      businessEvidence.diagnostics = {
        pageSpeed: {
          success: pageSpeed.success === true,
          durationMs: Date.now() - pageSpeedStarted,
          error: pageSpeed.success === false ? String(pageSpeed.error || "PageSpeed unavailable").slice(0, 300) : null
        },
        browserInspection: {
          attempted: false,
          available: false,
          durationMs: 0,
          unavailableReason: null
        }
      };

      /*
       * SITE-WIDE BUSINESS EVIDENCE
       *
       * The homepage is only the starting point. If core conversion
       * evidence is not established there, inspect rendered navigation,
       * contact/quote/booking routes, and sitemap-listed equivalents.
       * This is intentionally read-only and bounded; it does not submit
       * forms or crawl arbitrary third-party domains.
       */
      let browserInspection = null;

      /*
       * Browser rendering is an escalation path, not the default scan.
       * If ordinary HTTP/site-wide HTML already establishes the core
       * contact/form evidence, avoid the extra Chromium cost entirely.
       * When evidence is incomplete, rendering is used to find dynamic
       * navigation/forms that raw HTML cannot see.
       */
      const needsRenderedBusinessInspection =
        !businessEvidence.phone.length ||
        !businessEvidence.email.length ||
        !businessEvidence.form.length ||
        !businessEvidence.cta.length;

      try {
        if (needsRenderedBusinessInspection) {
          businessEvidence.diagnostics.browserInspection.attempted = true;
          const browserHostname = new URL(finalUrl).hostname.toLowerCase();
          const browserHostCheck = await isPublicHostname(browserHostname);
          if (browserHostCheck.ok) {
            browserInspection = await runBrowserInspection(finalUrl, {
              timeoutMs: Math.min(45000, getScanRemainingMs()),
              hostname: browserHostname,
              addresses: browserHostCheck.addresses
            });
          } else {
            browserInspection = {
              available: false,
              durationMs: 0,
              unavailableReason: "Browser inspection blocked by public-host validation: " + browserHostCheck.reason
            };
          }
          businessEvidence.diagnostics.browserInspection = {
            attempted: true,
            available: browserInspection?.available === true,
            durationMs: Number(browserInspection?.durationMs || 0),
            unavailableReason: browserInspection?.unavailableReason || null
          };
        }

        if (browserInspection?.available) {
          for (const link of browserInspection.renderedContactLinks || []) {
            if (link.type === "phone") {
              businessEvidence.phone.push({ url: link.href || finalUrl, clickable: true, source: "browser-rendered" });
            } else if (link.type === "email") {
              businessEvidence.email.push({ url: link.href || finalUrl, clickable: true, source: "browser-rendered" });
            } else if (link.type === "whatsapp") {
              businessEvidence.whatsapp.push({ url: link.href || finalUrl, clickable: true, source: "browser-rendered" });
            } else if (link.type === "contact") {
              businessEvidence.cta.push({ url: finalUrl, source: "browser-rendered" });
            }
          }

          for (const form of browserInspection.renderedForms || []) {
            if (!form?.contactIntent) continue;
            businessEvidence.form.push({
              url: form.url || finalUrl,
              source: "browser-rendered",
              type: form.type || "contact",
              confidence: form.confidence || "medium",
              fields: Number(form.fields || form.inputCount || 0),
              fieldTypes: form.fieldTypes || [],
              fieldLabels: form.fieldLabels || [],
              hasSubmit: Boolean(form.hasSubmit || form.hasSubmitControl),
              submitText: form.submitText || null,
              action: form.action || null,
              usable: Boolean(form.hasSubmit || form.hasSubmitControl)
            });
          }

          const evidenceRoutes = await discoverEvidenceRoutes({
            homepageHtml: html,
            finalUrl,
            crawlability,
            renderedRoutes: browserInspection.renderedInternalRoutes || []
          });

          const existingUrls = new Set(
            pages.map(page => {
              try { return normalizeUrl(page.url); } catch { return page.url; }
            })
          );

          for (let batchStart = 0; batchStart < evidenceRoutes.length; batchStart += EVIDENCE_ROUTE_CONCURRENCY) {
            const batch = evidenceRoutes.slice(
              batchStart,
              batchStart + EVIDENCE_ROUTE_CONCURRENCY
            );

            await Promise.all(batch.map(async candidate => {
              if (existingUrls.has(normalizeUrl(candidate.url))) return;

              try {
                const pageStarted = Date.now();
                const pageResponse = await fetchPublicUrl(
                  candidate.url,
                  {
                    headers: {
                      "User-Agent": USER_AGENT,
                      Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8"
                    }
                  },
                  ROUTE_HEALTH_FETCH_TIMEOUT,
                  2
                );

                const routeFinalUrl = pageResponse.url || candidate.url;
                if (!pageResponse.ok) return;

                const contentType = pageResponse.headers.get("content-type") || "";
                if (contentType && !/text\/html|application\/xhtml\+xml/i.test(contentType)) return;

                const pageHtml = await pageResponse.text();
                if (!pageHtml) return;

                const access = detectPageAccessIssue(pageHtml, pageResponse);
                if (access.limited) {
                  pages.push({
                    url: candidate.url,
                    path: getPathname(candidate.url),
                    type: "evidence-route",
                    scanned: false,
                    accessLimited: true,
                    accessIssue: access.reason
                  });
                  return;
                }

                const page = await analyzePage(
                  pageHtml,
                  routeFinalUrl,
                  pageResponse,
                  Date.now() - pageStarted
                );

                pages.push({
                  url: routeFinalUrl,
                  path: getPathname(routeFinalUrl),
                  type: "evidence-route",
                  anchorText: candidate.anchorText,
                  evidenceSource: candidate.source,
                  scanned: true,
                  ...page
                });

                existingUrls.add(normalizeUrl(routeFinalUrl));
              } catch {}
            }));
          }

          businessEvidence = aggregateBusinessEvidence(
            pages.filter(page => page.scanned && page.business)
          );

          // Merge browser-rendered evidence after the site-wide HTTP pass.
          for (const link of browserInspection.renderedContactLinks || []) {
            if (link.type === "phone") businessEvidence.phone.push({ url: link.href || finalUrl, clickable: true, source: "browser-rendered" });
            else if (link.type === "email") businessEvidence.email.push({ url: link.href || finalUrl, clickable: true, source: "browser-rendered" });
            else if (link.type === "whatsapp") businessEvidence.whatsapp.push({ url: link.href || finalUrl, clickable: true, source: "browser-rendered" });
            else if (link.type === "contact") businessEvidence.cta.push({ url: finalUrl, source: "browser-rendered" });
          }

          for (const form of browserInspection.renderedForms || []) {
            if (!form?.contactIntent) continue;
            businessEvidence.form.push({
              url: form.url || finalUrl,
              source: "browser-rendered",
              type: form.type || "contact",
              confidence: form.confidence || "medium",
              fields: Number(form.fields || form.inputCount || 0),
              fieldTypes: form.fieldTypes || [],
              fieldLabels: form.fieldLabels || [],
              hasSubmit: Boolean(form.hasSubmit || form.hasSubmitControl),
              submitText: form.submitText || null,
              action: form.action || null,
              usable: Boolean(form.hasSubmit || form.hasSubmitControl)
            });
          }
        }
      } catch (browserError) {
        console.warn(
          "Site-wide rendered business verification unavailable:",
          browserError?.message || browserError
        );
      }

      const dedupe = (items, keyFn) =>
        Array.from(new Map(items.map(item => [keyFn(item), item])).values());

      businessEvidence.phone = dedupe(businessEvidence.phone, item => JSON.stringify([item.url, item.clickable]));
      businessEvidence.email = dedupe(businessEvidence.email, item => JSON.stringify([item.url, item.clickable]));
      businessEvidence.whatsapp = dedupe(businessEvidence.whatsapp, item => JSON.stringify([item.url, item.clickable]));
      businessEvidence.form = dedupe(businessEvidence.form, item => JSON.stringify([item.url, item.action, item.type]));
      businessEvidence.location = dedupe(businessEvidence.location, item => item.url);
      businessEvidence.cta = dedupe(businessEvidence.cta, item => item.url);


      const businessChecks =
        buildBusinessChecks(
          businessEvidence,
          routeHealthSummary
        );

      /*
       * --------------------------------------------------
       * PAGE-LEVEL SCORES
       * --------------------------------------------------
       */

      const homepageSeoScore =
        calculateWeightedScore(
          homepage.seoChecks
        );

      const homepageAccessibilityScore =
        calculateWeightedScore(
          homepage.accessibilityChecks
        );

      const homepageTechnicalScore =
        calculateWeightedScore(
          homepage.technicalChecks
        );

      /*
       * --------------------------------------------------
       * PAGESPEED
       * --------------------------------------------------
       */

      pageSpeed.diagnostics =
        buildPerformanceDiagnostics(
          pageSpeed
        );

      const seoScore =
        pageSpeed.success
          ? Math.round(
              homepageSeoScore *
                0.4 +
                pageSpeed.scores
                  .seo *
                0.6
            )
          : homepageSeoScore;

      const accessibilityScore =
        pageSpeed.success
          ? Math.round(
              homepageAccessibilityScore *
                0.4 +
                pageSpeed.scores
                  .accessibility *
                0.6
            )
          : homepageAccessibilityScore;

      const performanceScore =
        pageSpeed.success
          ? pageSpeed.scores
              .performance
          : null;

      /*
       * --------------------------------------------------
       * MOBILE
       * --------------------------------------------------
       */

      const mobileScore =
        homepage.mobileHtmlScore;

      /*
       * --------------------------------------------------
       * TECHNICAL SCORE
       * --------------------------------------------------
       */

      /*
       * Route reliability is intentionally a 50% component of
       * the Technical score. Keep that contribution explicit in
       * the checks so the displayed score is explainable instead
       * of appearing to contradict the five homepage checks.
       */
      const scoreableRouteCount =
        routeHealthSummary.routes.filter(
          route =>
            route?.status === "working" ||
            route?.status === "broken" ||
            route?.status === "unreachable"
        ).length;

      homepage.technicalChecks.push(
        finding(
          "Route reliability",
          routeReliabilityScore === null
            ? `Fewer than three scoreable internal routes were available (${scoreableRouteCount} found), so route reliability was not included in the Technical score.`
            : `Route reliability is ${routeReliabilityScore}/100 and contributes 50% of the Technical score. ${routeReliabilityScore < 100 ? "Failed or unreachable internal routes were found." : "No failed or unreachable scoreable internal routes were found."}`,
          routeReliabilityScore === null
            ? "info"
            : routeReliabilityScore === 100
              ? "pass"
              : "warning",
          0,
          routeReliabilityScore === null
            ? "info"
            : "medium"
        )
      );

      const technicalScore =
        routeReliabilityScore === null
          ? homepageTechnicalScore
          : Math.round(
              homepageTechnicalScore * 0.5 +
              routeReliabilityScore * 0.5
            );

      /*
       * --------------------------------------------------
       * BUSINESS SCORE
       * --------------------------------------------------
       */

      const businessScore =
        calculateWeightedScore(
          businessChecks
        );

      /*
       * --------------------------------------------------
       * OVERALL
       * --------------------------------------------------
       */

      let overall;

      if (
        performanceScore !==
        null
      ) {
        overall =
          Math.round(
            seoScore *
              0.25 +
              performanceScore *
              0.20 +
              accessibilityScore *
              0.10 +
              technicalScore *
              0.15 +
              businessScore *
              0.30
          );
      } else {
        overall =
          Math.round(
            seoScore *
              0.30 +
              accessibilityScore *
              0.10 +
              technicalScore *
              0.20 +
              businessScore *
              0.40
          );
      }

      /*
       * --------------------------------------------------
       * PRIORITY ISSUES
       * --------------------------------------------------
       *
       * IMPORTANT:
       *
       * We use homepage SEO/accessibility/technical
       * issues, but website-wide business checks.
       *
       * We do NOT blindly dump every warning from
       * every crawled page into the top-level report.
       *
       * This prevents the report from becoming enormous.
       */

      const topLevelChecks = [
        ...homepage.seoChecks,
        ...homepage.accessibilityChecks,
        ...homepage.mobileChecks,
        ...homepage.technicalChecks,
        ...homepage.security.checks,
        ...businessChecks
      ];

      const routeIssues = [];

      if (
        routeHealthSummary.failed >
        0
      ) {
        routeIssues.push({
          id:
            "website-route-reliability",

          category:
            "Technical",

          title:
            "Website reliability issue",

          description:
            "One or more discovered internal website routes require review when requested directly. Failed routes may indicate a direct-navigation or refresh routing issue. Redirected routes are reported separately because a redirect that reaches HTTP 200 is not automatically a broken route. The affected routes and response evidence are included in the detailed report.",

          status:
            "warning",

          severity:
            "medium"
        });
      }

      if (
        routeHealthSummary.redirected >
        0
      ) {
        routeIssues.push({
          id:
            "website-internal-redirects",

          category:
            "Technical",

          title:
            "Internal route redirects detected",

          description:
            "One or more discovered internal website routes redirect to another URL when requested directly. Redirects may be intentional, but unnecessary internal redirects can add an extra request and should be reviewed.",

          status:
            "warning",

          severity:
            "low"
        });
      }

      const issues =
        [
          ...topLevelChecks,
          ...routeIssues
        ]
          .filter(
            check =>
              check.status ===
                "fail" ||
              check.status ===
                "warning"
          )
          .sort(
            (a, b) => {
              const priority = {
                high: 3,
                medium: 2,
                low: 1,
                info: 0
              };

              return (
                (
                  priority[
                    b.severity
                  ] || 0
                ) -
                (
                  priority[
                    a.severity
                  ] || 0
                )
              );
            }
          )
          .slice(
            0,
            12
          );

      const recommendations =
        issues
          .map(
            issue =>
              buildRecommendation(
                issue
              )
          )
          .filter(
            Boolean
          );

      /*
       * --------------------------------------------------
       * PAGE SUMMARY
       * --------------------------------------------------
       */

      const pageSummary =
        pages.map(
          page => ({
            url:
              page.url,

            path:
              page.path,

            type:
              page.type,

            score:
              page.score,

            scanned:
              page.scanned,

            title:
              page.title ||
              null,

            h1Count:
              page.h1s
                ? page.h1s.length
                : null,

            business:
              page.business
                ? {
                    phone:
                      page.business
                        .phone
                        .found,

                    email:
                      page.business
                        .email
                        .found,

                    whatsapp:
                      page.business
                        .whatsapp
                        .found,

                    form:
                      page.business
                        .form
                        .usable,

                    location:
                      page.business
                        .location
                        .found,

                    cta:
                      page.business
                        .cta
                        .found
                  }
                : null
          })
        );

        const keyProblems =
  issues
    .map(issue =>
      issue &&
      (
        issue.title ||
        issue.name ||
        "Website issue"
      )
    )
    .filter(Boolean)
    .join("; ");

const potentialServices =
  [
    ...new Set(
      recommendations
        .map(
          recommendation =>
            recommendation &&
            recommendation.service
        )
        .filter(Boolean)
    )
  ]
  .join("; ");

const severityRank = {
  high: 3,
  medium: 2,
  low: 1,
  info: 0
};

const highestSeverity =
  issues.reduce(
    (highest, issue) => {
      const severity =
        issue &&
        issue.severity
          ? issue.severity
          : "info";

      return (
        (severityRank[severity] || 0) >
        (severityRank[highest] || 0)
          ? severity
          : highest
      );
    },
    "info"
  );

const priority =
  highestSeverity === "high"
    ? "High"
    : highestSeverity === "medium"
      ? "Medium"
      : highestSeverity === "low"
        ? "Low"
        : "Low";

const opportunity =
  potentialServices
    ? `Potential ${potentialServices.toLowerCase()} opportunity`
    : "Website improvement opportunity identified";

      /*
       * --------------------------------------------------
       * SAVE PROSPECT
       * --------------------------------------------------
       *
       * Prospect storage is auxiliary.
       * A database failure must never break a scan.
       */

      let prospectSaved = false;
      let historyId = null;
      let archiveToken = null;

      const prospectSaveStarted =
        Date.now();

      // Reject parked, suspended and non-business destinations before saving
      // either prospects or scan_history. The automation wrapper repeats this
      // check as a second independent barrier.
      if (!isAllowedScannedDestination({
        finalUrl,
        metadata: { title: homepage.title },
        businessEvidence: {
          companyName: businessEvidence?.companyName || null
        }
      }, targetUrl.href)) {
        return res.status(422).json({
          success: false,
          failureCode: "SAFETY_REJECTED",
          error: "The scanned destination is a parked, suspended or excluded non-business page.",
          url: targetUrl.href,
          finalUrl,
          statusCode: response.status
        });
      }

      try {
        const prospectResult =
          await saveProspect({
            success: true,
            scannerVersion: "3.2",
            scannedAt: new Date().toISOString(),
            url: targetUrl.href,
            finalUrl,
            responseTime,
            statusCode: response.status,
            businessEvidence,
            browserInspection: browserInspection
              ? {
                  attempted: true,
                  available: Boolean(browserInspection.available),
                  durationMs: browserInspection.durationMs || null,
                  renderedContactLinks: browserInspection.renderedContactLinks || [],
                  renderedForms: browserInspection.renderedForms || [],
                  formEmbedFailures: browserInspection.formEmbedFailures || [],
                  unavailableReason: browserInspection.unavailableReason || null
                }
              : { attempted: false, available: false },
            crawlability,
            technologies,
            linkHealth: homepage.linkHealth || linkHealth,
            routeHealth: routeHealthSummary,
            counts: {
              images: homepage.images,
              imagesWithoutAlt: homepage.imagesWithoutAlt,
              links: homepage.links,
              scripts: homepage.scripts,
              stylesheets: homepage.stylesheets,
              h1: homepage.h1s.length,
              h2: homepage.h2s.length
            },
            pageSpeed: {
              available: pageSpeed.success,
              error: pageSpeed.error || null,
              scores: pageSpeed.success ? pageSpeed.scores : null,
              vitals: pageSpeed.success ? pageSpeed.vitals : null,
              diagnostics: pageSpeed.success ? pageSpeed.diagnostics : []
            },
            checks: {
              seo: homepage.seoChecks,
              accessibility: homepage.accessibilityChecks,
              technical: homepage.technicalChecks,
              business: businessChecks,
              mobile: homepage.mobileChecks,
              security: homepage.security.checks
            },
            issues,
            recommendations,
            metadata: {
              title: homepage.title,
              description: homepage.description,
              viewport: homepage.viewport,
              canonical: homepage.canonical,
              language: homepage.language,
              h1s: homepage.h1s,
              h2s: homepage.h2s,
              structuredData: homepage.structuredData
            },
            keyProblems,
            opportunity,
            priority,
            potentialServices,
            scores: {
              overall,
              seo: seoScore,
              performance: performanceScore,
              mobile: mobileScore,
              accessibility: accessibilityScore,
              technical: technicalScore,
              business: businessScore,
              security: homepage.security.score
            }
          });

        prospectSaved =
          prospectResult.saved === true;

        historyId =
          prospectResult.historyId ?? null;

        archiveToken =
          prospectResult.archiveToken ?? null;
      } catch (prospectError) {
        console.error(
          "Prospect database save failed:",
          prospectError
        );
      }

      debugTiming(
        `Prospect save complete — saved=${prospectSaved}`,
        prospectSaveStarted
      );

      /*
       * --------------------------------------------------
       * RESPONSE
       * --------------------------------------------------
       */

      debugTiming(
        "Final response ready",
        started
      );

      return res.status(
        200
      ).json({
        success:
          true,

        prospectSaved,

        historyId,

        archiveToken,

        scannerVersion:
         "3.2",

        scannedAt:
          new Date().toISOString(),

        url:
          targetUrl.href,

        finalUrl,

        responseTime,

        statusCode:
          response.status,

          pageAccess: {
            limited:
              pageAccess.limited,

            status:
              pageAccess.status,

            challengeDetected:
              pageAccess.challengeDetected,

            reason:
              pageAccess.reason
          },

        /*
         * CRAWL INFORMATION
         */

        crawl: {
          enabled:
            true,

          maxAdditionalPages:
            MAX_CRAWL_PAGES,

          pagesScanned:
            analyzedPages.length,

          totalPagesDiscovered:
            candidates.length,

          pages: pageSummary
        },

        /*
         * WEBSITE-WIDE BUSINESS EVIDENCE
         */

        businessEvidence,

        browserInspection: browserInspection
          ? {
              attempted: true,
              available: Boolean(browserInspection.available),
              durationMs: browserInspection.durationMs || null,
              renderedContactLinks: browserInspection.renderedContactLinks || [],
              renderedForms: browserInspection.renderedForms || [],
              formEmbedFailures: browserInspection.formEmbedFailures || [],
              unavailableReason: browserInspection.unavailableReason || null
            }
          : { attempted: false, available: false },

        crawlability,
        technologies,

        evidenceSummary: {
          keyProblems,
          potentialServices,
          highestSeverity,
          routeFailures: routeHealthSummary.failed,
          routeRedirects: routeHealthSummary.redirected
        },

        /*
         * LINK HEALTH
         *
         * Homepage links remain available in the
         * existing format for compatibility.
         */

        linkHealth:
          homepage.linkHealth ||
          linkHealth,

        linkResults:
          homepage.linkResults,

        routeHealth:
          routeHealthSummary,

        pageSize:
          Buffer.byteLength(
            html,
            "utf8"
          ),

        counts: {
          images:
            homepage.images,

          imagesWithoutAlt:
            homepage.imagesWithoutAlt,

          links:
            homepage.links,

          scripts:
            homepage.scripts,

          stylesheets:
            homepage.stylesheets,

          h1:
            homepage.h1s.length,

          h2:
            homepage.h2s.length
        },

        /*
         * SCORES
         */

        scores: {
          overall,
          seo: seoScore,
          performance: performanceScore,
          mobile: mobileScore,
          accessibility: accessibilityScore,
          technical: technicalScore,
          business: businessScore,
          security: homepage.security.score,
          routeReliability: routeReliabilityScore
      },
        /*
         * PAGESPEED
         */

        pageSpeed: {
          available:
            pageSpeed.success,

          error:
            pageSpeed.error ||
            null,

          scores:
            pageSpeed.success
              ? pageSpeed.scores
              : null,

          vitals:
            pageSpeed.success
              ? pageSpeed.vitals
              : null,

          diagnostics:
            pageSpeed.success
              ? pageSpeed.diagnostics
              : []
        },

        /*
         * CHECKS
         *
         * Preserve existing structure.
         */

        checks: {
          seo: homepage.seoChecks,
          accessibility: homepage.accessibilityChecks,
          technical: homepage.technicalChecks,
          business: businessChecks,
          mobile: homepage.mobileChecks,
          security: homepage.security.checks
        },

        /*
         * PAGE DETAILS
         *
         * New V3 data.
         */

        pages:
          analyzedPages.map(
            page => ({
              url:
                page.url,

              path:
                getPathname(
                  page.url
                ),

              title:
                page.title,

              description:
                page.description,

              canonical:
                page.canonical,

              h1s:
                page.h1s,

              h2s:
                page.h2s,

              business:
                page.business,

              scores: {
                seo:
                  calculateWeightedScore(
                    page.seoChecks
                  ),

                accessibility:
                  calculateWeightedScore(
                    page.accessibilityChecks
                  ),

                technical:
                  calculateWeightedScore(
                    page.technicalChecks
                  ),

                mobile:
                  page.mobileHtmlScore
              }
            })
          ),

        issues,

        recommendations,

        /*
         * HOMEPAGE METADATA
         *
         * Existing PDF/frontend compatibility.
         */

        metadata: {
          title:
            homepage.title,

          description:
            homepage.description,

          viewport:
            homepage.viewport,

          canonical:
            homepage.canonical,

          language:
            homepage.language,

          h1s:
            homepage.h1s,

          h2s:
            homepage.h2s,

          structuredData:
            homepage.structuredData
        }
      });
    } catch (error) {
      console.error(
        "Scanner V3 error:",
        {
          stage: scanStage,
          name: error?.name || "Error",
          message: error?.message || "Unknown error",
          stack: error?.stack || null
        }
      );

      return res.status(
        500
      ).json({
        success:
          false,

        error:
          error.name ===
          "AbortError"
            ? "The website took too long to respond."
            : "We could not scan this website. It may be unavailable or blocking automated requests."
      });
    }
    });
  };
module.exports.isPublicHostname = isPublicHostname;
module.exports.isPrivateOrReservedIp = isPrivateOrReservedIp;
module.exports.createPinnedLookup = createPinnedLookup;
module.exports.fetchPinnedWithTimeout = fetchPinnedWithTimeout;
module.exports.areResolvedAddressesPublic = areResolvedAddressesPublic;
module.exports.stripIpBrackets = stripIpBrackets;

module.exports.extractContactValues = extractContactValues;

module.exports.getScanRemainingMs = getScanRemainingMs;
module.exports.resolveScanDeadline = resolveScanDeadline;
module.exports.isOptionalPageSpeedTimeout = isOptionalPageSpeedTimeout;
