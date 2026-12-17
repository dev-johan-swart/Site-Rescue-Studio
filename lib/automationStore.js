const { neon } = require("@neondatabase/serverless");
const { cleanWebsiteUrl, normalizeWebsite, isExcludedHostname } = require("./discoveryUrl");
const { CHAIN_NAME_TOKENS, CHAIN_DOMAIN_ROOTS, STORE_LOCATOR_MARKERS, isExcludedChainOrLocator } = require("./discoveryCandidateQualification");

const PERMANENT_SCAN_FAILURE_TYPES = new Set([
  "INVALID_URL",
  "SAFETY_REJECTED",
  "DNS_NO_ADDRESSES",
  "DNS_LOOKUP_FAILED",
  "TLS_CERTIFICATE_ERROR"
]);


function getRetryDelayMinutes(failureType, attemptCount = 1) {
  const type = String(failureType || "OTHER").toUpperCase();
  const attempt = Math.max(1, Math.floor(Number(attemptCount) || 1));
  if (["DNS_TEMPORARY_FAILURE", "DNS_LOOKUP_ERROR", "UNREACHABLE"].includes(type)) {
    return Math.min(20 * attempt, 60);
  }
  if (type === "TIMEOUT") return Math.min(10 * attempt, 30);
  return 5;
}

function isPermanentScanFailure(failureType) {
  return PERMANENT_SCAN_FAILURE_TYPES.has(String(failureType || "").toUpperCase());
}

function getSql() {
  if (!process.env.DATABASE_URL) {
    throw new Error("DATABASE_URL is not configured.");
  }
  return neon(process.env.DATABASE_URL);
}

function normalizeProspectWebsite(url) { return normalizeWebsite(url); }
function cleanProspectWebsite(url) { return cleanWebsiteUrl(url); }

function isPlatformHostedWebsite(normalized) {
  const host = String(normalized || "").replace(/^www\\./i, "").toLowerCase();
  const additionalBlocked = [
    "wixsite.com", "wordpress.com", "sites.google.com",
    "business.websdocs.com", "websdocs.com"
  ];
  return isExcludedHostname(host) ||
    additionalBlocked.some(domain => host === domain || host.endsWith("." + domain));
}


async function getQueueDepth(sql) {
  const rows = await sql`
    SELECT COUNT(DISTINCT q.website_normalized)::int AS count
    FROM automation_queue q
    WHERE q.status = 'queued'
      AND q.attempt_count < 3
      AND (q.scheduled_for IS NULL OR q.scheduled_for <= NOW())
      AND NOT EXISTS (
        SELECT 1 FROM prospects p
        WHERE p.website_normalized = q.website_normalized
           OR p.website_normalized LIKE q.website_normalized || '/%'
      )
      AND NOT EXISTS (
        SELECT 1 FROM scan_history h
        WHERE h.website_normalized = q.website_normalized
           OR h.website_normalized LIKE q.website_normalized || '/%'
      )`;
  return Number(rows[0]?.count || 0);
}

async function getFreshQueueDepth(sql) {
  const rows = await sql`
    SELECT COUNT(DISTINCT q.website_normalized)::int AS count
    FROM automation_queue q
    INNER JOIN automation_discovery_backlog b
      ON b.website_normalized = q.website_normalized
     AND b.status = 'consumed'
    INNER JOIN automation_discovery_verification v
      ON v.website_normalized = q.website_normalized
     AND v.status = 'verified'
    WHERE q.status = 'queued'
      AND q.attempt_count = 0
      AND (q.scheduled_for IS NULL OR q.scheduled_for <= NOW())
      AND COALESCE(b.source, '') <> 'local_reserve'
      AND NULLIF(BTRIM(b.business_name), '') IS NOT NULL
      AND (
        NULLIF(BTRIM(b.city), '') IS NOT NULL
        OR NULLIF(BTRIM(b.region), '') IS NOT NULL
      )
      AND NOT EXISTS (
        SELECT 1 FROM unnest(${CHAIN_NAME_TOKENS}::text[]) AS excluded(token)
        WHERE (' ' || regexp_replace(lower(COALESCE(b.business_name, '')), '[^a-z0-9]+', ' ', 'g') || ' ')
          LIKE '% ' || excluded.token || ' %'
      )
      AND NOT EXISTS (
        SELECT 1 FROM unnest(${CHAIN_DOMAIN_ROOTS}::text[]) AS excluded(root)
        WHERE lower(regexp_replace(split_part(b.website, '/', 3), '^www[.]', '')) = excluded.root
           OR lower(regexp_replace(split_part(b.website, '/', 3), '^www[.]', '')) LIKE '%.' || excluded.root
      )
      AND lower(split_part(b.website, '/', 3)) !~ '^(www[.])?(stores?|locations?|branches?)[.]'
      AND NOT EXISTS (
        SELECT 1 FROM unnest(${STORE_LOCATOR_MARKERS}::text[]) AS marker(value)
        WHERE POSITION(marker.value IN lower(b.website)) > 0
      )
      AND NOT EXISTS (
        SELECT 1 FROM prospects p
        WHERE p.website_normalized = q.website_normalized
           OR p.website_normalized LIKE q.website_normalized || '/%'
      )
      AND NOT EXISTS (
        SELECT 1 FROM scan_history h
        WHERE h.website_normalized = q.website_normalized
           OR h.website_normalized LIKE q.website_normalized || '/%'
      )`;
  return Number(rows[0]?.count || 0);
}

async function getDailyQualifiedDiscoveryCount(sql, cycleDate) {
  const rows = await sql`
    SELECT COUNT(DISTINCT b.website_normalized)::int AS count
    FROM automation_discovery_backlog b
    INNER JOIN automation_discovery_verification v
      ON v.website_normalized = b.website_normalized
     AND v.status = 'verified'
    -- Count prospects on the day their homepage identity is verified, not the day
    -- the raw backlog row was first discovered. Older pending candidates can become
    -- newly qualified supply when verification completes today.
    WHERE v.verified_at >= (${String(cycleDate)}::date::timestamp AT TIME ZONE 'Africa/Johannesburg')
      AND v.verified_at < ((${String(cycleDate)}::date + INTERVAL '1 day')::timestamp AT TIME ZONE 'Africa/Johannesburg')
      AND b.status IN ('available', 'consumed')
      AND COALESCE(b.source, '') <> 'local_reserve'
      AND NULLIF(BTRIM(b.business_name), '') IS NOT NULL
      AND (
        NULLIF(BTRIM(b.city), '') IS NOT NULL
        OR NULLIF(BTRIM(b.region), '') IS NOT NULL
      )
      AND NOT EXISTS (
        SELECT 1 FROM unnest(${CHAIN_NAME_TOKENS}::text[]) AS excluded(token)
        WHERE (' ' || regexp_replace(lower(COALESCE(b.business_name, '')), '[^a-z0-9]+', ' ', 'g') || ' ')
          LIKE '% ' || excluded.token || ' %'
      )
      AND NOT EXISTS (
        SELECT 1 FROM unnest(${CHAIN_DOMAIN_ROOTS}::text[]) AS excluded(root)
        WHERE lower(regexp_replace(split_part(b.website, '/', 3), '^www[.]', '')) = excluded.root
           OR lower(regexp_replace(split_part(b.website, '/', 3), '^www[.]', '')) LIKE '%.' || excluded.root
      )
      AND lower(split_part(b.website, '/', 3)) !~ '^(www[.])?(stores?|locations?|branches?)[.]'
      AND NOT EXISTS (
        SELECT 1 FROM unnest(${STORE_LOCATOR_MARKERS}::text[]) AS marker(value)
        WHERE POSITION(marker.value IN lower(b.website)) > 0
      )
      AND NULLIF(BTRIM(v.verified_name), '') IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM prospects p
        WHERE p.website_normalized = b.website_normalized
           OR p.website_normalized LIKE b.website_normalized || '/%'
      )
      AND NOT EXISTS (
        SELECT 1 FROM scan_history h
        WHERE h.website_normalized = b.website_normalized
           OR h.website_normalized LIKE b.website_normalized || '/%'
      )
  `;
  return Number(rows[0]?.count || 0);
}

