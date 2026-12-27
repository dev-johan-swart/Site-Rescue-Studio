const dns = require("node:dns").promises;
const { normalizeWebsite } = require("../../lib/discoveryUrl");
const { qualifyDiscoveryCandidate } = require("../../lib/discoveryCandidateQualification");
const { shouldContinueDiscoveryPreparation, isDiscoveryPreparationReady } = require("../../lib/discoveryPreparationReadiness");

async function filterDiscoveryDnsCandidates(candidates, options = {}) {
  const resolve4 = options.resolve4 || dns.resolve4.bind(dns);
  const resolve6 = options.resolve6 || dns.resolve6.bind(dns);
  const timeoutMs = Math.max(250, Math.min(Number(options.timeoutMs) || 2500, 5000));
  const concurrency = Math.max(1, Math.min(Math.floor(Number(options.concurrency) || 4), 6));
  const diagnostics = { examined: 0, rejectedNoAddress: 0, deferredTransient: 0, rejectedCandidates: [], deferredCandidates: [] };
  const input = Array.isArray(candidates) ? candidates : [];
  const results = new Array(input.length);
  let nextIndex = 0;

  const checkCandidate = async candidate => {
    if (!candidate?.website) return candidate;
    let hostname;
    try {
      hostname = new URL(String(candidate.website || "")).hostname.toLowerCase();
    } catch {
      // URL syntax is already validated upstream. Do not discard a record here
      // if its shape is unexpectedly different; preserve it for normal checks.
      return candidate;
    }
    const resolveFamily = async resolver => {
      try {
        return await resolver(hostname);
      } catch (error) {
        const code = String(error?.code || "").toUpperCase();
        if (code === "ENODATA" || code === "ENOTFOUND") return [];
        throw error;
      }
    };

    let timer;
    try {
      const families = await Promise.race([
        Promise.all([resolveFamily(resolve4), resolveFamily(resolve6)]),
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            const error = new Error("Discovery DNS preflight timed out.");
            error.code = "DNS_PREFLIGHT_TIMEOUT";
            reject(error);
          }, timeoutMs);
        })
      ]).finally(() => clearTimeout(timer));
      diagnostics.examined++;
      if (!families.some(addresses => Array.isArray(addresses) && addresses.length > 0)) {
        diagnostics.rejectedNoAddress++;
        if (diagnostics.rejectedCandidates.length < 20) {
          diagnostics.rejectedCandidates.push({
            website: String(candidate.website || ""),
            hostname,
            provider: candidate.provider || null,
            name: candidate.name || null,
            reason: "no_public_dns_address"
          });
        }
        return null;
      }
      return candidate;
    } catch (error) {
      // Fail open on temporary resolver errors/timeouts. The scanner retains
      // its existing bounded DNS validation and retry classification.
      diagnostics.deferredTransient++;
      if (diagnostics.deferredCandidates.length < 20) {
        diagnostics.deferredCandidates.push({
          website: String(candidate.website || ""),
          hostname,
          provider: candidate.provider || null,
          name: candidate.name || null,
          reason: String(error?.code || "temporary_dns_error")
        });
      }
      // A transient DNS failure is not evidence that a website is reachable.
      // Defer it from eligible supply until a later bounded retry succeeds.
      return null;
    }
  };

  const workers = Array.from({ length: Math.min(concurrency, input.length) }, async () => {
    while (true) {
      const index = nextIndex++;
      if (index >= input.length) return;
      results[index] = await checkCandidate(input[index]);
    }
  });
  await Promise.all(workers);
  return { candidates: results.filter(candidate => candidate !== null), diagnostics };
}



async function processDiscoveryVerificationBatch(sql, cycleDate, dependencies, state = {}) {
  const maxPerInvocation = Math.max(1, Math.min(Number(state.maxPerInvocation) || 12, 12));
  state.used = Number(state.used || 0);
  const remaining = Math.max(0, maxPerInvocation - state.used);
  if (!remaining) return { claimed: 0, verified: 0, manualReview: 0, deferred: 0, pending: 0, rejected: 0, requestCount: state.used };
  // Check the durable daily HTTP allowance before claiming records. When the
  // day is exhausted, leave pending work untouched for the next SAST day.
  state.dailyUsed = Math.max(
    Number(state.dailyUsed || 0),
    Number(await dependencies.getDailyRequestCount(sql, cycleDate) || 0)
  );
  const dailyRemaining = Math.max(0, 120 - state.dailyUsed);
  if (!dailyRemaining) {
    return { claimed: 0, verified: 0, manualReview: 0, deferred: 0, pending: 0, rejected: 0, requestCount: state.used, dailyBudgetExhausted: true };
  }
  const claimed = await dependencies.claimPendingDiscoveryVerifications(sql, Math.min(remaining, dailyRemaining));
  const summary = { claimed: claimed.length, verified: 0, manualReview: 0, deferred: 0, pending: 0, rejected: 0, requestCount: state.used, results: [] };
  for (let index = 0; index < claimed.length; index++) {
    const item = claimed[index];
    if (state.dailyUsed >= 120) {
      for (const pendingItem of claimed.slice(index)) {
        await dependencies.updateDiscoveryVerification(sql, pendingItem.website_normalized, {
          status: "pending", reason: "daily_verification_budget_exhausted", evidence: {}
        });
        summary.pending++;
      }
      break;
    }
    const candidate = await dependencies.getDiscoveryVerificationCandidate(sql, item.website_normalized);
    if (!candidate) {
      const result = { status: "rejected", reason: "backlog_candidate_missing", evidence: {} };
      await dependencies.updateDiscoveryVerification(sql, item.website_normalized, result);
      summary.rejected++;
      continue;
    }
    let result = await dependencies.verifyHomepageCandidate(candidate, {
      reserveRequest: async () => {
        if (state.used >= maxPerInvocation) {
          return { reserved: false, reason: "invocation_verification_budget_exhausted" };
        }
        if (state.dailyUsed >= 120) {
          return { reserved: false, reason: "daily_verification_budget_exhausted" };
        }
        const reserved = await dependencies.reserveDiscoveryVerificationRequest(sql, cycleDate, 120);
        if (reserved) {
          state.used++;
          state.dailyUsed++;
          return true;
        }
        return { reserved: false, reason: "daily_verification_budget_exhausted" };
      }
    });
    if (result.status === "deferred" && (
      result.reason === "invocation_verification_budget_exhausted" ||
      result.reason === "daily_verification_budget_exhausted"
    )) {
      result = { ...result, status: "pending" };
    } else if (result.status === "deferred" && Number(item.attempt_count || 0) >= 3) {
      result = { ...result, status: "manual_review", reason: "verification_retry_limit_reached" };
    }
    await dependencies.updateDiscoveryVerification(sql, item.website_normalized, result);
    if (result.status === "verified") summary.verified++;
    else if (result.status === "manual_review") summary.manualReview++;
    else if (result.status === "deferred") summary.deferred++;
    else if (result.status === "pending") summary.pending++;
    else summary.rejected++;
    summary.results.push({ website: candidate.website, status: result.status, reason: result.reason });
    if (result.reason === "daily_verification_budget_exhausted") {
      for (const pendingItem of claimed.slice(index + 1)) {
        await dependencies.updateDiscoveryVerification(sql, pendingItem.website_normalized, {
          status: "pending", reason: "daily_verification_budget_exhausted", evidence: {}
        });
        summary.pending++;
      }
      break;
    }
  }
  summary.requestCount = state.used;
  return summary;
}

