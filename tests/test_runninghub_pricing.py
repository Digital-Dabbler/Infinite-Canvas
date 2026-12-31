# -*- coding: utf-8 -*-
"""RunningHub 价格链路测试：模型名匹配 + 官网价清洗 + main.py 账本集成。

全部离线、不触网。账本逻辑本身由 ``test_runninghub_cost_book.py`` 覆盖，
这里锁的是“名字能不能对上”“官网价能不能读进来”“账本能不能正确落盘/读取”。
"""

import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import main
import runninghub_cost_book as cb
import runninghub_pricing as rp

ROOT = Path(__file__).resolve().parents[1]


class ModelKeyExpansionTests(unittest.TestCase):
    """画布模型 ID → 官网 SKU 候选键。"""

    def test_plain_endpoint_is_returned_as_is(self):
        self.assertEqual(
            rp.model_price_keys("rhart-image-g-2/image-to-image"),
            ["rhart-image-g-2/image-to-image"],
        )

    def test_channel_suffix_expands_to_sku_path(self):
        keys = rp.model_price_keys("nano-banana/text-to-image-channel-low-price")
        self.assertEqual(keys[0], "nano-banana/text-to-image-channel-low-price")
        self.assertIn("nano-banana/text-to-image/economy", keys)

    def test_official_stable_suffix_expands_to_stable(self):
        keys = rp.model_price_keys("kling-v4/text-to-video-official-stable")
        self.assertIn("kling-v4/text-to-video/stable", keys)

    def test_sku_path_is_not_rewritten_to_the_other_tier(self):
        # 曾经的 bug：economy 版被补出 /stable 键，于是渠道低价版撞上官方价。
        keys = rp.model_price_keys("gpt-image-2.5/flare/text-to-image/economy")
        self.assertEqual(keys, ["gpt-image-2.5/flare/text-to-image/economy"])

    def test_empty_model_id_has_no_keys(self):
        self.assertEqual(rp.model_price_keys(""), [])
        self.assertEqual(rp.model_price_keys(None), [])

    def test_lookup_keys_keep_original_first(self):
        keys = main.runninghub_price_lookup_keys("model", "nano-banana/text-to-image-channel-low-price")
        self.assertEqual(keys[0], "nano-banana/text-to-image-channel-low-price")
        self.assertGreater(len(keys), 1)


class LooseNameMatchTests(unittest.TestCase):
    """只收敛写法，跨型号不借价。"""

    def test_only_spelling_differences_are_matched(self):
        candidates = ["rhart-image-g-2/image-to-image", "rhart-image-g-2/text-to-image"]
        self.assertEqual(
            rp.loose_model_keys(["rhart-image-g-2/img2img"], candidates),
            ["rhart-image-g-2/img2img"],
        )

    def test_different_models_never_borrow_prices(self):
        candidates = ["seedream-v5.5/text-to-image"]
        self.assertEqual(rp.loose_model_keys(["dola-seedream-v5.5/text-to-image"], candidates), [])

    def test_exact_candidates_are_not_reported_as_loose_matches(self):
        candidates = ["rhart-image-g-2/image-to-image"]
        self.assertEqual(rp.loose_model_keys(list(candidates), candidates), [])

    def test_empty_inputs_are_safe(self):
        self.assertEqual(rp.loose_model_keys([], ["x/y"]), [])
        self.assertEqual(rp.loose_model_keys(["x/y"], []), [])


class SiteAndMoneyTests(unittest.TestCase):
    def test_site_maps_to_its_own_currency(self):
        self.assertEqual(rp.site_key("https://www.runninghub.ai"), "ai")
        self.assertEqual(rp.site_currency("https://www.runninghub.ai"), "USD")
        self.assertEqual(rp.site_key("https://www.runninghub.cn"), "cn")
        self.assertEqual(rp.site_currency("https://www.runninghub.cn"), "CNY")

    def test_money_rejects_invalid_values(self):
        self.assertEqual(rp.as_money("0.068"), 0.068)
        self.assertIsNone(rp.as_money("abc"))
        self.assertIsNone(rp.as_money(-1))
        self.assertIsNone(rp.as_money(float("nan")))