async function getDailyScannedCount(sql, cycleDate = null) {
  // Count only successful scans of genuinely new prospects inside the same
  // SAST calendar day. Midnight starts the new production cycle and 07:30 is
  // the reporting cutoff; a queue completion cannot satisfy the 50-site target
  // if the website already had scan history before it entered this queue.
  const rows = cycleDate
    ? await sql`
        SELECT COUNT(*)::int AS count
        FROM automation_queue q
        WHERE q.status = 'completed'
          AND q.scan_history_id IS NOT NULL
          AND q.completed_at >= (${String(cycleDate)}::date::timestamp AT TIME ZONE 'Africa/Johannesburg')
          AND q.completed_at < ((${String(cycleDate)}::date + 1)::timestamp AT TIME ZONE 'Africa/Johannesburg')
          AND NOT EXISTS (
            SELECT 1
            FROM scan_history h
            WHERE h.website_normalized = q.website_normalized
              AND h.scanned_at < q.created_at
          )
      `
    : await sql`
        WITH cycle AS (
          SELECT (CURRENT_TIMESTAMP AT TIME ZONE 'Africa/Johannesburg')::date AS cycle_date
        )
        SELECT COUNT(*)::int AS count
        FROM automation_queue q, cycle
        WHERE q.status = 'completed'
          AND q.scan_history_id IS NOT NULL
          AND q.completed_at >= (cycle.cycle_date::timestamp AT TIME ZONE 'Africa/Johannesburg')
          AND q.completed_at < ((cycle.cycle_date + 1)::timestamp AT TIME ZONE 'Africa/Johannesburg')
          AND NOT EXISTS (
            SELECT 1
            FROM scan_history h
            WHERE h.website_normalized = q.website_normalized
              AND h.scanned_at < q.created_at
          )
      `;
  return Number(rows[0]?.count || 0);
}
async function recoverStaleAutomationRuns(sql) {
  await sql`
    UPDATE automation_runs r
    SET status = 'completed_with_errors',
        completed_at = NOW(),
        candidate_count = GREATEST(COALESCE(r.candidate_count, 0), (
          SELECT COUNT(*)::INTEGER FROM automation_queue q WHERE q.run_id = r.id
        )),
        scanned_count = GREATEST(COALESCE(r.scanned_count, 0), (
          SELECT COUNT(*)::INTEGER FROM automation_queue q
          WHERE q.run_id = r.id AND q.status = 'completed' AND q.scan_history_id IS NOT NULL
        )),
        high_count = GREATEST(COALESCE(r.high_count, 0), (
          SELECT COUNT(*)::INTEGER FROM automation_queue q
          WHERE q.run_id = r.id AND q.status = 'completed' AND q.qualification_priority = 'high'
        )),
        moderate_count = GREATEST(COALESCE(r.moderate_count, 0), (
          SELECT COUNT(*)::INTEGER FROM automation_queue q
          WHERE q.run_id = r.id AND q.status = 'completed' AND q.qualification_priority = 'moderate'
        )),
        healthy_count = GREATEST(COALESCE(r.healthy_count, 0), (
          SELECT COUNT(*)::INTEGER FROM automation_queue q
          WHERE q.run_id = r.id AND q.status = 'completed' AND q.qualification_priority = 'healthy'
        )),
        failed_count = GREATEST(COALESCE(r.failed_count, 0), (
          SELECT COUNT(*)::INTEGER FROM automation_scan_failures f
          WHERE f.run_id = r.id
        )),
        retry_count = GREATEST(COALESCE(r.retry_count, 0), (
          SELECT COUNT(DISTINCT f.queue_id)::INTEGER FROM automation_scan_failures f
          WHERE f.run_id = r.id AND f.queue_id IS NOT NULL AND f.attempt_count > 1
        )),
        error_summary = CONCAT_WS(' | ',
          NULLIF(r.error_summary, ''),
          'Recovered stale automation run; counters reconciled from queue items linked to this run.'
        ),
        updated_at = NOW()
    WHERE r.status = 'running'
      AND r.started_at < NOW() - INTERVAL '25 minutes'
  `;
}

async function claimNextDailyRun(sql, cycleDate, maxBatches = 5, requestedBatchNo = null) {
  const safeDate = String(cycleDate);
  const limit = Math.max(1, Math.min(Number(maxBatches) || 12, 12));
  const requested = Number(requestedBatchNo);
  const hasRequestedBatch = Number.isInteger(requested) && requested >= 1 && requested <= limit;
  const rows = hasRequestedBatch
    ? await sql`
        INSERT INTO automation_runs (run_key, scheduled_for, status, started_at)
        VALUES (${safeDate} || ':' || ${requested}::text, NOW(), 'running', NOW())
        ON CONFLICT (run_key) DO NOTHING
        RETURNING id, run_key, status
      `
    : await sql`
        WITH candidate AS (
          SELECT gs AS batch_no
          FROM generate_series(1, ${limit}) AS gs
          WHERE NOT EXISTS (
            SELECT 1
            FROM automation_runs r
            WHERE r.run_key = ${safeDate} || ':' || gs::text
          )
          AND NOT EXISTS (
            SELECT 1
            FROM generate_series(1, gs - 1) AS prior
            LEFT JOIN automation_runs pr
              ON pr.run_key = ${safeDate} || ':' || prior::text
            WHERE pr.id IS NULL
               OR pr.status NOT IN ('completed', 'completed_with_errors')
          )
          ORDER BY gs
          LIMIT 1
        )
        INSERT INTO automation_runs (run_key, scheduled_for, status, started_at)
        SELECT ${safeDate} || ':' || batch_no::text, NOW(), 'running', NOW()
        FROM candidate
        ON CONFLICT (run_key) DO NOTHING
        RETURNING id, run_key, status
      `;
  return rows.length ? { ...rows[0], acquired: true } : null;
}

async function getDiscoveryProviderState(sql, provider) {
  const rows = await sql`SELECT * FROM automation_discovery_provider_state WHERE provider = ${provider} LIMIT 1`;
  return rows[0] || null;
}
async function reserveDiscoveryProvider(sql, provider, dailyLimit = 2, cycleDate = null, monthlyLimit = null) {
  const dayKey = cycleDate || new Intl.DateTimeFormat("en-CA", {
    timeZone: "Africa/Johannesburg"
  }).format(new Date());
  const monthKey = String(dayKey).slice(0, 7);
  await sql`
    INSERT INTO automation_discovery_provider_state (provider, day_key, month_key)
    VALUES (${provider}, ${dayKey}, ${monthKey})
    ON CONFLICT (provider) DO NOTHING
  `;
  const rows = await sql`
    UPDATE automation_discovery_provider_state
    SET day_key = ${dayKey},
        request_count = CASE WHEN day_key = ${dayKey} THEN request_count ELSE 0 END,
        month_key = ${monthKey},
        monthly_request_count = CASE WHEN month_key = ${monthKey} THEN monthly_request_count ELSE 0 END,
        consecutive_failures = CASE WHEN day_key = ${dayKey} THEN consecutive_failures ELSE 0 END,
        cooldown_until = CASE WHEN cooldown_until IS NOT NULL AND cooldown_until <= NOW() THEN NULL ELSE cooldown_until END,
        updated_at = NOW()
    WHERE provider = ${provider}
      AND (cooldown_until IS NULL OR cooldown_until <= NOW())
      AND (day_key <> ${dayKey} OR request_count < ${dailyLimit})
      AND (${monthlyLimit === null ? 0 : Number(monthlyLimit)} <= 0 OR
           (month_key <> ${monthKey} OR monthly_request_count < ${Number(monthlyLimit)}))
    RETURNING provider
  `;
  if (!rows.length) return false;
  await sql`
    UPDATE automation_discovery_provider_state
    SET request_count = request_count + 1,
        monthly_request_count = monthly_request_count + 1,
        updated_at = NOW()
    WHERE provider = ${provider}
  `;
  return true;
}
async function reserveDiscoveryHttpRequest(sql, provider, dailyLimit = null, cycleDate = null, monthlyLimit = null) {
  // Record actual outbound attempts. Do not infer request ceilings from provider invocation limits.
  const dayKey = cycleDate || new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Johannesburg" }).format(new Date());
  const monthKey = String(dayKey).slice(0, 7);
  const safeDailyLimit = dailyLimit === null ? null : Math.max(0, Math.min(Number(dailyLimit) || 0, 500));
  const safeMonthlyLimit = monthlyLimit === null ? null : Math.max(0, Math.min(Number(monthlyLimit) || 0, 10000));
  if (safeDailyLimit === 0 || safeMonthlyLimit === 0) return false;
  await sql`
    INSERT INTO automation_discovery_provider_state
      (provider, day_key, month_key, http_day_key, http_month_key)
    VALUES (${provider}, ${dayKey}, ${monthKey}, ${dayKey}, ${monthKey})
    ON CONFLICT (provider) DO NOTHING
  `;
  const rows = await sql`
    UPDATE automation_discovery_provider_state
    SET http_day_key = ${dayKey},
        http_request_count = CASE WHEN http_day_key = ${dayKey} THEN http_request_count + 1 ELSE 1 END,
        http_month_key = ${monthKey},
        http_monthly_request_count = CASE WHEN http_month_key = ${monthKey} THEN http_monthly_request_count + 1 ELSE 1 END,
        updated_at = NOW()
    WHERE provider = ${provider}
      AND (${safeDailyLimit === null} OR http_day_key <> ${dayKey} OR http_day_key IS NULL OR http_request_count < ${safeDailyLimit})
      AND (${safeMonthlyLimit === null} OR http_month_key <> ${monthKey} OR http_month_key IS NULL OR http_monthly_request_count < ${safeMonthlyLimit})
    RETURNING http_request_count, http_monthly_request_count
  `;
  return rows.length > 0;
}

async function getDailyDiscoveryHttpRequestCount(sql, cycleDate) {
  const rows = await sql`
    SELECT COALESCE(SUM(http_request_count), 0)::int AS count
    FROM automation_discovery_provider_state
    WHERE http_day_key = ${String(cycleDate)}::date
  `;
  return Number(rows[0]?.count || 0);
}

async function recordDiscoveryProviderSuccess(sql, provider, cooldownMinutes = 0) {
  const safeCooldownMinutes = Math.max(0, Math.min(Number(cooldownMinutes) || 0, 1440));
  if (safeCooldownMinutes > 0) {
    await sql`UPDATE automation_discovery_provider_state
      SET consecutive_failures = 0,
          cooldown_until = NOW() + (${safeCooldownMinutes} * INTERVAL '1 minute'),
          last_error = NULL,
          updated_at = NOW()
      WHERE provider = ${provider}`;
    return;
  }
  await sql`UPDATE automation_discovery_provider_state SET consecutive_failures = 0, cooldown_until = NULL, last_error = NULL, updated_at = NOW() WHERE provider = ${provider}`;
}
function retryAfterMinutes(value) {
  const raw = String(value || "").trim();
  if (!raw) return null;
  const seconds = Number(raw);
  const delayMs = Number.isFinite(seconds) && seconds >= 0
    ? seconds * 1000
    : Date.parse(raw) - Date.now();
  if (!Number.isFinite(delayMs) || delayMs <= 0) return null;
  return Math.max(1, Math.min(1440, Math.ceil(delayMs / 60000)));
}