function normalizeProviderDayKey(value) {
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    return value.toISOString().slice(0, 10);
  }
  const raw = String(value || "").trim();
  if (raw.length >= 10 && raw[4] === "-" && raw[7] === "-") return raw.slice(0, 10);
  const parsed = new Date(raw);
  return Number.isNaN(parsed.getTime()) ? raw.slice(0, 10) : parsed.toISOString().slice(0, 10);
}


const { isAllowedScannedDestination } = require("../../lib/scannedDestination");

let dep0169TraceAttached = false;

function attachDep0169Trace() {
  if (dep0169TraceAttached) return;
  dep0169TraceAttached = true;
  process.on("warning", warning => {
    if (warning?.code === "DEP0169") {
      console.warn("DEP0169 source trace:", warning.stack || warning.message);
    }
  });
}

function authorised(req) {
  const expected = process.env.CRON_SECRET;
  const supplied = req.headers?.authorization || "";
  return Boolean(expected && supplied === `Bearer ${expected}`);
}

module.exports = async function handler(req, res) {
  attachDep0169Trace();
  let qualifyProspect;
  let discoverWithProviders;
  let getDiscoveryStage;
  let nextEnabledDiscoveryStageId;
  let providerQueries;
  let getSql;
  let ensureAutomationSchema;
  let claimNextQueueItem;
  let getQueueDepth;
  let getFreshQueueDepth;
  let getDailyScannedCount;
  let getDailyQualifiedDiscoveryCount;
  let recoverStaleAutomationRuns;
  let claimNextDailyRun;
  let getDiscoveryStageState;
  let setDiscoveryStageState;
  let getDiscoveryProviderPageState;
  let getDiscoveryProviderState;
  let recordDiscoveryProviderPageResult;
  let filterFreshDiscoveryCandidates;
  let addDiscoveryBacklogCandidates;
  let promoteFreshBacklogToQueue;
  let reserveDiscoveryProvider;
  let reserveDiscoveryHttpRequest;
  let getDailyDiscoveryHttpRequestCount;
  let recordDiscoveryProviderSuccess;
  let recordDiscoveryProviderFailure;
  let completeQueueItem;
  let failQueueItem;
  let isPermanentScanFailure;
  let addShortlistItem;
  let addDueFollowUps;
  let finishRun;
  let recoverStaleQueueItems;
  let markExhaustedFailures;
  let saveDiscoveryMetadataToProspect;
  let recordDiscoveryPreparationRun;
  let getLatestStrictDiscoveryPreparationRun;
  let MIN_OPERATIONAL_SCAN_QUEUE_DEPTH;
  let isOperationalScanQueueReady;
  let claimPendingDiscoveryVerifications;
  let getDiscoveryVerificationCandidate;
  let reserveDiscoveryVerificationRequest;
  let updateDiscoveryVerification;
  let getDailyDiscoveryVerificationRequestCount;

  try {
    ({ qualifyProspect } = require("../../lib/prospectQualification"));
    ({
      discoverWithProviders,
      getDiscoveryStage,
      nextEnabledDiscoveryStageId,
      providerQueries,
      preparationProviderOrderForStage,
      preparationProviderStartOffset
    } = require("../../lib/discoveryProviders"));
    ({
      getSql,
      ensureAutomationSchema,
      claimNextQueueItem,
      getQueueDepth,
      getFreshQueueDepth,
      getDailyScannedCount,
      getDailyQualifiedDiscoveryCount,
      recoverStaleAutomationRuns,
      claimNextDailyRun,
      getDiscoveryStageState,
      setDiscoveryStageState,
      getDiscoveryProviderPageState,
      getDiscoveryProviderState,
      recordDiscoveryProviderPageResult,
      filterFreshDiscoveryCandidates,
      addDiscoveryBacklogCandidates,
      promoteFreshBacklogToQueue,
      reserveDiscoveryProvider,
      reserveDiscoveryHttpRequest,
      getDailyDiscoveryHttpRequestCount,
      recordDiscoveryProviderSuccess,
      recordDiscoveryProviderFailure,
      completeQueueItem,
      failQueueItem,
      isPermanentScanFailure,
      addShortlistItem,
      addDueFollowUps,
      finishRun,
      recoverStaleQueueItems,
      markExhaustedFailures,
      saveDiscoveryMetadataToProspect,
      recordDiscoveryPreparationRun,
      getLatestStrictDiscoveryPreparationRun,
      MIN_OPERATIONAL_SCAN_QUEUE_DEPTH,
      isOperationalScanQueueReady,
      claimPendingDiscoveryVerifications,
      getDiscoveryVerificationCandidate,
      reserveDiscoveryVerificationRequest,
      updateDiscoveryVerification,
      getDailyDiscoveryVerificationRequestCount
    } = require("../../lib/automationStore"));
  } catch (error) {
    const message = String(error?.message || error);
    console.error("Automation module initialization failed.", {
      message,
      stack: error?.stack || null
    });
    return res.status(200).json({
      success: false,
      fatalStage: "module_initialization",
      error: message,
      stack: error?.stack || null
    });
  }

  const requestMode = String(req.query?.mode || "").toLowerCase();
  const isTargetPreviewBranch =
    process.env.VERCEL_ENV === "preview" &&
    process.env.VERCEL_GIT_COMMIT_REF === "fix/discovery-supply-readiness-110-v2" &&
    Boolean(process.env.VERCEL_GIT_COMMIT_SHA);
  // Preview deployments are protected by Vercel Authentication. Permit
  // read-only diagnostics, strict staging preparation, and an explicitly
  // named staging-only worker batch on this one feature branch. Production
  // and every other branch still require the cron bearer secret.
  const protectedPreviewOperation =
    isTargetPreviewBranch &&
    (requestMode === "diagnostics" ||
      requestMode === "verify" ||
      requestMode === "stage-worker" ||
      (requestMode === "prepare" && String(req.query?.strict || "").toLowerCase() === "true"));
  if (!authorised(req) && !protectedPreviewOperation) {
    console.warn("Automation cron rejected.", {
      method: req.method,
      userAgent: req.headers?.["user-agent"] || null
    });
    return res.status(401).json({ success: false, error: "Unauthorized." });
  }

  const sql = getSql();
  const { verifyHomepageCandidate } = require("../../lib/discoveryHomepageVerification");

  // Read-only, authenticated target verification. This deliberately returns
  // only the database hostname/name and deployment commit, never credentials.
  // It exits before schema setup, stale recovery, provider budgets or writes.
  if (String(req.query?.mode || "").toLowerCase() === "diagnostics") {
    try {
      const databaseUrl = new URL(process.env.DATABASE_URL || "");
      const connectedRows = await sql`SELECT current_database() AS database_name`;
      return res.status(200).json({
        success: true,
        diagnosticsOnly: true,
        databaseHost: databaseUrl.hostname.toLowerCase(),
        configuredDatabaseName: decodeURIComponent(databaseUrl.pathname.startsWith("/") ? databaseUrl.pathname.slice(1) : databaseUrl.pathname),
        connectedDatabaseName: connectedRows[0]?.database_name || null,
        deploymentCommit: process.env.VERCEL_GIT_COMMIT_SHA || null,
        vercelRegion: process.env.VERCEL_REGION || null
      });
    } catch (error) {
      return res.status(200).json({
        success: false,
        diagnosticsOnly: true,
        error: String(error?.message || error)
      });
    }
  }

  const runtimeDiagnostics = {
    nodeVersion: process.version,
    vercelRegion: process.env.VERCEL_REGION || null,
    neonRoundTripMs: null
  };
  const dbPingStartedAt = Date.now();
  try {
    await sql`SELECT 1 AS health_check`;
    runtimeDiagnostics.neonRoundTripMs = Date.now() - dbPingStartedAt;
    console.info("Automation runtime diagnostics.", runtimeDiagnostics);
  } catch (error) {
    console.warn("Automation Neon round-trip diagnostic failed.", {
      nodeVersion: runtimeDiagnostics.nodeVersion,
      vercelRegion: runtimeDiagnostics.vercelRegion,
      message: String(error?.message || error)
    });
  }
  try {
    await ensureAutomationSchema(sql);
  } catch (error) {
    const message = String(error?.message || error);
    console.error("Automation schema initialization failed.", { message, stack: error?.stack || null });
    return res.status(200).json({
      success: false,
      fatalStage: "schema_initialization",
      error: message
    });
  }

  // Production must finish its daily cycle before the morning reporting window.
  // GitHub schedules are best-effort, so this is enforced at the production
  // endpoint rather than relying on scheduler timing alone.
  const cutoffParts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Africa/Johannesburg",
    year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit",
    minute: "2-digit", hourCycle: "h23"
  }).formatToParts(new Date()).reduce((acc, part) => {
    if (part.type !== "literal") acc[part.type] = part.value;
    return acc;
  }, {});
  const cutoffHour = Number(cutoffParts.hour || 0);
  const cutoffMinute = Number(cutoffParts.minute || 0);
  const isPreparation = requestMode === "prepare";
  const isVerification = requestMode === "verify";
  const isIsolatedPreviewWorker = isTargetPreviewBranch && requestMode === "stage-worker";
  if (!isPreparation && !isVerification && !isIsolatedPreviewWorker && (cutoffHour > 7 || (cutoffHour === 7 && cutoffMinute >= 30))) {
    return res.status(200).json({
      success: true,
      productionWindowClosed: true,
      reason: "Daily production window closed at 07:30 SAST.",
      dailyTarget: 50
    });
  }

  // Each worker invocation claims the next unfinished 5-site batch atomically.
  // External scheduling supplies repeated opportunities; the database remains
  // the source of truth for which batch is actually allowed to run.
  const localParts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Africa/Johannesburg",
    year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23"
  }).formatToParts(new Date()).reduce((acc, part) => {
    if (part.type !== "literal") acc[part.type] = part.value;
    return acc;
  }, {});
  const localHour = Number(localParts.hour || 0);
  const localDate = `${localParts.year}-${localParts.month}-${localParts.day}`;
  // A production cycle belongs to the SAST calendar day on which it starts.
  // Midnight SAST begins the new production day; 07:30 SAST is the reporting cutoff.
  const cycleDate = localDate;
  if (isVerification) {
    try {
      const verificationInvocation = { used: 0, maxPerInvocation: 12 };
      const verificationBatch = await processDiscoveryVerificationBatch(sql, cycleDate, {
        claimPendingDiscoveryVerifications,
        getDiscoveryVerificationCandidate,
        reserveDiscoveryVerificationRequest,
        updateDiscoveryVerification,
        verifyHomepageCandidate,
        getDailyRequestCount: getDailyDiscoveryVerificationRequestCount
      }, verificationInvocation);
      return res.status(200).json({
        success: true,
        verificationOnly: true,
        cycleDate,
        verificationBatch,
        dailyVerificationHttpRequestCount: await getDailyDiscoveryVerificationRequestCount(sql, cycleDate),
        queueDepth: await getFreshQueueDepth(sql),
        dailyQualifiedProspects: await getDailyQualifiedDiscoveryCount(sql, cycleDate),
        requestLimitPerInvocation: 12,
        requestLimitPerSastDay: 120
      });
    } catch (error) {
      return res.status(200).json({
        success: false,
        verificationOnly: true,
        cycleDate,
        error: String(error?.message || error)
      });
    }
  }
  try {
    await recoverStaleQueueItems(sql);
    await recoverStaleAutomationRuns(sql);
  } catch (error) {
    const message = String(error?.message || error);
    console.error("Automation stale-run recovery failed.", { message, stack: error?.stack || null });
    return res.status(200).json({ success: false, fatalStage: "stale_run_recovery", error: message });
  }

  // Preparation runs build the fresh reserve before the first scan window without consuming a scan batch.
  if (isPreparation) {
    try {
    const LOCAL_PROSPECT_RESERVE = require("../../data/prospect-reserve.json");
    const target = 110;
    const dailyLimit = Math.max(1, Math.min(Number(process.env.AUTOMATION_DISCOVERY_DAILY_LIMIT || 12), 12));
    const preparationProviderDailyLimits = {
      overture: dailyLimit,
      pretoriaeast: dailyLimit,
      ccbc: dailyLimit,
      openstreetmap: dailyLimit,
      hotfrog: Math.min(Number(process.env.AUTOMATION_HOTFROG_DAILY_LIMIT || 4), 4),
      opendi: Math.min(Number(process.env.AUTOMATION_OPENDI_DAILY_LIMIT || 4), 4),
      pretoriahub: Math.min(Number(process.env.AUTOMATION_PRETORIAHUB_DAILY_LIMIT || 4), 4),
      mycityinfo: Math.min(Number(process.env.AUTOMATION_MYCITYINFO_DAILY_LIMIT || 4), 4),
      foursquare: 0,
      websdocs: Math.min(Number(process.env.AUTOMATION_WEBS_DOCS_DAILY_LIMIT || 8), 8)
    };
    const preparationProviderMonthlyLimits = {
      hotfrog: 100,
      opendi: 100,
      pretoriahub: 100,
      mycityinfo: 100
    };
    const maxAttempts = 3;
    const maxPreparationMs = 180000;
    const startedAt = Date.now();
    const verificationInvocation = { used: 0, maxPerInvocation: 12 };
    let queueDepth = await getFreshQueueDepth(sql);
    const initialVerification = await processDiscoveryVerificationBatch(sql, cycleDate, {
      claimPendingDiscoveryVerifications, getDiscoveryVerificationCandidate,
      reserveDiscoveryVerificationRequest, updateDiscoveryVerification, verifyHomepageCandidate,
      getDailyRequestCount: getDailyDiscoveryVerificationRequestCount
    }, verificationInvocation);
    queueDepth = await getFreshQueueDepth(sql);
    const queueDepthBeforePreparation = queueDepth;
    const attempts = [];
    const dailyQualifiedTarget = 60;
    let dailyQualifiedProspects = await getDailyQualifiedDiscoveryCount(sql, cycleDate);
    // Resume from the durable stage cursor. Keep the local-first sequence on
    // first use, but do not restart there on every preparation invocation.
    let stageId = await getDiscoveryStageState(sql);
    if (!["pretoria_centurion", "gauteng", "south_africa"].includes(stageId)) {
      stageId = "pretoria_centurion";
      await setDiscoveryStageState(sql, stageId);
    }

    // Seed the durable local reserve first. This is independent of live
    // discovery providers and uses the same dedupe/backlog path as all other
    // discovery candidates.
    const reserveCandidates = (Array.isArray(LOCAL_PROSPECT_RESERVE) ? LOCAL_PROSPECT_RESERVE : [])
      .map(website => ({ website, name: null, city: null, category: "local_reserve" }))
      .filter(candidate => candidate.website);

    if (reserveCandidates.length && queueDepth < target) {
      try {
        const localDiagnostics = await addDiscoveryBacklogCandidates(
          sql,
          reserveCandidates,
          "local_reserve",
          "local_reserve",
          true
        );
        // Local reserve entries are seed URLs without the business identity
        // and locality evidence required for a qualified fresh prospect. Keep
        // them in the audit backlog, but never promote them into the scan queue.
        const promoted = [];
        queueDepth = await getFreshQueueDepth(sql);
        attempts.push({
          source: "local_reserve",
          candidateCount: reserveCandidates.length,
          queueDepth,
          backlogDiagnostics: localDiagnostics,
          newlyQueued: promoted.length,
          status: "success"
        });
      } catch (error) {
        const message = String(error?.message || error);
        attempts.push({
          source: "local_reserve",
          candidateCount: reserveCandidates.length,
          queueDepth,
          status: "failed",
          error: message
        });
        console.error("Discovery preparation local reserve failed.", {
          message,
          stack: error?.stack || null
        });
      }
    }
    for (
      let attemptNumber = 0;
      shouldContinueDiscoveryPreparation({
        queueDepth,
        queueTarget: target,
        dailyQualifiedProspects,
        dailyQualifiedTarget
      }) && attemptNumber < maxAttempts;
      attemptNumber++
    ) {
      if (Date.now() - startedAt >= maxPreparationMs) break;
      // Keep the queue capped at its configured reserve. When it is full,
      // discovery can still add qualified backlog prospects for the daily goal.
      if (queueDepth < target) {
        await promoteFreshBacklogToQueue(sql, target - queueDepth, "discovery_backlog");
        queueDepth = await getFreshQueueDepth(sql);
      }
      const stage = getDiscoveryStage(stageId);
      if (stage.id === "international" && String(process.env.AUTOMATION_ENABLE_INTERNATIONAL_DISCOVERY || "").toLowerCase() !== "true") {
        stageId = nextEnabledDiscoveryStageId(stage.id);
        await setDiscoveryStageState(sql, stageId);
        continue;
      }
      try {
        const discovery = await discoverWithProviders({
          stage,
          queries: providerQueries(new Date(), stage.queries, attemptNumber * 2),
          maxCandidates: 45,
          providerStartOffset: preparationProviderStartOffset(attemptNumber),
          providerOrder: preparationProviderOrderForStage(stage.id),
          providerPageOffset: attemptNumber,
          reserveHttpRequest: provider => reserveDiscoveryHttpRequest(
            sql,
            provider,
            null,
            cycleDate,
            null
          ),
          getProviderPageState: async (provider, pageCount) => getDiscoveryProviderPageState(sql, provider, pageCount, stage.id),
          recordProviderPageResult: async (provider, page, pageCount, hasFreshCandidates) =>
            recordDiscoveryProviderPageResult(sql, provider, page, pageCount, hasFreshCandidates, stage.id),
          filterFreshCandidates: async candidates => filterFreshDiscoveryCandidates(sql, candidates),
          isProviderAvailable: async provider => {
            if (provider === "foursquare" && !String(process.env.FOURSQUARE_API_KEY || "").trim()) {
              return { available: false, reason: "disabled", details: { cause: "foursquare_not_configured" } };
            }
            const providerLimit = Number(preparationProviderDailyLimits[provider] ?? dailyLimit);
            if (providerLimit <= 0) return { available: false, reason: "disabled" };
            const monthlyLimit = preparationProviderMonthlyLimits[provider] ?? (provider === "foursquare" ? 500 : null);
            const state = await getDiscoveryProviderState(sql, provider);
            const cooldownUntil = state?.cooldown_until || null;
            if (cooldownUntil && new Date(cooldownUntil).getTime() > Date.now()) {
              return { available: false, reason: "cooldown", details: { cooldownUntil } };
            }
            const reserved = await reserveDiscoveryProvider(sql, provider, providerLimit, cycleDate, monthlyLimit);
            if (reserved) return true;
            if (normalizeProviderDayKey(state?.day_key) === cycleDate && Number(state?.request_count || 0) >= providerLimit) {
              return {
                available: false,
                reason: "daily_budget_exhausted",
                details: { requestCount: Number(state.request_count || 0), dailyLimit: providerLimit }
              };
            }
            if (monthlyLimit !== null && state?.month_key === cycleDate.slice(0, 7) &&
                Number(state?.monthly_request_count || 0) >= monthlyLimit) {
              return {
                available: false,
                reason: "monthly_budget_exhausted",
                details: { monthlyRequestCount: Number(state.monthly_request_count || 0), monthlyLimit }
              };
            }
            return { available: false, reason: "unavailable" };
          },
          // Daily provider budgets and failure cooldowns already bound request volume.
          // A successful MyCityInfo page must not lock the source for four hours.
          recordSuccess: provider => recordDiscoveryProviderSuccess(sql, provider),
          recordFailure: (provider, error) => recordDiscoveryProviderFailure(sql, provider, error)
        });
        const identityQualified = [];
        const qualificationRejected = [];
        for (const candidate of discovery.candidates || []) {
          const qualification = qualifyDiscoveryCandidate(candidate, discovery.provider);
          if (!qualification.eligible) {
            qualificationRejected.push({
              website: candidate?.website || null,
              provider: candidate?.provider || discovery.provider,
              reason: qualification.reason
            });
            continue;
          }
          identityQualified.push(qualification.candidate);
        }
        const dnsQualification = await filterDiscoveryDnsCandidates(identityQualified);
        const backlogDiagnostics = await addDiscoveryBacklogCandidates(
          sql,
          dnsQualification.candidates,
          discovery.provider,
          stage.id,
          true
        );
        backlogDiagnostics.identityOrGeographyRejected = qualificationRejected.length;
        backlogDiagnostics.qualificationRejectedSamples = qualificationRejected.slice(0, 20);
        const verification = await processDiscoveryVerificationBatch(sql, cycleDate, {
          claimPendingDiscoveryVerifications, getDiscoveryVerificationCandidate,
          reserveDiscoveryVerificationRequest, updateDiscoveryVerification, verifyHomepageCandidate,
          getDailyRequestCount: getDailyDiscoveryVerificationRequestCount
        }, verificationInvocation);
        const promoted = queueDepth < target
          ? await promoteFreshBacklogToQueue(sql, target - queueDepth, "discovery_backlog")
          : [];
        queueDepth = await getFreshQueueDepth(sql);
        dailyQualifiedProspects = await getDailyQualifiedDiscoveryCount(sql, cycleDate);
        attempts.push({
          stage: stage.id,
          provider: discovery.provider,
          candidateCount: discovery.candidateCount,
          extractionTelemetry: discovery.telemetry || null,
          providerAttempts: discovery.attempts || [],
          providerErrors: discovery.errors || [],
          httpRequests: discovery.httpRequests || [],
          dnsQualification: dnsQualification.diagnostics,
          homepageVerification: verification,
          backlogDiagnostics,
          newlyQueued: promoted.length
        });
      } catch (error) {
        attempts.push({
          stage: stage.id,
          status: "failed",
          message: String(error?.message || error),
          providerAttempts: Array.isArray(error?.attempts) ? error.attempts : [],
          providerErrors: Array.isArray(error?.providerErrors) ? error.providerErrors : [],
          httpRequests: Array.isArray(error?.httpRequests) ? error.httpRequests : []
        });
      }
      stageId = nextEnabledDiscoveryStageId(stage.id);
      await setDiscoveryStageState(sql, stageId);
    }
    dailyQualifiedProspects = await getDailyQualifiedDiscoveryCount(sql, cycleDate);
    const dailyHttpRequestCount = await getDailyDiscoveryHttpRequestCount(sql, cycleDate);
    const targetReached = queueDepth >= target;
    const dailyQualifiedTargetReached = dailyQualifiedProspects >= dailyQualifiedTarget;
    const readinessPassed = isDiscoveryPreparationReady({
      queueDepth,
      queueTarget: target,
      dailyQualifiedProspects,
      dailyQualifiedTarget
    });
    const supplyStatus = targetReached ? "target_reached" : queueDepth > 0 ? "partial" : "empty";
    const strictReadiness = String(req.query?.strict || "").toLowerCase() === "true";
    const preparationTelemetry = await recordDiscoveryPreparationRun(sql, {
      preparationKey: require("node:crypto").randomUUID(),
      cycleDate,
      status: supplyStatus,
      target,
      queueDepthBefore: queueDepthBeforePreparation,
      queueDepthAfter: queueDepth,
      readinessPassed,
      strictCheck: strictReadiness,
      attempts,
      startedAt: new Date(startedAt).toISOString(),
      completedAt: new Date().toISOString()
    });
    return res.status(200).json({
      success: true,
      preparationOnly: true,
      supplyStatus,
      queueDepth,
      target,
      targetReached,
      dailyQualifiedProspects,
      dailyQualifiedTarget,
      dailyHttpRequestCount,
      dailyVerificationHttpRequestCount: await getDailyDiscoveryVerificationRequestCount(sql, cycleDate),
      homepageVerification: initialVerification,
      dailyQualifiedTargetReached,
      readinessPassed,
      strictReadiness,
      readinessGate: strictReadiness ? (readinessPassed ? "passed" : "failed") : "not_requested",
      preparationRunId: preparationTelemetry?.id || null,
      runtimeDiagnostics,
      attempts
    });
    } catch (error) {
      const message = String(error?.message || error);
      console.error("Discovery preparation failed.", { message, stack: error?.stack || null });
      return res.status(200).json({
        success: false,
        preparationOnly: true,
        fatalStage: "preparation_orchestration",
        error: message
      });
    }
  }

  const latestStrictPreparation = await getLatestStrictDiscoveryPreparationRun(sql, cycleDate);
  const currentReserve = await getFreshQueueDepth(sql);
  const operationalQueueReady = isOperationalScanQueueReady(currentReserve);
  if (!latestStrictPreparation || !operationalQueueReady) {
    return res.status(200).json({
      success: false,
      reserveNotReady: true,
      productionPaused: true,
      cycleDate,
      queueDepth: currentReserve,
      queueReserveTarget: 110,
      operationalQueueFloor: MIN_OPERATIONAL_SCAN_QUEUE_DEPTH,
      latestStrictPreparationId: latestStrictPreparation?.id || null,
      strictReservePassed: Boolean(
        latestStrictPreparation?.readiness_passed === true &&
        Number(latestStrictPreparation?.queue_depth_after) >= Number(latestStrictPreparation?.target)
      ),
      reason: !latestStrictPreparation
        ? "No same-day strict discovery preparation record exists. Worker batch was not claimed."
        : `Fresh qualified queue depth ${currentReserve} is below the operational scan floor of ${MIN_OPERATIONAL_SCAN_QUEUE_DEPTH}. Worker batch was not claimed.`
    });
  }

  const requestedBatchNo = Number(req.query?.batch);
  const run = await claimNextDailyRun(
    sql,
    cycleDate,
    12,
    Number.isInteger(requestedBatchNo) && requestedBatchNo >= 1 && requestedBatchNo <= 12
      ? requestedBatchNo
      : null
  );

  console.log("Automation cron invoked.", {
    method: req.method,
    userAgent: req.headers?.["user-agent"] || null,
    cycleDate,
    runKey: run?.run_key || null
  });

  if (!run) {
    const dailyScanned = await getDailyScannedCount(sql, cycleDate);
    return res.status(200).json({
      success: true,
      noBatchClaimed: true,
      dailyTarget: 50,
      dailyScannedTotal: dailyScanned,
      dailyTargetReached: dailyScanned >= 50,
      runtimeDiagnostics
    });
  }

  const configuredBatchSize = Number(process.env.AUTOMATION_BATCH_SIZE || 5);
  const batchSize = Math.max(1, Math.min(Number.isFinite(configuredBatchSize) ? configuredBatchSize : 5, 5));
  const dailyTarget = Math.max(1, Math.min(Number(process.env.AUTOMATION_DAILY_SCAN_TARGET || 50), 50));
  const dailyScannedBeforeRun = await getDailyScannedCount(sql, cycleDate);
  const remainingDailyScans = Math.max(0, dailyTarget - dailyScannedBeforeRun);
  const effectiveBatchSize = Math.min(batchSize, remainingDailyScans);
  const startedAt = Date.now();
  // Keep enough headroom for a 5-site production batch while staying below Vercel's configured function limit.
  const maxRunMs = 240000;
  const counts = { candidateCount: 0, scannedCount: 0, highCount: 0, moderateCount: 0, healthyCount: 0, failedCount: 0 };
  const errors = [];
  const pipelineWarnings = [];
  let refillRequested = 0;
  let refillAdded = 0;

  try {
    const scanHandler = require("../scan");
    const runScan = (url, deadlineAt) => new Promise((resolve, reject) => {
      let statusCode = 200;
      let payload = null;
      const response = {
        status(code) { statusCode = code; return this; },
        json(value) { payload = value; resolve({ statusCode, payload }); return this; },
        end() { resolve({ statusCode, payload }); return this; }
      };
      scanHandler({ method: "POST", body: { url, deadlineAt } }, response).catch(reject);
    });
    await markExhaustedFailures();

  const queueReserveTarget = Math.max(
    110,
    Math.min(Number(process.env.AUTOMATION_QUEUE_RESERVE_TARGET || 110), 110)
  );
  // The dedicated Discovery Preparation workflow owns reserve replenishment
  // on its existing 20-minute schedule. Keep the time-critical worker focused
  // on scans and finalisation; do not start unbounded provider discovery here.
  await addDueFollowUps(run.id);
  const freshQueueDepthBeforeRun = await getFreshQueueDepth(sql);

  let attemptsThisBatch = 0;
  let stoppedForTimeBudget = false;
  const maxCandidateAttempts = Math.max(effectiveBatchSize + 3, effectiveBatchSize);
  while (counts.scannedCount < effectiveBatchSize && attemptsThisBatch < maxCandidateAttempts) {
    if (Date.now() - startedAt >= maxRunMs - 60000) {
      stoppedForTimeBudget = true;
      break;
    }
    const item = await claimNextQueueItem(run.id);
    if (!item) break;
    attemptsThisBatch++;
    counts.candidateCount++;

    let scanData = null;
    let discoveryMetadata = null;
    try {
      const scanDeadlineAt = startedAt + maxRunMs - 10000;
      const result = await runScan(item.website, scanDeadlineAt);
      scanData = result.payload;
      try {
        discoveryMetadata = await saveDiscoveryMetadataToProspect(sql, item.website, { returnMetadata: true });
      } catch (metadataError) {
        console.warn("Discovery metadata enrichment skipped:", {
          website: item.website,
          message: metadataError?.message || "Metadata enrichment failed."
        });
      }

      if (result.statusCode < 200 || result.statusCode >= 300 || !scanData) {
        const failureCode = scanData?.failureCode ? `[${scanData.failureCode}] ` : "";
        const diagnosticCode = scanData?.diagnosticCode ? ` (${scanData.diagnosticCode})` : "";
        throw new Error(failureCode + (scanData?.error || `Scanner returned HTTP ${result.statusCode}.`) + diagnosticCode);
      }

      if (!isAllowedScannedDestination(scanData, item.website)) {
        const destinationError = new Error("The scanned website redirected to an excluded directory, parked-domain or non-public destination.");
        destinationError.code = "SAFETY_REJECTED";
        throw destinationError;
      }

      const qualificationData = discoveryMetadata ? {
        ...scanData,
        businessEvidence: {
          ...(scanData.businessEvidence || {}),
          companyName: scanData.businessEvidence?.companyName || null,
          discovery: {
            ...(scanData.businessEvidence?.discovery || {}),
            provider: discoveryMetadata.source || null,
            region: discoveryMetadata.region || null,
            city: discoveryMetadata.city || null,
            businessName: discoveryMetadata.discovery_business_name || null,
            locationEvidence: discoveryMetadata.location_evidence || null
          }
        }
      } : scanData;
      const qualification = qualifyProspect(qualificationData);
      counts.scannedCount++;

      const qualificationResult = {
        ...qualification,
        historyId: scanData.historyId ?? null
      };

      if (qualification.priority === "high") counts.highCount++;
      else if (qualification.priority === "moderate") counts.moderateCount++;
      else if (qualification.priority === "healthy") counts.healthyCount++;
      else counts.failedCount++;

      await completeQueueItem(item.id, qualificationResult);

      if (qualification.priority === "high" || qualification.priority === "moderate") {
        await addShortlistItem(
          run.id,
          item.website_normalized,
          qualification.priority,
          qualification.reason,
          qualification.evidence,
          qualificationResult.historyId
        );
      }
    } catch (error) {
      counts.failedCount++;
      const message = String(error?.message || error || "Unknown scanner failure.");
      const lower = [error?.code, message].filter(Boolean).join(" ").toLowerCase();
      const failureType =
        /err_tls_cert_altname_invalid|hostname\/ip does not match certificate|certificate(?:'s)? altnames|cert_has_expired|certificate has expired|unable_to_verify_leaf_signature|self_signed_cert_in_chain|certificate verify failed/.test(lower)
          ? "TLS_CERTIFICATE_ERROR"
          : /\[malformed_hostname\]|\[invalid_url\]|invalid (website|url)|invalid url/.test(lower)
          ? "INVALID_URL"
          : /safety_rejected|\[blocked_hostname\]|\[blocked_private_or_reserved_address\]/.test(lower)
            ? "SAFETY_REJECTED"
            : /\[dns_no_addresses\]/.test(lower)
              ? "DNS_NO_ADDRESSES"
              : /\(eai_again\)|\(ebusy\)/.test(lower)
                ? "DNS_TEMPORARY_FAILURE"
                : /\[dns_lookup_failed\]/.test(lower)
                  ? "DNS_LOOKUP_FAILED"
                  : /\[dns_lookup_error\]/.test(lower)
                  ? "DNS_LOOKUP_ERROR"
                  : /too long to respond|timed out|timeout/.test(lower)
                    ? "TIMEOUT"
                    : /could not be reached|network connection|econn|enotfound|dns|fetch failed|connection/.test(lower)
                      ? "UNREACHABLE"
                      : "OTHER";
      const hardFailure = isPermanentScanFailure(failureType);
      errors.push(item.website + ": [" + failureType + "] " + message);
      await failQueueItem(item.id, error, {
        retryable: !hardFailure,
        failureType,
        details: {
          httpStatus: null,
          scanner: "Site Rescue Studio Website Health Scanner/3.0",
          diagnosticCode: scanData?.diagnosticCode || null,
          diagnosticAttempts: scanData?.diagnosticAttempts ?? null,
          diagnosticDurationMs: scanData?.diagnosticDurationMs ?? null
        }
      });
    }
  }

  const timeBudgetReached = stoppedForTimeBudget;
  if (timeBudgetReached && counts.scannedCount < effectiveBatchSize) errors.push("Run stopped at the safety time budget before the target batch was completed; remaining queued sites stay queued.");

  const errorSummary = errors.length ? errors.join(" | ").slice(0, 4000) : null;

  const queueDepth = await getFreshQueueDepth(sql);
  refillRequested = Math.max(queueReserveTarget - queueDepth, 0);
  refillAdded = 0;
  if (refillRequested > 0) {
    pipelineWarnings.push("Post-scan reserve refill deferred to the scheduled Discovery Preparation workflow.");
  }
  const dailyScannedTotal = await getDailyScannedCount(sql, cycleDate);
  const queueHealth = queueDepth >= 110 ? "healthy" : queueDepth >= 60 ? "warning" : "critical";
  const pipelineReport = {
    freshBeforeRun: freshQueueDepthBeforeRun,
    scannedThisRun: counts.scannedCount,
    freshAfterRun: queueDepth,
    reserveTarget: queueReserveTarget,
    refillRequested,
    refillAdded,
    queueHealth,
    warning: queueDepth < 60 ? "CRITICAL: fresh prospect reserve is below 60." : queueDepth < 110 ? "WARNING: fresh prospect reserve is below the 110-site target." : null,
    discoveryWarnings: pipelineWarnings,
    supplyFailure: queueDepth < queueReserveTarget && refillAdded === 0,
    supplyDiagnostics: refillRequested > 0 ? { deferredToScheduledPreparation: true } : null
  };
  if (pipelineReport.warning) console.warn(pipelineReport.warning);

  await finishRun(run.id, counts, errorSummary, pipelineReport);

  return res.status(200).json({
    success: true,
    runId: run.id,
    counts,
    dailyTarget,
    dailyScannedBeforeRun,
    dailyScannedTotal,
    dailyTargetReached: dailyScannedTotal >= dailyTarget,
    followUpsIncluded: true,
    discoverySummary: null,
    queueDepth,
    queueReserveTarget,
    queueReserveHealthy: queueDepth >= queueReserveTarget,
    pipelineReport,
    runtimeDiagnostics,
    errorSummary
  });
  } catch (error) {
    const message = String(error?.message || error || "Unexpected automation failure.");
    const errorSummary = [...errors, message].join(" | ").slice(0, 4000);
    try {
      await finishRun(run.id, counts, errorSummary);
    } catch (finishError) {
      console.error("Automation run finalization failed:", finishError);
    }
    console.error("Automation run failed:", error);
    return res.status(500).json({
      success: false,
      runId: run.id,
      counts,
      errorSummary
    });
  }
};


module.exports.filterDiscoveryDnsCandidates = filterDiscoveryDnsCandidates;
module.exports.isAllowedScannedDestination = isAllowedScannedDestination;
module.exports.filterMyCityInfoDnsCandidates = filterDiscoveryDnsCandidates;

module.exports.normalizeProviderDayKey = normalizeProviderDayKey;
module.exports.processDiscoveryVerificationBatch = processDiscoveryVerificationBatch;

module.exports.qualifyDiscoveryCandidate = qualifyDiscoveryCandidate;
