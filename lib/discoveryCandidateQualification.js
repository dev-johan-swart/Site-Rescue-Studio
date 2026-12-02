const { normalizeWebsite } = require("./discoveryUrl");
const { cleanBusinessName } = require("./prospectIdentity");

const CHAIN_NAME_TOKENS = [
  "sasol", "engen", "shell", "spar", "savemor", "kfc", "nandos", "nando s",
  "ocean basket", "total energies", "totalenergies", "marriott", "protea hotels",
  "glasfit", "dischem", "clicks", "pick n pay", "checkers", "woolworths",
  "shoprite", "makro", "builders warehouse", "ackermans", "mr price",
  "truworths", "foschini", "edgars", "mcdonalds", "burger king", "steers",
  "debonaire", "spur", "wimpy", "chicken licken", "mc donald s", "roman s pizza",
  "hungry lion", "romans pizza", "fishaways", "pedros", "rocomamas",
  "mugg bean", "vida e caffe", "seattle coffee", "city lodge",
  "sun international", "tsogo sun", "radisson", "hilton", "holiday inn",
  "standard bank", "absa", "nedbank", "capitec", "investec", "discovery",
  "momentum", "old mutual", "sanlam", "vodacom", "mtn", "telkom", "cell c",
  "toyota", "volkswagen", "ford", "bmw", "mercedes", "audi", "hyundai", "kia",
  "nissan", "renault", "suzuki", "haval", "chery", "mahindra", "we buy cars",
  "motus", "avis", "hertz", "europcar", "safair", "airlink",
  "south african airways", "adidas", "regus", "sportscene", "f45 training",
  "cashbuild", "goldwagen", "cash crusaders", "freshstop", "sportsmans warehouse",
  "sterns", "incredible connection", "vans", "wework", "hellmann", "del forno",
  "pizza perfect", "john dory", "tiger wheel", "fabiani", "sleepmasters",
  "assupol", "american swiss", "markham", "crazy store", "tyremart", "superdry",
  "metropolitan", "radical storage", "location bank", "mann hummel",
  "jam clothing", "bootlegger", "side step", "beares", "totalsports",
  "flight centre", "build it", "footgear", "studio 88", "spectacle warehouse",
  "fs8", "hurley", "golftec", "talisman hire", "coricraft", "african bank",
  "poetry", "gelmar", "plumblink", "puma", "mediclinic", "harcourts",
  "alamo rent a car", "alamo", "tnt express", "tnt", "armani exchange",
  "armani", "bedzone", "afda", "jumbo", "four seasons", "cash carry",
  "imasfinance", "tymebank", "multiserv", "ok furniture", "lewis", "avbob",
  "rawson properties", "solidariteit", "nashua", "caltex", "courier guy",
  "church of jesus christ", "bmg", "mens clinic international", "ampath",
  "skipper bar", "fair price", "atlas finance", "astron energy", "usave",
  "bradlows", "mica", "ctm", "moneygram", "medirite",
  "united furniture outlets", "cosmopolitan projects"
];
const CHAIN_DOMAIN_ROOTS = [
  "sasol.co.za", "engen.co.za", "shell.com", "spar.co.za", "kfc.co.za",
  "nandos.co.za", "oceanbasket.com", "totalenergies.co.za", "marriott.com",
  "glasfit.com", "dischem.co.za", "clicks.co.za", "pnp.co.za", "checkers.co.za",
  "woolworths.co.za", "shoprite.co.za", "makro.co.za", "game.co.za",
  "builders.co.za", "ackermans.co.za", "mrprice.com", "truworths.co.za",
  "foschini.co.za", "mcdonalds.co.za", "burgerking.co.za", "steers.co.za",
  "spursteakranches.com", "wimpy.co.za", "chickenlicken.co.za", "hungrylion.co.za",
  "romanspizza.co.za", "fishaways.co.za", "pedros.co.za", "rocomamas.com",
  "muggandbean.co.za", "vidaecaffe.com", "seattlecoffeecompany.com",
  "citylodgehotels.com", "suninternational.com", "tsogosun.com",
  "radissonhotels.com", "hilton.com", "ihg.com", "fnb.co.za",
  "standardbank.co.za", "absa.co.za", "nedbank.co.za", "capitecbank.co.za",
  "investec.com", "discovery.co.za", "momentum.co.za", "oldmutual.co.za",
  "sanlam.co.za", "vodacom.co.za", "mtn.co.za", "telkom.co.za", "cellc.co.za",
  "toyota.co.za", "vw.co.za", "ford.co.za", "bmw.co.za", "mercedes-benz.co.za",
  "audi.co.za", "hyundai.co.za", "kia.co.za", "nissan.co.za", "renault.co.za",
  "suzukiauto.co.za", "haval.co.za", "chery.co.za", "mahindra.co.za",
  "webuycars.co.za", "motus.co.za", "avis.co.za", "hertz.co.za",
  "europcar.co.za", "safair.co.za", "flysaa.com", "airlink.co.za", "adidas.com",
  "regus.com", "sportscene.co.za", "f45training.com", "cashbuild.co.za",
  "goldwagen.com", "cashcrusaders.co.za", "freshstop.co.za",
  "sportsmanswarehouse.co.za", "sterns.co.za", "incredible.co.za",
  "sleepmasters.co.za", "assupol.co.za", "americanswiss.co.za", "markham.co.za",
  "crazystore.co.za", "tyremart.co.za", "superdry.com", "vans.co.za", "wework.com",
  "hellmann.com", "delforno.co.za", "pizzaperfect.co.za", "johndorys.com",
  "twt.co.za", "fabiani.co.za", "jamclothing.co.za", "bootlegger.coffee",
  "side-step.co.za", "beares.co.za", "totalsports.co.za", "metropolitan.co.za",
  "flightcentre.co.za", "buildit.co.za", "footgear.co.za", "studio-88.co.za",
  "spectaclewarehouse.co.za", "fs8.com", "radicalstorage.com", "mann-hummel.com",
  "hurley.co.za", "golftec.co.za", "locationbank.co", "talisman.co.za",
  "coricraft.co.za", "africanbank.co.za", "poetrystores.co.za", "gelmar.co.za",
  "plumblink.co.za", "puma.com", "mediclinic.co.za", "harcourts.co.za",
  "alamo.com", "tnt.com", "armani.com", "bedzone.co.za", "afda.co.za",
  "jumbo.co.za", "fourseasons.com", "tymebank.co.za", "okfurniture.co.za",
  "lewisstores.co.za", "avbob.co.za", "rawson.co.za", "solidariteit.co.za",
  "nashua.co.za", "caltex.co.za", "thecourierguy.co.za", "ampath.co.za",
  "astronenergy.co.za", "bradlows.co.za", "mica.co.za", "ctm.co.za",
  "moneygram.com", "medirite.co.za", "unitedfurnitureoutlets.co.za"
];
const STORE_LOCATOR_MARKERS = [
  "/store-finder", "/store-locator", "/find-a-store", "/branch-locator",
  "/service-stations/", "/locations/", "/location/", "/find-us",
  "/store-details", "/find-a-branch", "/our-stores", "/branches/", "/branch/",
  "/stores/", "/store/", "-locations/", "/our-branches/", "/branch-details",
  "/offices/"
];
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
function normalizeBusinessName(value) {
  return String(value || "").toLowerCase().replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ").trim().replace(/\s+/g, " ");
}
function isGenericBusinessName(value) {
  const normalized = normalizeBusinessName(value);
  return !normalized || GENERIC_BUSINESS_NAMES.has(normalized);
}
function isChainName(value) {
  const normalized = normalizeBusinessName(value);
  if (!normalized) return false;
  const padded = ` ${normalized} `;
  return CHAIN_NAME_TOKENS.some(token => padded.includes(` ${normalizeBusinessName(token)} `));
}
function isStoreLocatorWebsite(value) {
  try {
    const parsed = new URL(String(value || ""));
    const host = parsed.hostname.toLowerCase().replace(/^www\./, "");
    if (/^(stores?|locations?|branches?)\./.test(host)) return true;
    if (CHAIN_DOMAIN_ROOTS.some(root => host === root || host.endsWith(`.${root}`))) return true;
    return STORE_LOCATOR_MARKERS.some(marker => parsed.pathname.toLowerCase().includes(marker));
  } catch { return false; }
}
function isExcludedChainOrLocator(name, website) {
  return isChainName(name) || isStoreLocatorWebsite(website);
}
function qualifyDiscoveryCandidate(candidate, provider = "unknown") {
  const website = String(candidate?.website || "").trim();
  const normalized = normalizeWebsite(website);
  if (!normalized) return { eligible: false, reason: "website_missing_or_invalid" };
  if (isExcludedChainOrLocator(candidate?.name, website)) {
    return { eligible: false, reason: "excluded_chain_or_locator" };
  }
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
module.exports = {
  GENERIC_BUSINESS_NAMES, CHAIN_NAME_TOKENS, CHAIN_DOMAIN_ROOTS, STORE_LOCATOR_MARKERS,
  normalizeBusinessName, isGenericBusinessName, isChainName, isStoreLocatorWebsite,
  isExcludedChainOrLocator, qualifyDiscoveryCandidate
};