async function recordDiscoveryProviderFailure(sql, provider, error) {
  const status = Number(error?.status || 0);
  const retryMinutes = retryAfterMinutes(error?.responseDiagnostics?.retryAfter);
  if (retryMinutes !== null) {
    await sql`UPDATE automation_discovery_provider_state
      SET consecutive_failures = consecutive_failures + 1,
          cooldown_until = GREATEST(
            COALESCE(cooldown_until, NOW()),
            NOW() + (${retryMinutes} * INTERVAL '1 minute')
          ),
          last_error = ${String(error?.message || error || "Discovery provider failure").slice(0, 1000)},
          updated_at = NOW()
      WHERE provider = ${provider}`;
    return;
  }
  await sql`UPDATE automation_discovery_provider_state
    SET consecutive_failures = consecutive_failures + 1,
        cooldown_until = CASE
          WHEN ${status} = 429 OR ${status} >= 500 THEN NOW() + INTERVAL '60 minutes'
          WHEN consecutive_failures + 1 >= 2 THEN NOW() + INTERVAL '30 minutes'
          ELSE NOW() + INTERVAL '15 minutes'
        END,
        last_error = ${String(error?.message || error || "Discovery provider failure").slice(0, 1000)},
        updated_at = NOW()
    WHERE provider = ${provider}`;
}
function getDiscoveryPageCursor(provider, stageId, state, pageCount) {
  const total = Math.max(1, Number(pageCount) || 1);
  // MyCityInfo and Overture have different regional candidate pools at each
  // stage. Keep their page traversal independent instead of sharing a global
  // cursor across different city filters.
  const raw = ["mycityinfo", "overture"].includes(provider) && stageId
    ? state?.page_cursors?.[stageId]
    : state?.page_cursor;
  return Math.abs(Number(raw) || 0) % total;
}

function getNextDiscoveryPageCursor(page, pageCount) {
  const total = Math.max(1, Number(pageCount) || 1);
  return (Math.abs(Number(page) || 0) + 1) % total;
}

async function getDiscoveryProviderPageState(sql, provider, pageCount, stageId = null) {
  const rows = await sql`
    SELECT page_cursor, page_cursors
    FROM automation_discovery_provider_state
    WHERE provider = ${provider}
    LIMIT 1
  `;
  // Empty extraction is not proof that a page is permanently depleted.
  // Keep a durable round-robin cursor so all pages can be revisited.
  return { page: getDiscoveryPageCursor(provider, stageId, rows[0] || {}, pageCount) };
}
async function recordDiscoveryProviderPageResult(sql, provider, page, pageCount, hasFreshCandidates = false, stageId = null) {
  const nextCursor = getNextDiscoveryPageCursor(page, pageCount);
  if (["mycityinfo", "overture"].includes(provider) && stageId) {
    await sql`
      INSERT INTO automation_discovery_provider_state
        (provider, day_key, month_key, page_cursors)
      VALUES
        (${provider}, CURRENT_DATE, TO_CHAR(CURRENT_DATE, 'YYYY-MM'), jsonb_build_object(${stageId}::text, ${nextCursor}::integer))
      ON CONFLICT (provider) DO UPDATE
      SET page_cursors = COALESCE(automation_discovery_provider_state.page_cursors, '{}'::jsonb)
            || jsonb_build_object(${stageId}::text, ${nextCursor}::integer),
          updated_at = NOW()
    `;
    return { nextCursor, stageId };
  }
  await sql`
    INSERT INTO automation_discovery_provider_state (provider, day_key, month_key, page_cursor, depleted_pages)
    VALUES (${provider}, CURRENT_DATE, TO_CHAR(CURRENT_DATE, 'YYYY-MM'), ${nextCursor}, '[]'::jsonb)
    ON CONFLICT (provider) DO UPDATE
    SET page_cursor = ${nextCursor},
        depleted_pages = '[]'::jsonb,
        updated_at = NOW()
  `;
  return { nextCursor, depletedPages: [] };
}

async function recordDiscoveryPreparationRun(sql, record = {}) {
  const attempts = Array.isArray(record.attempts) ? record.attempts : [];
  const httpRequests = attempts.flatMap(attempt => [
    ...(Array.isArray(attempt.httpRequests) ? attempt.httpRequests : []),
    ...(Array.isArray(attempt.providerAttempts) ? attempt.providerAttempts.flatMap(item =>
      Array.isArray(item.httpRequests) ? item.httpRequests : []
    ) : [])
  ]);
  const diagnostics = attempts.reduce((totals, attempt) => {
    const dns = attempt.dnsQualification || {};
    const backlog = attempt.backlogDiagnostics || {};
    totals.rawCandidates += Number(attempt.candidateCount || 0);
    totals.dnsExamined += Number(dns.examined || 0);
    totals.dnsRejected += Number(dns.rejectedNoAddress || 0);
    totals.dnsDeferred += Number(dns.deferredTransient || 0);
    totals.backlogAdded += Number(backlog.added || 0);
    totals.alreadyKnown += Number(backlog.alreadyKnown || 0);
    totals.duplicates += Number(backlog.duplicates || 0);
    totals.invalidUrl += Number(backlog.invalidUrl || 0);
    totals.platformOnly += Number(backlog.platformOnly || 0);
    return totals;
  }, {
    rawCandidates: 0, dnsExamined: 0, dnsRejected: 0, dnsDeferred: 0,
    backlogAdded: 0, alreadyKnown: 0, duplicates: 0, invalidUrl: 0, platformOnly: 0
  });
  const cycleDate = String(record.cycleDate || "").slice(0, 10);
  const preparationKey = String(record.preparationKey || "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(cycleDate) || !preparationKey) {
    throw new Error("Discovery preparation telemetry requires a cycle date and unique preparation key.");
  }
  const rows = await sql`
    INSERT INTO automation_discovery_preparation_runs (
      preparation_key, cycle_date, status, target, queue_depth_before, queue_depth_after,
      readiness_passed, strict_check, raw_candidate_count, dns_examined, dns_rejected, dns_deferred,
      backlog_added, already_known, duplicates, invalid_url, platform_only,
      http_request_count, attempts, started_at, completed_at
    ) VALUES (
      ${preparationKey}, ${cycleDate}::date, ${String(record.status || "partial")},
      ${Number(record.target || 110)}, ${Number(record.queueDepthBefore || 0)},
      ${Number(record.queueDepthAfter || 0)}, ${Boolean(record.readinessPassed)},
      ${Boolean(record.strictCheck)}, ${diagnostics.rawCandidates}, ${diagnostics.dnsExamined}, ${diagnostics.dnsRejected},
      ${diagnostics.dnsDeferred}, ${diagnostics.backlogAdded}, ${diagnostics.alreadyKnown},
      ${diagnostics.duplicates}, ${diagnostics.invalidUrl}, ${diagnostics.platformOnly},
      ${httpRequests.length}, ${JSON.stringify(attempts)}::jsonb,
      ${record.startedAt ? new Date(record.startedAt) : new Date()},
      ${record.completedAt ? new Date(record.completedAt) : new Date()}
    )
    ON CONFLICT (preparation_key) DO NOTHING
    RETURNING id, preparation_key, readiness_passed, http_request_count
  `;
  return rows[0] || null;
}

const MIN_OPERATIONAL_SCAN_QUEUE_DEPTH = 30;

function isOperationalScanQueueReady(queueDepth) {
  return Number(queueDepth) >= MIN_OPERATIONAL_SCAN_QUEUE_DEPTH;
}

async function getLatestStrictDiscoveryPreparationRun(sql, cycleDate) {
  // Return the latest strict check regardless of outcome. The worker separately
  // checks the live qualified queue against the operational scan floor. This
  // preserves diagnostics without allowing a sub-110 reserve to block every
  // available scan when a useful nightly batch is still possible.
  const rows = await sql`
    SELECT id, queue_depth_after, target, readiness_passed, completed_at
    FROM automation_discovery_preparation_runs
    WHERE cycle_date = ${String(cycleDate)}::date
      AND strict_check = TRUE
    ORDER BY completed_at DESC, id DESC
    LIMIT 1
  `;
  return rows[0] || null;
}