class OfficialPriceNormalizationTests(unittest.TestCase):
    def test_single_site_payload_is_normalized(self):
        raw = {
            "models": {
                "nano-banana/text-to-image/economy": {
                    "unit_cny": 0.19,
                    "currency": "USD",
                    "billing": "fixed",
                    "price_text": "$0.027",
                }
            }
        }
        models = rp.normalize_official_prices(raw, site="ai")
        entry = models["nano-banana/text-to-image/economy"]
        self.assertEqual(entry["unit"], 0.19)
        self.assertEqual(entry["currency"], "USD")
        self.assertEqual(entry["billing"], "fixed")

    def test_models_by_site_prefers_requested_site(self):
        raw = {
            "models_by_site": {
                "cn": {"x/y": {"unit_cny": 1.0, "currency": "CNY"}},
                "ai": {"x/y": {"unit_cny": 0.15, "currency": "USD"}},
            }
        }
        self.assertEqual(rp.normalize_official_prices(raw, site="cn")["x/y"]["unit"], 1.0)
        self.assertEqual(rp.normalize_official_prices(raw, site="ai")["x/y"]["unit"], 0.15)

    def test_tier_notes_become_label_money_pairs(self):
        raw = {
            "models": {
                "x/y": {
                    "unit_cny": 0.016,
                    "currency": "USD",
                    "notes": {"≤2.36MP": 0.016, ">2.36MP": 0.081},
                }
            }
        }
        entry = rp.normalize_official_prices(raw, site="ai")["x/y"]
        self.assertEqual(entry["tiers"], {"≤2.36MP": 0.016, ">2.36MP": 0.081})

    def test_invalid_price_entries_are_dropped(self):
        raw = {"models": {"bad/model": {"unit_cny": 0}, "also/bad": {"unit_cny": "abc"}}}
        self.assertEqual(rp.normalize_official_prices(raw, site="ai"), {})


class OfficialPriceTableTests(unittest.TestCase):
    """仓库内置的官网价表必须真的能读到价，否则估价永远停在“费用待定”。"""

    @classmethod
    def setUpClass(cls):
        cls.raw = json.loads(
            (ROOT / "static" / "runninghub" / "official_prices.json").read_text(encoding="utf-8")
        )

    def test_repair_economy_prices(self):
        entry = rp.normalize_official_prices(self.raw, site="ai")["Nano Banana 3 Edit Economy"]
        for res, price in [("1K", .02), ("2K", .02), ("4K", .05), ("8K", .15)]:
            quote = cb.estimate({"official": entry}, quantity=1, res=res)
            self.assertEqual(quote["amount"], price)
            self.assertEqual(quote["currency"], "USD")

    def test_ai_site_prices_are_real_usd(self):
        ai_models = rp.normalize_official_prices(self.raw, site="ai")
        entry = ai_models.get("gpt-image-2.0/text-to-image-channel-low-price")
        self.assertIsNotNone(entry, "国际站渠道版 gpt-image-2.0 必须能查到价")
        self.assertEqual(entry["currency"], "USD")
        self.assertEqual(entry["unit"], 0.015)

    def test_cn_site_prefers_renminbi_entries(self):
        # 国内站表里若某个 SKU 只有国际站条目（跨站补位），保留其 USD 币种原值，
        # 由上层按汇率换算；但只要有 CNY 版本就必须优先用 CNY。
        cn_models = rp.normalize_official_prices(self.raw, site="cn")
        self.assertTrue(cn_models, "国内站价表不能为空")
        cny = [key for key, entry in cn_models.items() if entry["currency"] == "CNY"]
        self.assertTrue(cny, "国内站必须有人民币条目")
        by_site = self.raw["models_by_site"]
        shared = set(by_site.get("cn") or {}) & set(by_site.get("ai") or {})
        self.assertTrue(shared, "内置价表应存在两岸都有价的 SKU，用于验证优先级")
        sample = sorted(shared)[0]
        self.assertEqual(cn_models[sample]["currency"], "CNY")


class CostBookPersistenceTests(unittest.TestCase):
    """main.py 侧的账本读写：写盘、再读回来必须保持一致。"""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.book_path = Path(self.tmp.name) / "runninghub_costs.json"
        patches = [
            patch.object(main, "RUNNINGHUB_COST_BOOK_FILE", str(self.book_path)),
            patch.object(main, "RUNNINGHUB_ESTIMATE_CACHE", {}),
            patch.object(main, "runninghub_profile_currency", lambda pid: "USD"),
            patch.object(main, "runninghub_profile_base_url", lambda pid: "https://www.runninghub.ai"),
            patch.object(main, "runninghub_profile_ids", lambda: ["test-group"]),
            patch.object(main, "api_profile_by_id", lambda pid: None),
            patch.object(main, "load_runninghub_official_prices", lambda site=None: {}),
        ]
        for item in patches:
            item.start()
            self.addCleanup(item.stop)

    def test_missing_book_reads_as_empty(self):
        book = main.load_runninghub_cost_book()
        self.assertEqual(book["entries"], {})

    def test_recorded_cost_round_trips(self):
        main.record_runninghub_observed_cost(
            "test-group", "model", "seedream-v5.5/layer-decomposition", 0.068,
            prompt_chars="短" * 120, event_id="evt-1",
        )
        raw = json.loads(self.book_path.read_text(encoding="utf-8"))
        key = cb.cost_key("test-group", "model", "seedream-v5.5/layer-decomposition")
        self.assertIn(key, raw["entries"])
        samples = raw["entries"][key]["observed"]["samples"]
        self.assertEqual(samples[0]["amount"], 0.068)
        self.assertEqual(samples[0]["bucket"], "short")

    def test_zero_cost_is_ignored(self):
        main.record_runninghub_observed_cost("test-group", "model", "x/y", 0)
        self.assertEqual(main.load_runninghub_cost_book()["entries"], {})

    def test_saved_book_is_normalized_on_write(self):
        book = main.load_runninghub_cost_book()
        book["entries"][cb.cost_key("test-group", "model", "x/y")] = {
            "observed": {"samples": [{"amount": 0.5, "bucket": "short", "at": 1.0}]}
        }
        saved = main.save_runninghub_cost_book(book)
        entry = saved["entries"][cb.cost_key("test-group", "model", "x/y")]
        self.assertEqual(entry["observed"]["count"], 1)


class EstimateForProfileTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.book_path = Path(self.tmp.name) / "runninghub_costs.json"
        patches = [
            patch.object(main, "RUNNINGHUB_COST_BOOK_FILE", str(self.book_path)),
            patch.object(main, "RUNNINGHUB_ESTIMATE_CACHE", {}),
            patch.object(main, "runninghub_profile_currency", lambda pid: "USD"),
            patch.object(main, "runninghub_profile_base_url", lambda pid: "https://www.runninghub.ai"),
            patch.object(main, "runninghub_profile_ids", lambda: ["test-group"]),
            patch.object(main, "load_runninghub_official_prices", lambda site=None: {}),
        ]
        for item in patches:
            item.start()
            self.addCleanup(item.stop)

    def test_no_evidence_returns_pending_not_a_made_up_number(self):
        result = main.runninghub_estimate_for_profile("test-group", "model", "unknown/model")
        self.assertEqual(result["source"], cb.SOURCE_UNKNOWN)
        self.assertIsNone(result["amount"])

    def test_observed_prompt_length_selects_the_bucket(self):
        endpoint = "seedream-v5.5/layer-decomposition"
        for amount, prompt in (("0.05", "短" * 100), ("0.05", "短" * 120), ("0.05", "短" * 150), ("0.02", "中" * 1500), ("0.02", "中" * 1600), ("0.02", "中" * 1700)):
            main.record_runninghub_observed_cost("test-group", "model", endpoint, amount, prompt_chars=prompt)
        short = main.runninghub_estimate_for_profile("test-group", "model", endpoint, prompt_chars="短" * 80)
        medium = main.runninghub_estimate_for_profile("test-group", "model", endpoint, prompt_chars="中" * 1200)
        self.assertEqual(short["source"], cb.SOURCE_OBSERVED)
        self.assertEqual(short["amount"], 0.05)
        self.assertEqual(medium["amount"], 0.02)

    def test_estimate_after_recording_does_not_deadlock(self):
        # 记录实扣会拿着 RUNNINGHUB_PRICING_LOCK 写盘；紧接着估价若也抢这把锁，
        # 普通 Lock 不可重入，整个请求会永久卡住（只有超时才会暴露）。
        main.record_runninghub_observed_cost("test-group", "model", "x/y", 0.5, prompt_chars="短" * 10)
        result = main.runninghub_estimate_for_profile("test-group", "model", "x/y", prompt_chars="短" * 10)
        self.assertEqual(result["source"], cb.SOURCE_OBSERVED)

    def test_observed_beats_manual_and_manual_stays_as_reference(self):
        # 用户定的规则是“永远以实测为准”：手工价不再盖过真实扣费，只留一份参考。
        endpoint = "seedream-v5.5/layer-decomposition"
        main.record_runninghub_observed_cost("test-group", "model", endpoint, 0.068, prompt_chars="短" * 100)
        entry = main.runninghub_cost_entry("test-group", "model", endpoint)
        self.assertIsNotNone(entry)
        book = main.load_runninghub_cost_book()
        key = cb.cost_key("test-group", "model", endpoint)
        book["entries"][key] = cb.with_manual(book["entries"][key], {"unit": 0.2, "billing": "fixed", "currency": "USD"})
        main.save_runninghub_cost_book(book)
        result = main.runninghub_estimate_for_profile("test-group", "model", endpoint, prompt_chars="短" * 100)
        self.assertEqual(result["source"], cb.SOURCE_OBSERVED)
        self.assertEqual(result["amount"], 0.068)
        # 手工价仍在，只作对照，不覆盖实扣。
        self.assertEqual(result["manual"]["amount"], 0.2)


class PromptCharsTests(unittest.TestCase):
    def test_prompt_chars_are_read_from_event_params(self):
        self.assertEqual(main.runninghub_prompt_chars_for_event({"params": {"promptChars": 321}}), 321)
        self.assertEqual(main.runninghub_prompt_chars_for_event({"prompt_chars": "45"}), 45)
        self.assertIsNone(main.runninghub_prompt_chars_for_event({}))


if __name__ == "__main__":
    unittest.main()