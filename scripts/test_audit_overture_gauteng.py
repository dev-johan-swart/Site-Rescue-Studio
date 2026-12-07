import gzip
import json
import tempfile
import unittest
from pathlib import Path

import importlib.util

MODULE_PATH = Path(__file__).with_name("audit-overture-gauteng.py")
SPEC = importlib.util.spec_from_file_location("audit_overture_gauteng", MODULE_PATH)
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)
assess_feature = MODULE.assess_feature
audit = MODULE.audit
export_candidates = MODULE.export_candidates


def feature(name, website, source="meta", license="CDLA-Permissive-2.0", status="open"):
    return {
        "type": "Feature",
        "properties": {
            "id": "gers-1",
            "names": {"primary": name},
            "websites": [website] if website else [],
            "addresses": [{"locality": "Pretoria", "region": "ZA-GP", "country": "ZA"}],
            "sources": [{"dataset": source, "license": license}],
            "confidence": 0.92,
            "operating_status": status,
            "basic_category": "professional_service",
        },
    }


class OvertureAuditTests(unittest.TestCase):
    def test_accepts_named_website_with_gauteng_address_and_permissive_source(self):
        result = assess_feature(feature("Example Business", "https://example.co.za"))
        self.assertTrue(result["eligible"])
        self.assertEqual(result["city"], "Pretoria")
        self.assertEqual(result["hosts"], ["example.co.za"])

    def test_excludes_any_foursquare_provenance(self):
        item = feature("Example Business", "https://example.co.za")
        item["properties"]["sources"].append(
            {"dataset": "Foursquare", "license": "Apache-2.0"}
        )
        result = assess_feature(item)
        self.assertFalse(result["eligible"])
        self.assertEqual(result["provenance_reason"], "foursquare_source")

    def test_excludes_unknown_or_missing_licenses(self):
        result = assess_feature(
            feature("Example Business", "https://example.co.za", source="unknown", license="")
        )
        self.assertFalse(result["eligible"])
        self.assertEqual(result["provenance_reason"], "unapproved_or_missing_license")

    def test_excludes_social_links_and_closed_businesses(self):
        social = assess_feature(feature("Example Business", "https://facebook.com/example"))
        closed = assess_feature(feature("Closed Business", "https://closed.co.za", status="permanently_closed"))
        self.assertFalse(social["eligible"])
        self.assertFalse(closed["eligible"])

    def test_excludes_platform_hosted_business_sites(self):
        wix = assess_feature(feature("Example Business", "https://example.wixsite.com/home"))
        wordpress = assess_feature(feature("Example Business", "https://example.wordpress.com"))
        self.assertFalse(wix["eligible"])
        self.assertFalse(wordpress["eligible"])

    def test_accepts_independent_business_with_brand_metadata(self):
        item = feature("Little Oak Cafe", "https://littleoak.co.za")
        item["properties"]["brand"] = {"names": {"primary": "Little Oak"}}
        result = assess_feature(item)
        self.assertTrue(result["eligible"])
        self.assertTrue(result["has_brand"])
        self.assertEqual(result["brand_name"], "Little Oak")

    def test_excludes_known_chain_when_only_brand_metadata_identifies_chain(self):
        item = feature("Independent Local Outlet", "https://independent-outlet.co.za")
        item["properties"]["brand"] = {"names": {"primary": "SPAR"}}
        result = assess_feature(item)
        self.assertFalse(result["eligible"])
        self.assertTrue(result["excluded_chain_or_locator"])
        self.assertEqual(result["brand_name"], "SPAR")

    def test_excludes_brand_associated_chain_locations(self):
        item = feature("SPAR Roodeplaat", "https://www.spar.co.za/Store-Finder")
        item["properties"]["brand"] = {"names": {"primary": "SPAR"}}
        result = assess_feature(item)
        self.assertFalse(result["eligible"])
        self.assertTrue(result["has_brand"])
        self.assertEqual(result["brand_name"], "SPAR")

    def test_excludes_known_chain_names_domains_and_store_locator_pages(self):
        sasol = assess_feature(feature("Sasol Carletonville", "https://www.sasol.co.za/"))
        engen = assess_feature(feature("Independent Fuel Shop", "https://www.engen.co.za/store-details"))
        self.assertFalse(sasol["eligible"])
        self.assertTrue(sasol["excluded_chain_or_locator"])
        self.assertFalse(engen["eligible"])
        self.assertTrue(engen["excluded_chain_or_locator"])

    def test_excludes_additional_retail_and_franchise_chains(self):
        examples = [
            ("adidas Store Pretoria, Menlyn", "https://www.adidas.com/"),
            ("Regus - Pretoria, Brooklyn Bridge", "https://www.regus.com/en/za/2722"),
            ("F45 Training Silver Lakes", "https://f45training.com/za/studio/silverlakes/"),
            ("Cashbuild Soshanguve", "https://stores.cashbuild.co.za/gauteng/pretoria/shop-1"),
            ("Goldwagen Silverton", "https://www.goldwagen.com/store/goldwagen-silverton/"),
            ("Cash Crusaders Quagga Centre", "https://cashcrusaders.co.za/storedetails"),
            ("FreshStop Capital Park", "https://freshstop.co.za/"),
            ("Sportsmans Warehouse Atterbury", "https://www.sportsmanswarehouse.co.za/"),
            ("Sterns The Grove", "https://www.sterns.co.za/"),
            ("Incredible Kolonnade", "https://www.incredible.co.za/"),
        ]
        for name, website in examples:
            result = assess_feature(feature(name, website))
            self.assertFalse(result["eligible"], name)
            self.assertTrue(result["excluded_chain_or_locator"], name)

    def test_excludes_additional_multinational_and_franchise_brands(self):
        examples = [
            ("VANS Eastgate", "https://vans.co.za/"),
            ("R. STAHL South Africa", "https://r-stahl.com/en/global"),
            ("Hyde Johannesburg Rosebank", "https://hydehotels.com/home/johannesburg/"),
            ("WeWork The Link", "https://www.wework.com/en-ZA/buildings/the-link"),
            ("Hellmann Worldwide Logistics", "https://www.hellmann.com/"),
            ("Pizza Del Forno Glenanda", "https://www.delforno.co.za/stores/glenanda.html"),
            ("Pizza Perfect Garsfontein", "https://pizzaperfect.co.za/"),
            ("John Dory's Menlyn", "https://www.johndorys.com/"),
            ("Tiger Wheel & Tyre Menlyn", "https://stores.twt.co.za/details/menlyn"),
            ("Fabiani Sammy Marks", "https://www.fabiani.co.za/"),
        ]
        for name, website in examples:
            result = assess_feature(feature(name, website))
            self.assertFalse(result["eligible"], name)
            self.assertTrue(result["excluded_chain_or_locator"], name)

    def test_excludes_additional_platform_and_corporate_brands(self):
        examples = [
            ("Metropolitan Pretoria", "https://www.metropolitan.co.za/"),
            ("BEE Chamber", "https://www.bee.co.za/"),
            ("Vicinity Media Johannesburg", "https://vicinity.media/"),
            ("Location Bank Johannesburg", "https://locationbank.co/"),
            ("Radical Storage Park Station", "https://radicalstorage.com/luggage-storage/johannesburg/"),
        ]
        for name, website in examples:
            result = assess_feature(feature(name, website))
            self.assertFalse(result["eligible"], name)
            self.assertTrue(result["excluded_chain_or_locator"], name)

    def test_excludes_more_national_retail_and_service_brands(self):
        examples = [
            ("JAM Clothing Station Square", "https://www.jamclothing.co.za/"),
            ("Bootlegger Linton's Corner", "https://www.bootlegger.coffee/pages/our-restaurants"),
            ("Side Step Sammy Marks", "https://www.side-step.co.za/"),
            ("Beares Pretoria", "https://beares.co.za/"),
            ("Totalsports Sunny Park", "https://www.totalsports.co.za/"),
            ("Flight Centre Kolonnade", "https://www.flightcentre.co.za/"),
            ("Build it Bon Accord", "https://www.buildit.co.za/"),
            ("Footgear Station Square", "https://www.footgear.co.za/"),
            ("Studio 88 Sunnypark", "https://www.studio-88.co.za/"),
            ("FS8 Craighall", "https://fs8.com/studio/craighall/"),
            ("Radical Storage Park Station", "https://radicalstorage.com/luggage-storage/johannesburg/"),
            ("MANN+HUMMEL", "https://www.mann-hummel.com/"),
            ("Hurley Fourways", "https://www.hurley.co.za/"),
            ("GOLFTEC Johannesburg", "https://golftec.co.za/golf-lessons/johannesburg"),
        ]
        for name, website in examples:
            result = assess_feature(feature(name, website))
            self.assertFalse(result["eligible"], name)
            self.assertTrue(result["excluded_chain_or_locator"], name)

    def test_excludes_newly_observed_chain_and_corporate_candidates(self):
        examples = [
            ("Talisman Hire Gezina", "https://www.talisman.co.za/gauteng/pretoria/talisman-hire-gezina"),
            ("Coricraft Brooklyn", "https://www.coricraft.co.za/"),
            ("African Bank Station Square", "https://www.africanbank.co.za/en/home/"),
            ("Poetry Menlyn Park", "https://www.poetrystores.co.za/"),
            ("Gelmar Silverton", "https://www.gelmar.co.za/"),
            ("Plumblink Brooklyn", "https://www.plumblink.co.za/"),
            ("PUMA Atterbury", "https://za.puma.com/"),
            ("Mediclinic Denmar", "https://www.mediclinic.co.za/en/denmar/home.html"),
            ("Harcourts Titans", "https://www.harcourts.co.za/branches/harcourts-titans/85/"),
            ("Alamo Rent A Car", "https://www.alamo.com/en/car-rental-locations/za/johannesburg.html"),
            ("TNT Express", "https://www.tnt.com/express/en_za/site/home.html"),
            ("AX Armani Exchange", "https://locations.armani.com/ax-armani-exchange/south-africa/"),
            ("Bedzone Daveyton Mall", "https://shop.bedzone.co.za/stores/shop-n53-daveyton-mall/"),
            ("AFDA Johannesburg", "https://www.afda.co.za/"),
            ("Jumbo Cash and Carry", "https://www.jumbo.co.za/"),
            ("Four Seasons Cellar Door", "https://www.fourseasons.com/johannesburg/meetings-and-events/"),
            ("Candi & Co", "https://stores.candiandco.co.za/gauteng/johannesburg/chilli-lane/"),
        ]
        for name, website in examples:
            result = assess_feature(feature(name, website))
            self.assertFalse(result["eligible"], name)
            self.assertTrue(result["excluded_chain_or_locator"], name)

    def test_excludes_observed_financial_retail_and_service_chain_candidates(self):
        examples = [
            ("iMasFinance Carletonville", "https://www.imasfinance.co.za/"),
            ("TymeBank Kiosk PNP", "https://www.tymebank.co.za/"),
            ("Multiserv Carletonville", "https://multiserv.co.za/"),
            ("OK Furniture Carletonville", "https://www.okfurniture.co.za/"),
            ("Lewis Carletonville", "https://lewisstores.co.za/"),
            ("AVBOB Funeral Service", "https://www.avbob.co.za/our-branches/branch-details"),
            ("Rawson Properties Carletonville", "https://rawson.co.za/offices/"),
            ("Nashua Carletonville", "https://location.nashua.co.za/gauteng/carletonville"),
            ("Caltex Hanro Service Station", "https://caltex.co.za/"),
            ("The Courier Guy Carletonville", "https://thecourierguy.co.za/"),
            ("Ampath Carletonville Care Centre", "https://www.ampath.co.za/"),
            ("Skipper Bar Carletonville", "https://www.skipperbar.co.za/"),
            ("Fair Price Carletonville", "https://www.fairprice.co.za/"),
            ("Astron Energy Carletonville", "https://www.astronenergy.co.za/"),
            ("BMG Carletonville", "https://bmgworld.net/"),
        ]
        for name, website in examples:
            result = assess_feature(feature(name, website))
            self.assertFalse(result["eligible"], name)
            self.assertTrue(result["excluded_chain_or_locator"], name)

    def test_excludes_generic_branch_and_location_hosts_and_paths(self):
        examples = [
            ("Independent Branch", "https://location.example.co.za/pretoria"),
            ("Independent Branch", "https://branch.example.co.za/pretoria"),
            ("Independent Branch", "https://example.co.za/our-branches/pretoria"),
            ("Independent Branch", "https://example.co.za/branch-details?id=123"),
            ("Independent Branch", "https://example.co.za/offices/pretoria"),
        ]
        for name, website in examples:
            result = assess_feature(feature(name, website))
            self.assertFalse(result["eligible"], website)
            self.assertTrue(result["excluded_chain_or_locator"], website)

    def test_excludes_newly_observed_retail_and_location_brands(self):
        examples = [
            ("Usave Fochville", "https://www.usave.co.za/"),
            ("Bradlows Randfontein", "https://www.bradlows.co.za/"),
            ("Lorson's Mica Hardware", "https://www.mica.co.za/"),
            ("CTM Protea Glen", "https://www.ctm.co.za/"),
            ("MoneyGram Protea Glen", "https://www.moneygram.com/r/za/en"),
            ("MediRite Protea Glen", "https://www.medirite.co.za/"),
            ("UFO Protea Glen", "https://www.unitedfurnitureoutlets.co.za/"),
            ("Cosmopolitan Projects", "https://www.cosmo.co.za/star-village/"),
        ]
        for name, website in examples:
            result = assess_feature(feature(name, website))
            self.assertFalse(result["eligible"], name)
            if name == "UFO Protea Glen":
                # This URL is excluded at host validation before chain classification.
                self.assertEqual(result["hosts"], [])
            else:
                self.assertTrue(result["excluded_chain_or_locator"], name)

    def test_excludes_medical_directory_websites_as_non_business_sites(self):
        item = feature("Dr Example", "https://www.medpages.info/sf/index.php")
        result = assess_feature(item)
        self.assertFalse(result["eligible"])
        self.assertEqual(result["hosts"], [])

    def test_excludes_store_and_branch_subdomains_even_when_brand_name_varies(self):
        examples = [
            ("Independent Salon Profile", "https://stores.example.co.za/johannesburg/branch-1"),
            ("Independent Office", "https://locations.example.co.za/za/pretoria"),
            ("Independent Workshop", "https://branches.example.co.za/gauteng/pretoria"),
            ("Independent Retailer", "https://example.co.za/pretoria/branches/branch-1"),
            ("Independent Retailer", "https://example.co.za/pretoria/stores/shop-1"),
        ]
        for name, website in examples:
            result = assess_feature(feature(name, website))
            self.assertFalse(result["eligible"], website)
            self.assertTrue(result["excluded_chain_or_locator"], website)

    def test_excludes_additional_south_african_retail_chains(self):
        examples = [
            ("@home Montana", "https://www.home.co.za/"),
            ("Sleepmasters Soshanguve", "https://www.sleepmasters.co.za/"),
            ("Assupol Pretoria City Centre", "https://www.assupol.co.za/"),
            ("American Swiss Sammy Marks", "https://www.americanswiss.co.za/home/"),
            ("Markham Sunny Park", "https://www.markham.co.za/"),
            ("The Crazy Store Bougaineville", "https://www.crazystore.co.za/"),
            ("Tyremart Randpark Ridge", "https://www.tyremart.co.za/randpark-ridge/"),
            ("Superdry Bedfordview", "https://stores.superdry.com/za/johannesburg/43-bradford-rd"),
        ]
        for name, website in examples:
            result = assess_feature(feature(name, website))
            self.assertFalse(result["eligible"], name)
            self.assertTrue(result["excluded_chain_or_locator"], name)
        total = assess_feature(feature("TotalEnergies Newlands Service Station", "https://www.budgetgas.co.za/"))
        self.assertFalse(total["eligible"])
        self.assertTrue(total["excluded_chain_or_locator"])

    def test_requires_an_explicit_high_confidence_score(self):
        item = feature("Example Business", "https://example.co.za")
        item["properties"]["confidence"] = None
        self.assertFalse(assess_feature(item)["eligible"])

    def test_excludes_places_outside_gauteng_even_inside_the_bounding_box(self):
        item = feature("North West Business", "https://example.co.za")
        item["properties"]["addresses"][0]["region"] = "ZA-NW"
        self.assertFalse(assess_feature(item)["eligible"])

    def test_accepts_common_gauteng_region_aliases(self):
        for region in ("GP", "Gauteng", "GAUTENG", "ZA-GT", "Tshwane"):
            item = feature("Gauteng Business", "https://example.co.za")
            item["properties"]["addresses"][0]["region"] = region
            self.assertTrue(assess_feature(item)["eligible"], region)

    def test_streams_geojson_sequence_and_counts_unique_hosts(self):
        records = [
            feature("One", "https://www.example.co.za"),
            feature("Two", "https://example.co.za"),
            feature("Foursquare", "https://four.co.za", source="Foursquare", license="Apache-2.0"),
        ]
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "places.geojsonseq"
            path.write_text("\n".join(json.dumps(item) for item in records), encoding="utf-8")
            result = audit(path)
        self.assertEqual(result["counts"]["features"], 3)
        self.assertEqual(result["counts"]["eligible"], 2)
        self.assertEqual(result["unique_website_hosts_all_sources"], 2)
        self.assertEqual(result["eligible_unique_website_hosts"], 1)
        self.assertEqual(result["counts"]["excluded_foursquare"], 1)


    def test_exports_one_gzipped_candidate_per_unique_host_with_provenance(self):
        records = [
            feature("Pretoria Example", "https://www.example.co.za"),
            feature("Centurion Example", "https://example.co.za"),
            feature("Foursquare Example", "https://four.co.za", source="Foursquare", license="Apache-2.0"),
        ]
        records[0]["id"] = "gers-pretoria"
        records[1]["id"] = "gers-centurion"
        with tempfile.TemporaryDirectory() as folder:
            input_path = Path(folder) / "places.geojsonseq"
            output_path = Path(folder) / "gauteng.jsonl.gz"
            input_path.write_text("\n".join(json.dumps(item) for item in records), encoding="utf-8")
            exported = export_candidates(input_path, output_path)
            with gzip.open(output_path, "rt", encoding="utf-8") as stream:
                candidates = [json.loads(line) for line in stream if line.strip()]
        self.assertEqual(exported, 1)
        self.assertEqual(len(candidates), 1)
        self.assertEqual(candidates[0]["website_normalized"], "example.co.za")
        self.assertEqual(candidates[0]["source"], "overture_maps")
        self.assertTrue(candidates[0]["locationEvidence"]["sources"])
        self.assertNotIn("phone", candidates[0])
        self.assertNotIn("email", candidates[0])


if __name__ == "__main__":
    unittest.main()