async function claimPendingDiscoveryVerifications(sql, limit = 12) {
  const safeLimit = Math.max(1, Math.min(Number(limit) || 12, 12));
  await sql`
    UPDATE automation_discovery_verification
    SET status = 'manual_review',
        reason = 'verification_retry_limit_reached_after_worker_interruption',
        updated_at = NOW()
    WHERE status = 'verifying'
      AND attempt_count >= 3
      AND updated_at < NOW() - INTERVAL '10 minutes'
  `;

  // Missing identity is a manual-review outcome, not a reason to spend a
  // verification slot repeatedly. Retire these records before claiming work.
  await sql`
    UPDATE automation_discovery_verification v
    SET status = 'manual_review',
        verified_name = NULL,
        reason = 'expected_business_name_missing',
        last_checked_at = NOW(),
        verified_at = NULL,
        next_attempt_at = NULL,
        updated_at = NOW()
    FROM automation_discovery_backlog b
    WHERE b.website_normalized = v.website_normalized
      AND v.status IN ('pending', 'deferred')
      AND b.status IN ('available', 'queued', 'consumed')
      AND COALESCE(b.source, '') <> 'local_reserve'
      AND NULLIF(BTRIM(b.business_name), '') IS NULL
  `;

  // Historical consumed rows are not fresh verification work once their
  // queue item has completed/failed/disappeared or the site has been scanned.
  await sql`
    UPDATE automation_discovery_verification v
    SET status = 'rejected',
        reason = 'backlog_not_currently_eligible',
        next_attempt_at = NULL,
        updated_at = NOW()
    FROM automation_discovery_backlog b
    WHERE b.website_normalized = v.website_normalized
      AND v.status IN ('pending', 'deferred')
      AND b.status IN ('queued', 'consumed')
      AND (
        NOT EXISTS (
          SELECT 1 FROM automation_queue q
          WHERE q.website_normalized = b.website_normalized
            AND q.status = 'queued'
            AND q.attempt_count = 0
            AND (q.scheduled_for IS NULL OR q.scheduled_for <= NOW())
        )
        OR EXISTS (
          SELECT 1 FROM prospects p
          WHERE p.website_normalized = b.website_normalized
             OR p.website_normalized LIKE b.website_normalized || '/%'
        )
        OR EXISTS (
          SELECT 1 FROM scan_history h
          WHERE h.website_normalized = b.website_normalized
             OR h.website_normalized LIKE b.website_normalized || '/%'
        )
      )
  `;

  return sql`
    WITH candidates AS (
      SELECT v.website_normalized
      FROM automation_discovery_verification v
      INNER JOIN automation_discovery_backlog b ON b.website_normalized = v.website_normalized
      WHERE (
          (v.status IN ('pending', 'deferred') AND (v.next_attempt_at IS NULL OR v.next_attempt_at <= NOW()))
          OR (v.status = 'verifying' AND v.updated_at < NOW() - INTERVAL '10 minutes')
        )
        AND b.status IN ('available', 'queued', 'consumed')
        AND v.attempt_count < 3
        AND COALESCE(b.source, '') <> 'local_reserve'
        AND NULLIF(BTRIM(b.business_name), '') IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM prospects p
          WHERE p.website_normalized = b.website_normalized
             OR p.website_normalized LIKE b.website_normalized || '/%'
        )
        AND NOT EXISTS (
          SELECT 1 FROM scan_history h
          WHERE h.website_normalized = b.website_normalized
             OR h.website_normalized LIKE b.website_normalized || '/%'
        )
        AND (
          b.status = 'available'
          OR EXISTS (
            SELECT 1 FROM automation_queue q
            WHERE q.website_normalized = b.website_normalized
              AND q.status = 'queued'
              AND q.attempt_count = 0
              AND (q.scheduled_for IS NULL OR q.scheduled_for <= NOW())
          )
        )
      ORDER BY
        CASE WHEN b.status = 'available' THEN 0 ELSE 1 END,
        CASE
          WHEN b.created_at >= (date_trunc('day', NOW() AT TIME ZONE 'Africa/Johannesburg') AT TIME ZONE 'Africa/Johannesburg')
          THEN 0 ELSE 1
        END,
        b.created_at ASC,
        v.website_normalized ASC
      FOR UPDATE OF v SKIP LOCKED
      LIMIT ${safeLimit}
    )
    UPDATE automation_discovery_verification v
    SET status = 'verifying', attempt_count = v.attempt_count + 1, updated_at = NOW()
    FROM candidates c
    WHERE v.website_normalized = c.website_normalized
    RETURNING v.website_normalized, v.website, v.attempt_count
  `;
}

async function getDiscoveryVerificationCandidate(sql, websiteNormalized) {
  const rows = await sql`
    SELECT v.website_normalized, v.website, b.business_name, b.city, b.region, b.source
    FROM automation_discovery_verification v
    INNER JOIN automation_discovery_backlog b ON b.website_normalized = v.website_normalized
    WHERE v.website_normalized = ${websiteNormalized}
    LIMIT 1
  `;
  return rows[0] || null;
}

async function reserveDiscoveryVerificationRequest(sql, cycleDate, dailyLimit = 120) {
  const safeLimit = Math.max(1, Math.min(Number(dailyLimit) || 120, 120));
  const rows = await sql`
    INSERT INTO automation_discovery_verification_budget (day_key, request_count)
    VALUES (${String(cycleDate)}::date, 1)
    ON CONFLICT (day_key) DO UPDATE
      SET request_count = automation_discovery_verification_budget.request_count + 1, updated_at = NOW()
      WHERE automation_discovery_verification_budget.request_count < ${safeLimit}
    RETURNING request_count
  `;
  return rows.length > 0;
}

async function updateDiscoveryVerification(sql, websiteNormalized, result = {}) {
  const status = ["pending", "verified", "manual_review", "deferred", "rejected"].includes(result.status) ? result.status : "manual_review";
  const delayMinutes = Math.max(15, Math.min(Number(result.retryDelayMinutes) || 60, 1440));
  const rows = await sql`
    UPDATE automation_discovery_verification
    SET status = ${status},
        verified_name = ${status === "verified" ? (result.verifiedName || null) : null},
        evidence = ${JSON.stringify(result.evidence || {})}::jsonb,
        reason = ${String(result.reason || "verification_result").slice(0, 240)},
        last_checked_at = NOW(),
        verified_at = CASE WHEN ${status} = 'verified' THEN NOW() ELSE NULL END,
        attempt_count = CASE WHEN ${status} = 'pending' THEN GREATEST(attempt_count - 1, 0) ELSE attempt_count END,
        next_attempt_at = CASE WHEN ${status} = 'deferred' THEN NOW() + (${delayMinutes} || ' minutes')::interval ELSE NULL END,
        updated_at = NOW()
    WHERE website_normalized = ${websiteNormalized}
    RETURNING website_normalized, status, reason, verified_at
  `;
  return rows[0] || null;
}

async function getDailyDiscoveryVerificationRequestCount(sql, cycleDate) {
  const rows = await sql`
    SELECT request_count AS count FROM automation_discovery_verification_budget
    WHERE day_key = ${String(cycleDate)}::date LIMIT 1
  `;
  return Number(rows[0]?.count || 0);
}

