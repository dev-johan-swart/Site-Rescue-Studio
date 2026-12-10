const { normalizeWebsite } = require("./discoveryUrl");

function isAllowedScannedDestination(scanData, originalWebsite) {
  const destination = scanData?.finalUrl || scanData?.url || originalWebsite;
  if (!normalizeWebsite(destination)) return false;

  try {
    const parsed = new URL(String(destination));
    const path = parsed.pathname.toLowerCase();
    if (/\/(?:product-category|category)\//.test(path)) return false;
    if (/\/(?:cgi-sys\/suspendedpage(?:\.cgi)?|suspendedpage(?:\.cgi)?|parked|parking|domain-for-sale|for-sale)(?:\/|$)/i.test(path)) {
      return false;
    }

    const identityText = [
      scanData?.metadata?.title,
      scanData?.title,
      scanData?.businessEvidence?.companyName,
      scanData?.businessEvidence?.discovery?.businessName
    ].filter(Boolean).join(" ").toLowerCase();

    if (/\b(?:account suspended|website suspended|hosting account suspended|domain parked|parked domain|domain for sale|buy this domain)\b/.test(identityText)) {
      return false;
    }
  } catch {
    return false;
  }

  return true;
}

module.exports = { isAllowedScannedDestination };