async function ensureAutomationSchema(sql) {
  await sql`CREATE TABLE IF NOT EXISTS automation_discovery_provider_state (
    provider TEXT PRIMARY KEY, day_key DATE NOT NULL, request_count INTEGER NOT NULL DEFAULT 0,
    month_key TEXT, monthly_request_count INTEGER NOT NULL DEFAULT 0,
    http_day_key DATE, http_request_count INTEGER NOT NULL DEFAULT 0,
    http_month_key TEXT, http_monthly_request_count INTEGER NOT NULL DEFAULT 0,
    consecutive_failures INTEGER NOT NULL DEFAULT 0, cooldown_until TIMESTAMPTZ, last_error TEXT,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`;
  await sql`ALTER TABLE automation_discovery_provider_state ADD COLUMN IF NOT EXISTS month_key TEXT`;
  await sql`ALTER TABLE automation_discovery_provider_state ADD COLUMN IF NOT EXISTS monthly_request_count INTEGER NOT NULL DEFAULT 0`;
  await sql`ALTER TABLE automation_discovery_provider_state ADD COLUMN IF NOT EXISTS http_day_key DATE`;
  await sql`ALTER TABLE automation_discovery_provider_state ADD COLUMN IF NOT EXISTS http_request_count INTEGER NOT NULL DEFAULT 0`;
  await sql`ALTER TABLE automation_discovery_provider_state ADD COLUMN IF NOT EXISTS http_month_key TEXT`;
  await sql`ALTER TABLE automation_discovery_provider_state ADD COLUMN IF NOT EXISTS http_monthly_request_count INTEGER NOT NULL DEFAULT 0`;
  await sql`CREATE TABLE IF NOT EXISTS automation_discovery_verification (
    website_normalized TEXT PRIMARY KEY,
    website TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','verifying','verified','manual_review','deferred','rejected')),
    verified_name TEXT,
    evidence JSONB NOT NULL DEFAULT '{}'::jsonb,
    reason TEXT,
    attempt_count INTEGER NOT NULL DEFAULT 0,
    next_attempt_at TIMESTAMPTZ,
    last_checked_at TIMESTAMPTZ,
    verified_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`;
  await sql`CREATE TABLE IF NOT EXISTS automation_discovery_verification_budget (
    day_key DATE PRIMARY KEY,
    request_count INTEGER NOT NULL DEFAULT 0 CHECK (request_count >= 0),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`;
  await sql`CREATE TABLE IF NOT EXISTS automation_discovery_preparation_runs (
    id BIGSERIAL PRIMARY KEY,
    preparation_key TEXT NOT NULL UNIQUE,
    cycle_date DATE NOT NULL,
    status TEXT NOT NULL DEFAULT 'partial',
    target INTEGER NOT NULL DEFAULT 110,
    queue_depth_before INTEGER NOT NULL DEFAULT 0,
    queue_depth_after INTEGER NOT NULL DEFAULT 0,
    readiness_passed BOOLEAN NOT NULL DEFAULT FALSE,
    strict_check BOOLEAN NOT NULL DEFAULT FALSE,
    raw_candidate_count INTEGER NOT NULL DEFAULT 0,
    dns_examined INTEGER NOT NULL DEFAULT 0,
    dns_rejected INTEGER NOT NULL DEFAULT 0,
    dns_deferred INTEGER NOT NULL DEFAULT 0,
    backlog_added INTEGER NOT NULL DEFAULT 0,
    already_known INTEGER NOT NULL DEFAULT 0,
    duplicates INTEGER NOT NULL DEFAULT 0,
    invalid_url INTEGER NOT NULL DEFAULT 0,
    platform_only INTEGER NOT NULL DEFAULT 0,
    http_request_count INTEGER NOT NULL DEFAULT 0,
    attempts JSONB NOT NULL DEFAULT '[]'::jsonb,
    started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    completed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`;
  await sql`CREATE INDEX IF NOT EXISTS automation_discovery_preparation_cycle_idx
    ON automation_discovery_preparation_runs (cycle_date, readiness_passed, completed_at DESC)`;
  await sql`ALTER TABLE automation_discovery_preparation_runs ADD COLUMN IF NOT EXISTS strict_check BOOLEAN NOT NULL DEFAULT FALSE`;
  await sql`ALTER TABLE automation_discovery_provider_state ADD COLUMN IF NOT EXISTS page_cursor INTEGER NOT NULL DEFAULT 0`;
  await sql`ALTER TABLE automation_discovery_provider_state ADD COLUMN IF NOT EXISTS page_cursors JSONB NOT NULL DEFAULT '{}'::jsonb`;
  await sql`ALTER TABLE automation_discovery_provider_state ADD COLUMN IF NOT EXISTS depleted_pages JSONB NOT NULL DEFAULT '[]'::jsonb`;
  await sql`CREATE TABLE IF NOT EXISTS automation_runs (
    id BIGSERIAL PRIMARY KEY, run_key TEXT NOT NULL UNIQUE, scheduled_for TIMESTAMPTZ,
    started_at TIMESTAMPTZ, completed_at TIMESTAMPTZ, status TEXT NOT NULL DEFAULT 'queued',
    candidate_count INTEGER NOT NULL DEFAULT 0, scanned_count INTEGER NOT NULL DEFAULT 0,
    high_count INTEGER NOT NULL DEFAULT 0, moderate_count INTEGER NOT NULL DEFAULT 0,
    healthy_count INTEGER NOT NULL DEFAULT 0, failed_count INTEGER NOT NULL DEFAULT 0,
    retry_count INTEGER NOT NULL DEFAULT 0, error_summary TEXT,
    queue_depth_before INTEGER, queue_depth_after INTEGER, queue_reserve_target INTEGER,
    refill_requested INTEGER, refill_added INTEGER, queue_health TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`;
  await sql`CREATE TABLE IF NOT EXISTS automation_queue (
    id BIGSERIAL PRIMARY KEY, website TEXT NOT NULL, website_normalized TEXT NOT NULL,
    source TEXT NOT NULL DEFAULT 'manual', status TEXT NOT NULL DEFAULT 'queued',
    run_id BIGINT, attempt_count INTEGER NOT NULL DEFAULT 0, scheduled_for TIMESTAMPTZ,
    started_at TIMESTAMPTZ, completed_at TIMESTAMPTZ, last_error TEXT, scan_history_id BIGINT,
    qualification_priority TEXT, qualification_reason TEXT, qualification_evidence JSONB,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`;
  await sql`ALTER TABLE automation_runs ADD COLUMN IF NOT EXISTS queue_depth_before INTEGER`;
  await sql`ALTER TABLE automation_runs ADD COLUMN IF NOT EXISTS queue_depth_after INTEGER`;
  await sql`ALTER TABLE automation_runs ADD COLUMN IF NOT EXISTS queue_reserve_target INTEGER`;
  await sql`ALTER TABLE automation_runs ADD COLUMN IF NOT EXISTS refill_requested INTEGER`;
  await sql`ALTER TABLE automation_runs ADD COLUMN IF NOT EXISTS refill_added INTEGER`;
  await sql`ALTER TABLE automation_runs ADD COLUMN IF NOT EXISTS queue_health TEXT`;
  await sql`CREATE UNIQUE INDEX IF NOT EXISTS automation_queue_website_active_idx
    ON automation_queue (website_normalized) WHERE status IN ('queued','running')`;
  await sql`CREATE INDEX IF NOT EXISTS automation_queue_status_idx
    ON automation_queue (status, scheduled_for)`;
  await sql`CREATE INDEX IF NOT EXISTS automation_queue_run_idx ON automation_queue (run_id)`;
  await sql`CREATE TABLE IF NOT EXISTS automation_outreach (
    id BIGSERIAL PRIMARY KEY, website_normalized TEXT NOT NULL, prospect_id BIGINT,
    outreach_kind TEXT NOT NULL DEFAULT 'initial', contacted_at TIMESTAMPTZ NOT NULL,
    contact_date DATE NOT NULL, channel TEXT, status TEXT, follow_up_at TIMESTAMPTZ,
    notes TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`;
  await sql`CREATE UNIQUE INDEX IF NOT EXISTS automation_outreach_initial_idx
    ON automation_outreach (website_normalized) WHERE outreach_kind = 'initial'`;
  await sql`CREATE INDEX IF NOT EXISTS automation_outreach_followup_idx
    ON automation_outreach (follow_up_at, website_normalized)`;
  await sql`CREATE TABLE IF NOT EXISTS automation_shortlist (
    id BIGSERIAL PRIMARY KEY, run_id BIGINT NOT NULL, website_normalized TEXT NOT NULL,
    prospect_id BIGINT, priority TEXT NOT NULL, is_follow_up BOOLEAN NOT NULL DEFAULT FALSE,
    qualification_reason TEXT, evidence JSONB, report_generated BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`;
  await sql`CREATE UNIQUE INDEX IF NOT EXISTS automation_shortlist_run_website_idx
    ON automation_shortlist (run_id, website_normalized)`;
  await sql`CREATE INDEX IF NOT EXISTS automation_shortlist_priority_idx
    ON automation_shortlist (run_id, priority)`;

  // These tables are part of the production discovery workflow. Keep their
  // creation here as well as in automationSchema.sql so a fresh/older Neon
  // database cannot silently break the scheduled worker.
  await sql`CREATE TABLE IF NOT EXISTS automation_discovery_stage_state (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    stage_id TEXT NOT NULL DEFAULT 'pretoria_centurion',
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`;
  await sql`CREATE TABLE IF NOT EXISTS automation_discovery_backlog (
    id BIGSERIAL PRIMARY KEY,
    website TEXT NOT NULL,
    website_normalized TEXT NOT NULL UNIQUE,
    source TEXT NOT NULL,
    region TEXT,
    category TEXT,
    business_name TEXT,
    city TEXT,
    status TEXT NOT NULL DEFAULT 'available',
    queued_at TIMESTAMPTZ,
    consumed_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`;
  await sql`ALTER TABLE automation_discovery_backlog ADD COLUMN IF NOT EXISTS location_evidence TEXT`;
  await sql`
    INSERT INTO automation_discovery_verification (website_normalized, website, status)
    SELECT b.website_normalized, b.website, 'pending'
    FROM automation_discovery_backlog b
    WHERE COALESCE(b.source, '') <> 'local_reserve'
      AND b.status IN ('available', 'queued', 'consumed')
    ON CONFLICT (website_normalized) DO NOTHING
  `;

  await sql`CREATE INDEX IF NOT EXISTS automation_discovery_backlog_status_idx
    ON automation_discovery_backlog (status, created_at)`;

  // Preserve failed prospects for manual rescue review without allowing hard
  // failures to consume production retry budget.
  await sql`CREATE TABLE IF NOT EXISTS automation_scan_failures (
    id BIGSERIAL PRIMARY KEY,
    queue_id BIGINT,
    run_id BIGINT,
    website TEXT NOT NULL,
    website_normalized TEXT NOT NULL,
    source TEXT,
    failure_type TEXT NOT NULL,
    error_message TEXT NOT NULL,
    attempt_count INTEGER NOT NULL DEFAULT 1,
    details JSONB,
    reviewed BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`;
  await sql`CREATE INDEX IF NOT EXISTS automation_scan_failures_created_idx
    ON automation_scan_failures (created_at DESC)`;
  await sql`CREATE INDEX IF NOT EXISTS automation_scan_failures_reviewed_idx
    ON automation_scan_failures (reviewed, created_at DESC)`;
}

function historicalIdentityCandidates(normalized) {
  return [normalized, normalized ? normalized + "/" : ""].filter(Boolean);
}

async function findPreviouslyScannedWebsite(sql, normalized) {
  const candidates = historicalIdentityCandidates(normalized);
  const root = candidates[0];
  const rootSlash = candidates[1] || root;
  const pathPrefix = root + "/";

  const prospect = await sql`
    SELECT id, scan_count, last_scanned
    FROM prospects
    WHERE website_normalized IN (${root}, ${rootSlash})
       OR website_normalized LIKE ${pathPrefix + "%"}
    LIMIT 1
  `;
  if (prospect.length) return { type: "prospect", record: prospect[0] };

  const history = await sql`
    SELECT id, scanned_at
    FROM scan_history
    WHERE website_normalized IN (${root}, ${rootSlash})
       OR website_normalized LIKE ${pathPrefix + "%"}
    ORDER BY scanned_at DESC NULLS LAST, id DESC
    LIMIT 1
  `;
  return history.length ? { type: "history", record: history[0] } : null;
}

async function enqueueWebsites(websites, source = "manual") {
  const sql = getSql();
  await ensureAutomationSchema(sql);
  const results = [];
  for (const website of websites) {
    const cleanedWebsite = cleanProspectWebsite(website);
    const normalized = normalizeProspectWebsite(cleanedWebsite);
    if (!normalized) { results.push({ website, status: "invalid" }); continue; }
    const previouslyScanned = await findPreviouslyScannedWebsite(sql, normalized);
    if (previouslyScanned) {
      results.push({ website, status: "previously_scanned", scanRecordType: previouslyScanned.type, scanRecordId: previouslyScanned.record.id });
      continue;
    }
    const existing = source === "google_places"
      ? await sql`SELECT id, status, source FROM automation_queue WHERE website_normalized = ${normalized} ORDER BY id DESC LIMIT 1`
      : await sql`SELECT id, status FROM automation_queue WHERE website_normalized = ${normalized} AND status IN ('queued','running') LIMIT 1`;
    if (existing.length) {
      results.push({
        website,
        status: "duplicate",
        queueId: existing[0].id,
        source: existing[0].source || source
      });
      continue;
    }
    try {
      const inserted = await sql`
        INSERT INTO automation_queue
          (website, website_normalized, source, status, scheduled_for)
        VALUES
          (${cleanedWebsite}, ${normalized}, ${source}, 'queued', NOW())
        RETURNING id, website, website_normalized, status
      `;
      results.push({ ...inserted[0], status: "queued" });
    } catch (error) {
      if (error?.code === "23505") {
        const duplicate = await sql`
          SELECT id, status, source
          FROM automation_queue
          WHERE website_normalized = ${normalized}
          ORDER BY id DESC LIMIT 1
        `;
        if (duplicate.length) {
          results.push({ website, status: "duplicate", queueId: duplicate[0].id });
          continue;
        }
      }
      throw error;
    }
  }
  return results;
}
async function createRun(runKey) {
  const sql = getSql();
  await sql`INSERT INTO automation_runs (run_key, scheduled_for, status) VALUES (${runKey}, NOW(), 'queued') ON CONFLICT (run_key) DO NOTHING`;
  const existing = await sql`SELECT id, run_key, status FROM automation_runs WHERE run_key = ${runKey} LIMIT 1`;
  if (existing.length && existing[0].status !== "queued") return { ...existing[0], acquired: false };
  const rows = await sql`UPDATE automation_runs SET status = 'running', started_at = COALESCE(started_at, NOW()), updated_at = NOW() WHERE run_key = ${runKey} AND status = 'queued' RETURNING id, run_key, status`;
  return rows.length ? { ...rows[0], acquired: true } : null;
}
async function recoverStaleQueueItems(sqlOverride = null) {
  const sql = sqlOverride || getSql();
  const rows = await sql`
    WITH stale AS (
      SELECT q.id, q.run_id AS previous_run_id, q.website, q.website_normalized,
             q.source, q.attempt_count
      FROM automation_queue q
      WHERE q.status = 'running'
        AND q.started_at < NOW() - INTERVAL '20 minutes'
      FOR UPDATE SKIP LOCKED
    ),
    settled AS (
      UPDATE automation_queue q
      SET status = CASE WHEN s.attempt_count < 3 THEN 'queued' ELSE 'failed' END,
          run_id = NULL,
          started_at = NULL,
          completed_at = CASE WHEN s.attempt_count >= 3 THEN NOW() ELSE NULL END,
          scheduled_for = CASE WHEN s.attempt_count < 3 THEN NOW() ELSE q.scheduled_for END,
          updated_at = NOW(),
          last_error = CASE
            WHEN s.attempt_count < 3 THEN 'Worker lease expired; retry scheduled.'
            ELSE 'Worker lease expired at the three-attempt ceiling; marked failed.'
          END
      FROM stale s
      WHERE q.id = s.id
      RETURNING q.id, s.previous_run_id, q.website, q.website_normalized,
                q.source, s.attempt_count, q.status
    ),
    logged AS (
      INSERT INTO automation_scan_failures
        (queue_id, run_id, website, website_normalized, source, failure_type,
         error_message, attempt_count, reviewed)
      SELECT s.id, s.previous_run_id, s.website, s.website_normalized, s.source,
             'WORKER_TIMEOUT',
             CASE
               WHEN s.attempt_count < 3
                 THEN 'Worker lease expired before scan completion; item returned to retry queue.'
               ELSE 'Worker lease expired on the third attempt; item marked failed at retry ceiling.'
             END,
             s.attempt_count, FALSE
      FROM settled s
      WHERE NOT EXISTS (
        SELECT 1
        FROM automation_scan_failures f
        WHERE f.queue_id = s.id
          AND f.run_id IS NOT DISTINCT FROM s.previous_run_id
          AND f.failure_type = 'WORKER_TIMEOUT'
          AND f.attempt_count = s.attempt_count
      )
      RETURNING queue_id
    )
    SELECT settled.id, settled.status
    FROM settled
    LEFT JOIN logged ON logged.queue_id = settled.id
  `;
  return rows.length;
}

async function markExhaustedFailures() {
  const sql = getSql();
  await sql`
    UPDATE automation_queue
    SET status = 'failed', completed_at = NOW(), updated_at = NOW()
    WHERE status = 'queued' AND attempt_count >= 3
  `;
}

async function claimNextQueueItem(runId, sqlOverride = null) {
  const sql = sqlOverride || getSql();
  const rows = await sql`
    WITH claimed AS (
      UPDATE automation_queue q
      SET status = 'running', run_id = ${runId}, attempt_count = q.attempt_count + 1,
          started_at = NOW(), updated_at = NOW()
      WHERE q.id = (
        SELECT candidate.id
        FROM automation_queue candidate
        WHERE candidate.status = 'queued'
          AND COALESCE(candidate.source, '') <> 'local_reserve'
          AND candidate.attempt_count < 3
          AND (candidate.scheduled_for IS NULL OR candidate.scheduled_for <= NOW())
          AND NOT EXISTS (
            SELECT 1
            FROM prospects p
            WHERE p.website_normalized = candidate.website_normalized
               OR p.website_normalized LIKE candidate.website_normalized || '/%'
          )
          AND NOT EXISTS (
            SELECT 1
            FROM scan_history h
            WHERE h.website_normalized = candidate.website_normalized
               OR h.website_normalized LIKE candidate.website_normalized || '/%'
          )
          AND EXISTS (
            SELECT 1
            FROM automation_discovery_backlog b
            INNER JOIN automation_discovery_verification v
              ON v.website_normalized = b.website_normalized
             AND v.status = 'verified'
            WHERE b.website_normalized = candidate.website_normalized
              AND b.status = 'consumed'
              AND COALESCE(b.source, '') <> 'local_reserve'
              AND NULLIF(BTRIM(b.business_name), '') IS NOT NULL
              AND (
                NULLIF(BTRIM(b.city), '') IS NOT NULL
                OR NULLIF(BTRIM(b.region), '') IS NOT NULL
              )
              AND NOT EXISTS (
              SELECT 1 FROM unnest(${CHAIN_NAME_TOKENS}::text[]) AS excluded(token)
              WHERE (' ' || regexp_replace(lower(COALESCE(b.business_name, '')), '[^a-z0-9]+', ' ', 'g') || ' ')
              LIKE '% ' || excluded.token || ' %'
              )
              AND NOT EXISTS (
              SELECT 1 FROM unnest(${CHAIN_DOMAIN_ROOTS}::text[]) AS excluded(root)
              WHERE lower(regexp_replace(split_part(b.website, '/', 3), '^www[.]', '')) = excluded.root
              OR lower(regexp_replace(split_part(b.website, '/', 3), '^www[.]', '')) LIKE '%.' || excluded.root
              )
              AND lower(split_part(b.website, '/', 3)) !~ '^(www[.])?(stores?|locations?|branches?)[.]'
              AND NOT EXISTS (
              SELECT 1 FROM unnest(${STORE_LOCATOR_MARKERS}::text[]) AS marker(value)
              WHERE POSITION(marker.value IN lower(b.website)) > 0
              )
          )
        ORDER BY
          CASE
            WHEN candidate.attempt_count > 0
              AND ((SELECT COUNT(*) FROM automation_queue attempted WHERE attempted.run_id = ${runId}) % 4) = 3
              THEN 0
            WHEN candidate.attempt_count = 0 THEN 1
            ELSE 2
          END,
          candidate.scheduled_for ASC NULLS FIRST,
          candidate.id ASC
        FOR UPDATE SKIP LOCKED
        LIMIT 1
      )
      RETURNING q.*
    ),
    counted AS (
      UPDATE automation_runs r
      SET candidate_count = COALESCE(r.candidate_count, 0) + 1,
          updated_at = NOW()
      WHERE r.id = ${runId}
        AND EXISTS (SELECT 1 FROM claimed)
      RETURNING r.id
    )
    SELECT claimed.*
    FROM claimed
    LEFT JOIN counted ON TRUE
  `;
  return rows[0] || null;
}

async function completeQueueItem(id, result) {
  const sql = getSql();
  await sql`
    UPDATE automation_queue
    SET status = 'completed', completed_at = NOW(), updated_at = NOW(),
        scan_history_id = ${result.historyId || null},
        qualification_priority = ${result.priority || null},
        qualification_reason = ${result.reason || null},
        qualification_evidence = ${JSON.stringify(result.evidence || {})}
    WHERE id = ${id}
  `;
}

async function failQueueItem(id, error, options = {}) {
  const sql = getSql();
  const retryable = options.retryable !== false;
  const failureType = String(options.failureType || "OTHER");
  const details = options.details || {};
  const rows = await sql`
    SELECT id, run_id, website, website_normalized, source, attempt_count
    FROM automation_queue
    WHERE id = ${id}
    LIMIT 1
  `;
  const item = rows[0];
  const message = String(error?.message || error || "Unknown error");
  const retryDelayMinutes = getRetryDelayMinutes(failureType, item?.attempt_count || 1);

  if (item) {
    await sql`
      INSERT INTO automation_scan_failures
        (queue_id, run_id, website, website_normalized, source, failure_type,
         error_message, attempt_count, details)
      VALUES
        (${item.id}, ${item.run_id || null}, ${item.website}, ${item.website_normalized},
         ${item.source || null}, ${failureType}, ${message}, ${item.attempt_count || 1},
         ${JSON.stringify(details)})
    `;
  }

  if (retryable && (item?.attempt_count || 0) < 3) {
    await sql`
      UPDATE automation_queue
      SET status = 'queued',
          completed_at = NULL,
          scheduled_for = NOW() + make_interval(mins => ${retryDelayMinutes}),
          updated_at = NOW(),
          last_error = ${message}
      WHERE id = ${id}
    `;
  } else {
    await sql`
      UPDATE automation_queue
      SET status = 'failed',
          completed_at = NOW(),
          updated_at = NOW(),
          last_error = ${message}
      WHERE id = ${id}
    `;
  }
}

async function findShortlistProspectId(sql, scanHistoryId, websiteNormalized) {
  if (scanHistoryId) {
    const history = await sql`
      SELECT prospect_id
      FROM scan_history
      WHERE id = ${scanHistoryId}
        AND prospect_id IS NOT NULL
      LIMIT 1
    `;
    if (history[0]?.prospect_id) return history[0].prospect_id;
  }

  const root = String(websiteNormalized || "").replace(/\/+$/, "");
  if (!root) return null;
  const prospects = await sql`
    SELECT id
    FROM prospects
    WHERE website_normalized IN (${root}, ${root + "/"})
       OR website_normalized LIKE ${root + "/%"}
    ORDER BY last_scanned DESC NULLS LAST, id DESC
    LIMIT 1
  `;
  return prospects[0]?.id || null;
}

async function addShortlistItem(runId, websiteNormalized, priority, reason, evidence, scanHistoryId = null) {
  const sql = getSql();
  const prospectId = await findShortlistProspectId(sql, scanHistoryId, websiteNormalized);
  await sql`
    INSERT INTO automation_shortlist
      (run_id, website_normalized, prospect_id, priority, is_follow_up, qualification_reason, evidence)
    VALUES
      (${runId}, ${websiteNormalized}, ${prospectId}, ${priority},
       FALSE, ${reason || null}, ${JSON.stringify(evidence || {})})
    ON CONFLICT (run_id, website_normalized) DO UPDATE SET
      prospect_id = COALESCE(EXCLUDED.prospect_id, automation_shortlist.prospect_id),
      priority = EXCLUDED.priority,
      qualification_reason = EXCLUDED.qualification_reason,
      evidence = EXCLUDED.evidence
  `;
}

async function addDueFollowUps(runId) {
  const sql = getSql();
  const rows = await sql`
    SELECT DISTINCT ON (o.website_normalized)
      o.website_normalized, p.id AS prospect_id, p.priority,
      o.follow_up_at
    FROM automation_outreach o
    LEFT JOIN prospects p ON p.website_normalized = o.website_normalized
    WHERE o.follow_up_at IS NOT NULL
      AND o.follow_up_at <= NOW()
      AND NOT EXISTS (
        SELECT 1 FROM automation_shortlist s
        WHERE s.run_id = ${runId} AND s.website_normalized = o.website_normalized
      )
    ORDER BY o.website_normalized, o.follow_up_at ASC
  `;
  for (const row of rows) {
    await sql`
      INSERT INTO automation_shortlist
        (run_id, website_normalized, prospect_id, priority, is_follow_up, qualification_reason)
      VALUES
        (${runId}, ${row.website_normalized}, ${row.prospect_id || null},
         ${row.priority || "moderate"}, TRUE, 'Follow-up is due.')
      ON CONFLICT (run_id, website_normalized) DO NOTHING
    `;
  }
  return rows.length;
}

async function finishRun(runId, counts, errorSummary = null, pipelineReport = null, sqlOverride = null) {
  const sql = sqlOverride || getSql();
  await sql`
    UPDATE automation_runs
    SET status = ${errorSummary ? "completed_with_errors" : "completed"},
        completed_at = NOW(),
        candidate_count = GREATEST(COALESCE(candidate_count, 0), ${counts.candidateCount}),
        scanned_count = ${counts.scannedCount}, high_count = ${counts.highCount},
        moderate_count = ${counts.moderateCount}, healthy_count = ${counts.healthyCount},
        retry_count = (
          SELECT COUNT(DISTINCT retry_attempt.queue_id)::INTEGER
          FROM (
            SELECT f.queue_id
            FROM automation_scan_failures f
            WHERE f.run_id = ${runId}
              AND f.queue_id IS NOT NULL
              AND f.attempt_count > 1
            UNION
            SELECT q.id AS queue_id
            FROM automation_queue q
            WHERE q.run_id = ${runId}
              AND q.status = 'completed'
              AND q.attempt_count > 1
          ) retry_attempt
        ),
        failed_count = ${counts.failedCount}, error_summary = ${errorSummary},
        queue_depth_before = ${pipelineReport?.freshBeforeRun ?? null}, queue_depth_after = ${pipelineReport?.freshAfterRun ?? null},
        queue_reserve_target = ${pipelineReport?.reserveTarget ?? null}, refill_requested = ${pipelineReport?.refillRequested ?? null},
        refill_added = ${pipelineReport?.refillAdded ?? null}, queue_health = ${pipelineReport?.queueHealth ?? null},
        updated_at = NOW()
    WHERE id = ${runId}
  `;
}

async function getDiscoveryStageState(sql) {
  const rows = await sql`SELECT stage_id FROM automation_discovery_stage_state WHERE id = 1 LIMIT 1`;
  if (rows.length) return rows[0].stage_id;
  await sql`INSERT INTO automation_discovery_stage_state (id, stage_id) VALUES (1, 'pretoria_centurion') ON CONFLICT (id) DO NOTHING`;
  return "pretoria_centurion";
}
async function setDiscoveryStageState(sql, stageId) {
  await sql`INSERT INTO automation_discovery_stage_state (id, stage_id, updated_at) VALUES (1, ${stageId}, NOW()) ON CONFLICT (id) DO UPDATE SET stage_id = EXCLUDED.stage_id, updated_at = NOW()`;
}
async function filterFreshDiscoveryCandidates(sql, candidates) {
  const unique = new Map();
  for (const candidate of candidates || []) {
    const website = cleanProspectWebsite(candidate?.website || candidate?.normalized || "");
    const normalized = normalizeProspectWebsite(website);
    if (!normalized || isPlatformHostedWebsite(normalized) || isExcludedChainOrLocator(candidate?.name, website)) continue;
    if (!unique.has(normalized)) unique.set(normalized, { ...candidate, website, normalized });
  }
  if (!unique.size) return [];

  const normalizedWebsites = [...unique.keys()];
  const knownRows = await sql`
    SELECT input.normalized
    FROM unnest(${normalizedWebsites}::text[]) AS input(normalized)
    WHERE EXISTS (
      SELECT 1 FROM prospects p
      WHERE p.website_normalized = input.normalized
         OR p.website_normalized LIKE input.normalized || '/%'
    )
    OR EXISTS (
      SELECT 1 FROM scan_history h
      WHERE h.website_normalized = input.normalized
         OR h.website_normalized LIKE input.normalized || '/%'
    )
    OR EXISTS (
      SELECT 1 FROM automation_queue q
      WHERE q.website_normalized = input.normalized
         OR q.website_normalized LIKE input.normalized || '/%'
    )
    OR EXISTS (
      SELECT 1 FROM automation_discovery_backlog b
      WHERE b.website_normalized = input.normalized
         OR b.website_normalized LIKE input.normalized || '/%'
    )
  `;
  const known = new Set(knownRows.map(row => String(row.normalized || "")));
  return [...unique.values()].filter(candidate => !known.has(candidate.normalized));
}

async function addDiscoveryBacklogCandidates(sql, candidates, source, stageId, diagnostics = false) {
  let added = 0;
  let invalidUrl = 0;
  let platformOnly = 0;
  let duplicates = 0;
  let alreadyKnown = 0;
  let excludedChainOrLocator = 0;

  for (const candidate of candidates || []) {
    const cleanedWebsite = cleanProspectWebsite(candidate.website);
    const normalized = normalizeProspectWebsite(cleanedWebsite);

    if (source !== "local_reserve" && isExcludedChainOrLocator(candidate?.name, cleanedWebsite)) {
      excludedChainOrLocator++;
      continue;
    }

    if (!normalized) {
      invalidUrl++;
      continue;
    }

    const backlogStatus = isPlatformHostedWebsite(normalized) ? "platform_only" : "available";

    const knownRows = await sql`
      SELECT 1
      FROM prospects p
      WHERE p.website_normalized = ${normalized}
         OR p.website_normalized LIKE ${normalized} || '/%'
      UNION ALL
      SELECT 1
      FROM scan_history h
      WHERE h.website_normalized = ${normalized}
         OR h.website_normalized LIKE ${normalized} || '/%'
      UNION ALL
      SELECT 1
      FROM automation_queue q
      WHERE q.website_normalized = ${normalized}
    `;
    if (knownRows.length) {
      alreadyKnown++;
      continue;
    }

    const rows = await sql`
      INSERT INTO automation_discovery_backlog
        (website, website_normalized, source, region, category, business_name, city, location_evidence, status)
      VALUES (
        ${cleanedWebsite},
        ${normalized},
        ${candidate.provider || source},
        ${candidate.region || (String(candidate.city || "").toLowerCase() === "south africa" ? "south_africa" : null)},
        ${candidate.category || null},
        ${candidate.name || null},
        ${candidate.city || null},
        ${candidate.locationEvidence || null},
        ${backlogStatus}
      )
      ON CONFLICT (website_normalized) DO NOTHING
      RETURNING id
    `;

    if (rows.length) {
      added++;
      await sql`
        INSERT INTO automation_discovery_verification (website_normalized, website, status)
        VALUES (${normalized}, ${cleanedWebsite}, 'pending')
        ON CONFLICT (website_normalized) DO NOTHING
      `;
      if (backlogStatus === "platform_only") platformOnly++;
    } else {
      duplicates++;
    }
  }

  if (!diagnostics) return added;

  return {
    inputCandidates: Array.isArray(candidates) ? candidates.length : 0,
    added,
    invalidUrl,
    platformOnly,
    alreadyKnown,
    duplicates,
    excludedChainOrLocator,
    usableBacklogCandidates: Math.max(0, added - platformOnly)
  };
}
async function promoteFreshBacklogToQueue(sql, limit = 80, sourceOverride = null) {
  const safeLimit = Math.max(1, Math.min(Number(limit) || 80, 110));

  // Keep the discovery backlog itself limited to genuinely fresh, never-scanned
  // websites. Older rows can remain in the table for audit/history, but they
  // must not remain visible as available supply after a successful scan exists.
  await sql`
    UPDATE automation_discovery_backlog b
    SET status = 'consumed',
        consumed_at = COALESCE(consumed_at, NOW())
    WHERE b.status = 'available'
      AND (
        EXISTS (
          SELECT 1
          FROM prospects p
          WHERE p.website_normalized IN (b.website_normalized, b.website_normalized || '/')
             OR p.website_normalized LIKE b.website_normalized || '/%'
        )
        OR EXISTS (
          SELECT 1
          FROM scan_history h
          WHERE h.website_normalized IN (b.website_normalized, b.website_normalized || '/')
             OR h.website_normalized LIKE b.website_normalized || '/%'
        )
      )
  `;

  const rows = await sql`
    WITH candidates AS (
      SELECT b.id, b.website, b.website_normalized,
             b.source AS queue_source
      FROM automation_discovery_backlog b
      INNER JOIN automation_discovery_verification v
        ON v.website_normalized = b.website_normalized
       AND v.status = 'verified'
      WHERE b.status = 'available'
        AND COALESCE(b.source, '') <> 'local_reserve'
        AND NULLIF(BTRIM(b.business_name), '') IS NOT NULL
        AND (
          NULLIF(BTRIM(b.city), '') IS NOT NULL
          OR NULLIF(BTRIM(b.region), '') IS NOT NULL
        )
        AND NOT EXISTS (
        SELECT 1 FROM unnest(${CHAIN_NAME_TOKENS}::text[]) AS excluded(token)
        WHERE (' ' || regexp_replace(lower(COALESCE(b.business_name, '')), '[^a-z0-9]+', ' ', 'g') || ' ')
        LIKE '% ' || excluded.token || ' %'
        )
        AND NOT EXISTS (
        SELECT 1 FROM unnest(${CHAIN_DOMAIN_ROOTS}::text[]) AS excluded(root)
        WHERE lower(regexp_replace(split_part(b.website, '/', 3), '^www[.]', '')) = excluded.root
        OR lower(regexp_replace(split_part(b.website, '/', 3), '^www[.]', '')) LIKE '%.' || excluded.root
        )
        AND lower(split_part(b.website, '/', 3)) !~ '^(www[.])?(stores?|locations?|branches?)[.]'
        AND NOT EXISTS (
        SELECT 1 FROM unnest(${STORE_LOCATOR_MARKERS}::text[]) AS marker(value)
        WHERE POSITION(marker.value IN lower(b.website)) > 0
        )
        AND NOT EXISTS (
          SELECT 1
          FROM prospects p
          WHERE p.website_normalized IN (b.website_normalized, b.website_normalized || '/')
             OR p.website_normalized LIKE b.website_normalized || '/%'
        )
        AND NOT EXISTS (
          SELECT 1
          FROM scan_history h
          WHERE h.website_normalized IN (b.website_normalized, b.website_normalized || '/')
             OR h.website_normalized LIKE b.website_normalized || '/%'
        )
        AND NOT EXISTS (
          SELECT 1
          FROM automation_queue q
          WHERE q.website_normalized = b.website_normalized
        )
      ORDER BY b.id ASC
      LIMIT ${safeLimit}
      FOR UPDATE OF b SKIP LOCKED
    ),
    inserted AS (
      INSERT INTO automation_queue
        (website, website_normalized, source, status, scheduled_for)
      SELECT website, website_normalized, queue_source, 'queued', NOW()
      FROM candidates
      RETURNING id, website, website_normalized
    )
    SELECT c.id AS backlog_id, i.website, i.website_normalized
    FROM candidates c
    JOIN inserted i ON i.website_normalized = c.website_normalized
  `;

  if (rows.length) {
    const ids = rows.map(row => row.backlog_id);
    await sql`
      UPDATE automation_discovery_backlog
      SET status = 'consumed',
          queued_at = COALESCE(queued_at, NOW()),
          consumed_at = NOW()
      WHERE id = ANY(${ids})
    `;
  }

  return rows;
}

async function saveDiscoveryMetadataToProspect(sql, website, { returnMetadata = false } = {}) {
  const normalized = normalizeProspectWebsite(website);
  if (!normalized) return 0;
  const rows = await sql`
    UPDATE prospects p
    SET business_evidence = COALESCE(p.business_evidence, '{}'::jsonb) ||
          jsonb_build_object('discovery', jsonb_strip_nulls(jsonb_build_object(
            'provider', b.source,
            'region', b.region,
            'city', b.city,
            'businessName', b.business_name,
            'locationEvidence', b.location_evidence
          ))),
        updated_at = NOW()
    FROM automation_discovery_backlog b
    WHERE (
        p.website_normalized IN (${normalized}, ${normalized} || '/')
        OR p.website_normalized LIKE ${normalized} || '/%'
      )
      AND b.website_normalized = ${normalized}
      AND (b.business_name IS NOT NULL OR b.region IS NOT NULL OR b.city IS NOT NULL OR b.location_evidence IS NOT NULL)
    RETURNING p.id, p.company_name, b.business_name AS discovery_business_name, b.city, b.region, b.location_evidence, b.source
  `;
  return returnMetadata ? (rows[0] || null) : rows.length;
}

async function drainDiscoveryBacklog(sql, limit = 80) {
  // A backlog row is only a discovery staging record. Once its website has
  // entered automation_queue, it must no longer occupy the discovery backlog,
  // even after the queue item is later completed. Keep the backlog itself
  // focused on candidates that have not yet entered the active queue.
  await sql`
    UPDATE automation_discovery_backlog b
    SET status = 'consumed',
        consumed_at = COALESCE(consumed_at, NOW())
    WHERE b.status IN ('available', 'queued')
      AND EXISTS (
        SELECT 1
        FROM automation_queue q
        WHERE q.website_normalized = b.website_normalized
      )
  `;
  // Older schema versions used "queued" for staged discovery rows. Recover
  // those rows when they have not actually entered automation_queue.
  await sql`
    UPDATE automation_discovery_backlog b
    SET status = 'available',
        updated_at = NOW()
    WHERE b.status = 'queued'
      AND NOT EXISTS (
        SELECT 1
        FROM automation_queue q
        WHERE q.website_normalized = b.website_normalized
      )
  `;
  const rows = await sql`SELECT id, website FROM automation_discovery_backlog WHERE status = 'available' ORDER BY id ASC LIMIT ${Math.max(1, Math.min(Number(limit) || 80, 80))}`;
  const results = [];
  for (const row of rows) {
    const cleanedWebsite = cleanProspectWebsite(row.website);
    const normalized = normalizeProspectWebsite(cleanedWebsite);
    if (!normalized) {
      await sql`UPDATE automation_discovery_backlog SET status = 'consumed', consumed_at = NOW() WHERE id = ${row.id}`;
      continue;
    }

    const previouslyScanned = await findPreviouslyScannedWebsite(sql, normalized);
    if (previouslyScanned) {
      await sql`UPDATE automation_discovery_backlog SET status = 'consumed', consumed_at = NOW() WHERE id = ${row.id}`;
      continue;
    }

    const existing = await sql`SELECT id FROM automation_queue WHERE website_normalized = ${normalized} AND status IN ('queued','running') LIMIT 1`;
    if (existing.length) {
      await sql`UPDATE automation_discovery_backlog SET status = 'consumed', consumed_at = NOW() WHERE id = ${row.id}`;
      continue;
    }

    results.push({ id: row.id, website: cleanedWebsite });
  }
  return results;
}

async function markDiscoveryBacklogResults(sql, items, enqueueResults) {
  const resultByWebsite = new Map((enqueueResults || []).map(item => [item.website, item.status]));
  for (const item of items || []) {
    const status = resultByWebsite.get(item.website);
    if (status === 'queued') {
      // The candidate has left discovery staging and now belongs to the
      // automation queue. Do not leave a second active pipeline copy behind.
      await sql`UPDATE automation_discovery_backlog
        SET status = 'consumed', queued_at = COALESCE(queued_at, NOW()), consumed_at = NOW()
        WHERE id = ${item.id}`;
    } else if (status === 'previously_scanned' || status === 'duplicate' || status === 'invalid') {
      await sql`UPDATE automation_discovery_backlog SET status = 'consumed', consumed_at = NOW() WHERE id = ${item.id}`;
    }
  }
}

module.exports.getDiscoveryProviderPageState = getDiscoveryProviderPageState;
module.exports.recordDiscoveryProviderPageResult = recordDiscoveryProviderPageResult;
module.exports = {
  isPlatformHostedWebsite,
  recordDiscoveryPreparationRun, getLatestStrictDiscoveryPreparationRun,
  MIN_OPERATIONAL_SCAN_QUEUE_DEPTH, isOperationalScanQueueReady,
  getDiscoveryProviderPageState,
  recordDiscoveryProviderPageResult,
  getDiscoveryPageCursor,
  getNextDiscoveryPageCursor,
  claimPendingDiscoveryVerifications, getDiscoveryVerificationCandidate,
  reserveDiscoveryVerificationRequest, updateDiscoveryVerification,
  getDailyDiscoveryVerificationRequestCount,
  getSql, normalizeProspectWebsite, cleanProspectWebsite, historicalIdentityCandidates, saveDiscoveryMetadataToProspect, getQueueDepth, getFreshQueueDepth, getDailyScannedCount, getDailyQualifiedDiscoveryCount, recoverStaleAutomationRuns, claimNextDailyRun,
  getDiscoveryProviderState, reserveDiscoveryProvider, reserveDiscoveryHttpRequest, getDailyDiscoveryHttpRequestCount, recordDiscoveryProviderSuccess, recordDiscoveryProviderFailure, retryAfterMinutes,
  filterFreshDiscoveryCandidates,
  findShortlistProspectId,
  getDiscoveryStageState, setDiscoveryStageState, addDiscoveryBacklogCandidates, promoteFreshBacklogToQueue, drainDiscoveryBacklog, markDiscoveryBacklogResults,
  ensureAutomationSchema, enqueueWebsites, createRun, claimNextQueueItem,
  completeQueueItem, failQueueItem,
  isPermanentScanFailure, getRetryDelayMinutes, PERMANENT_SCAN_FAILURE_TYPES,
  addShortlistItem, addDueFollowUps, finishRun, recoverStaleQueueItems, markExhaustedFailures, findPreviouslyScannedWebsite
};
