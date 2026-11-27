# -*- coding: utf-8 -*-
"""RunningHub 费用账本的纯逻辑测试（不导入 main.py，不触网）。

锁的是用户 m00413 定下的三条硬规则：

1. 标准模型的实际扣费只认 ``thirdPartyConsumeMoney``（``consumeMoney`` 为 null），
   **两个字段永不相加**；
2. 实扣按提示词长度分桶，某档没样本时退回全部样本并标注，绝不拿别的档顶替；
3. 取值顺序 手工价 → 实扣 → 官方价，手工价只覆盖估算。
"""

import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import runninghub_cost_book as cb


# 用户贴出的真实控制台回执（taskId 2125493445271130113，seedream-v5.5/layer-decomposition）。
# 标准模型的 consumeMoney / consumeCoins 都是 null，只有 thirdPartyConsumeMoney 有值。
REAL_STANDARD_MODEL_USAGE = {
    "consumeMoney": None,
    "consumeCoins": None,
    "taskCostTime": "0",
    "thirdPartyConsumeMoney": "0.068",
}


class ConsumeMoneyTests(unittest.TestCase):
    """真实回执解析：方向写反就会把所有标准模型记成“没拿到钱”。"""

    def test_standard_model_cost_comes_from_third_party(self):
        self.assertEqual(cb.money_from_usage(REAL_STANDARD_MODEL_USAGE), 0.068)

    def test_null_consume_money_does_not_hide_third_party(self):
        # 曾经的 bug：只读 consumeMoney，于是 null 被当成“没有扣费”，样本永远记不下来。
        self.assertIsNone(cb.money_from_usage({"consumeMoney": None}))
        self.assertEqual(cb.money_from_usage({"consumeMoney": None, "thirdPartyConsumeMoney": 0.5}), 0.5)

    def test_two_fields_are_never_summed(self):
        # 相加会把实扣记成两倍，是最隐蔽也最伤人的错。
        self.assertEqual(
            cb.money_from_usage({"consumeMoney": 0.3, "thirdPartyConsumeMoney": 0.068}), 0.068
        )

    def test_no_money_at_all_returns_none(self):
        self.assertIsNone(cb.money_from_usage({"consumeMoney": None, "thirdPartyConsumeMoney": None}))
        self.assertIsNone(cb.money_from_usage({"consumeMoney": "", "thirdPartyConsumeMoney": "null"}))
        self.assertIsNone(cb.money_from_usage(None))
        self.assertIsNone(cb.money_from_usage({}))

    def test_zero_cost_is_not_recorded(self):
        # 失败任务可能回 0；0 元样本会污染中位数，必须当没拿到。
        self.assertIsNone(cb.money_from_usage({"thirdPartyConsumeMoney": 0}))

    def test_usage_from_response_finds_nested_payload(self):
        self.assertEqual(cb.usage_from_response({"data": {"usage": REAL_STANDARD_MODEL_USAGE}}), REAL_STANDARD_MODEL_USAGE)
        self.assertEqual(cb.usage_from_response(REAL_STANDARD_MODEL_USAGE), REAL_STANDARD_MODEL_USAGE)
        self.assertIsNone(cb.usage_from_response({"data": {}}))
        self.assertIsNone(cb.usage_from_response(None))

    def test_usage_from_response_reads_task_usage_list(self):
        # /openapi/v2/query 回执里 usage 常挂在 taskUsageList[0].usage 上。
        payload = {"taskUsageList": [{"usage": REAL_STANDARD_MODEL_USAGE}]}
        self.assertEqual(cb.usage_from_response(payload), REAL_STANDARD_MODEL_USAGE)


class PromptBucketTests(unittest.TestCase):
    def test_buckets_follow_prompt_length(self):
        self.assertEqual(cb.prompt_bucket(""), "short")
        self.assertEqual(cb.prompt_bucket("短" * 499), "short")
        self.assertEqual(cb.prompt_bucket("中" * 500), "medium")
        self.assertEqual(cb.prompt_bucket("中" * 1999), "medium")
        self.assertEqual(cb.prompt_bucket("长" * 2000), "large")

    def test_unknown_length_is_not_guessed(self):
        # 拿不到提示词长度时必须留空，绝不猜成某一档。
        self.assertEqual(cb.prompt_bucket(None), "")
        self.assertEqual(cb.prompt_bucket("   "), "short")

    def test_character_count_is_accepted_as_well_as_text(self):
        # 传字数（int）时必须按字数分桶：len(str(1200)) == 4 会把长提示词错记成 short。
        self.assertEqual(cb.prompt_bucket(1200), "medium")
        self.assertEqual(cb.prompt_bucket("中" * 1200), "medium")
        self.assertEqual(cb.prompt_bucket(3000), "large")
        self.assertEqual(cb.prompt_bucket(0), "short")

    def test_labels_are_human_readable(self):
        self.assertTrue(cb.prompt_bucket_label("short"))
        self.assertTrue(cb.prompt_bucket_label("large"))


class ResolutionBucketTests(unittest.TestCase):
    """分辨率优先分桶——修的就是“1k/2k/4k 价格都一样”那个 bug。"""

    def test_labels_map_to_official_tiers(self):
        self.assertEqual(cb.resolution_bucket("1k"), "1k")
        self.assertEqual(cb.resolution_bucket("2K"), "2k")
        self.assertEqual(cb.resolution_bucket("4k"), "4k")
        self.assertEqual(cb.resolution_bucket("8k"), "8k")

    def test_pixel_sizes_map_to_the_nearest_tier(self):
        self.assertEqual(cb.resolution_bucket("1024x1024"), "1k")
        self.assertEqual(cb.resolution_bucket("1280x720"), "1k")
        self.assertEqual(cb.resolution_bucket("2048x2048"), "2k")
        self.assertEqual(cb.resolution_bucket("4096x4096"), "4k")
        self.assertEqual(cb.resolution_bucket("7680x4320"), "8k")

    def test_auto_is_its_own_bucket(self):
        # 自动档由平台决定分辨率，扣费不属于任何一档；不能退化成提示词桶。
        self.assertEqual(cb.resolution_bucket("auto"), "auto")
        self.assertEqual(cb.resolution_bucket(" Auto "), "auto")
        self.assertEqual(cb.sample_bucket("auto", 10), "auto")

    def test_unreadable_labels_fall_back_to_prompt_length(self):
        self.assertEqual(cb.resolution_bucket("__custom_dimensions__"), "")
        self.assertEqual(cb.resolution_bucket("adaptive"), "")
        self.assertEqual(cb.sample_bucket("__custom_dimensions__", 10), "short")
        self.assertEqual(cb.sample_bucket(None, 1200), "medium")

    def test_resolution_wins_over_prompt_length(self):
        self.assertEqual(cb.sample_bucket("2k", 10), "2k")
        self.assertEqual(cb.sample_bucket("2048x2048", 3000), "2k")

    def test_samples_in_different_resolutions_do_not_share_a_median(self):
        # 官网 1k=$0.03、2k=$0.04；两个档位各自取自己的中位数，不能混算成 0.03。
        entry = None
        for _ in range(3):
            entry = cb.apply_observed(entry, 0.03, cb.sample_bucket("1k", 20), 1.0, "USD")
        for _ in range(2):
            entry = cb.apply_observed(entry, 0.04, cb.sample_bucket("2k", 20), 2.0, "USD")
        one_k = cb.observed_result(entry, bucket="1k")
        two_k = cb.observed_result(entry, bucket="2k")
        self.assertAlmostEqual(one_k["amount"], 0.03)
        self.assertAlmostEqual(two_k["amount"], 0.04)

    def test_resolution_without_samples_does_not_borrow_another_tier(self):
        # 只跑过 1k 时问 4k，必须说“没有”而不是拿 1k 的 0.03 顶替（会低报一个数量级）。
        entry = None
        for _ in range(3):
            entry = cb.apply_observed(entry, 0.03, "1k", 1.0, "USD")
        self.assertIsNone(cb.observed_result(entry, bucket="4k"))

    def test_estimate_falls_back_to_the_official_tier(self):
        entry = {"observed": {"samples": [{"amount": 0.03, "bucket": "1k", "at": 1.0}], "count": 1},
                 "official": {"tiers": {"1k": 0.03, "2k": 0.04, "4k": 0.1}, "currency": "USD"}}
        four_k = cb.estimate(entry, res="4k", bucket="4k")
        self.assertEqual(four_k["source"], cb.SOURCE_OFFICIAL)
        self.assertAlmostEqual(four_k["amount"], 0.1)


class ObservedSampleTests(unittest.TestCase):
    def test_apply_appends_and_recomputes_percentiles(self):
        entry = cb.apply_observed(None, 0.068, "medium", 1000.0, "USD", event_id="ev-1")
        self.assertEqual(entry["observed"]["count"], 1)
        entry = cb.apply_observed(entry, 0.092, "medium", 2000.0, "USD")
        self.assertEqual(entry["observed"]["count"], 2)
        self.assertEqual(entry["observed"]["samples"][0]["event_id"], "ev-1")

    def test_apply_skips_invalid_amounts(self):
        for bad in (0, None, "abc", -1, "null"):
            self.assertIsNone(cb.apply_observed(None, bad, "short", 1.0, "USD"))

    def test_apply_does_not_mutate_input(self):
        original = {"observed": {"samples": [{"amount": 0.2, "bucket": "short", "at": 1.0}], "count": 1}}
        cb.apply_observed(original, 0.3, "short", 2.0, "USD")
        self.assertEqual(len(original["observed"]["samples"]), 1)

    def test_cap_keeps_most_recent(self):
        entry = None
        for i in range(cb.OBSERVED_SAMPLE_CAP + 10):
            entry = cb.apply_observed(entry, 0.1 + (i % 5) * 0.01, "short", float(i), "USD")
        self.assertEqual(len(entry["observed"]["samples"]), cb.OBSERVED_SAMPLE_CAP)
        self.assertEqual(entry["observed"]["count"], cb.OBSERVED_SAMPLE_CAP)

    def test_currency_switch_resets_samples(self):
        # 配置组从国内站切到国际站时，旧人民币样本不能和新美元样本混算。
        entry = cb.apply_observed(None, 1.2, "short", 1.0, "CNY")
        entry = cb.apply_observed(entry, 0.17, "short", 2.0, "USD")
        self.assertEqual(entry["observed"]["count"], 1)
        self.assertEqual(entry["observed"]["currency"], "USD")

    def test_duplicate_event_is_detected(self):
        # 同一笔扣费可能从多条收口路径回调记账口，重复记账会让中位数翻倍。
        entry = cb.apply_observed(None, 0.068, "medium", 1.0, "USD", event_id="ev-1")
        self.assertTrue(cb.has_event_sample(entry, "ev-1"))
        self.assertFalse(cb.has_event_sample(entry, "ev-2"))
        self.assertFalse(cb.has_event_sample(None, "ev-1"))
        self.assertFalse(cb.has_event_sample(entry, ""))
        self.assertFalse(cb.has_event_sample({"observed": {"samples": [{"amount": 0.1}]}}, ""))


class ObservedBucketSelectionTests(unittest.TestCase):
    """B 方案核心：按提示词长度分桶，缺档时如实退回并标注。"""

    def _entry(self):
        entry = None
        for i, amount in enumerate([0.02, 0.021, 0.022, 0.06, 0.062, 0.064]):
            bucket = "short" if i < 3 else "large"
            entry = cb.apply_observed(entry, amount, bucket, float(i), "USD", quantity=1)
        return entry

    def test_each_bucket_uses_its_own_samples(self):
        entry = self._entry()
        short = cb.observed_result(entry, bucket="short")
        large = cb.observed_result(entry, bucket="large")
        self.assertEqual(short["samples"], 3)
        self.assertEqual(large["samples"], 3)
        self.assertLess(short["amount"], large["amount"])

    def test_missing_bucket_falls_back_to_all_samples_with_note(self):
        entry = self._entry()
        medium = cb.observed_result(entry, bucket="medium")
        self.assertEqual(medium["samples"], 6)
        self.assertEqual(medium["bucket"], "")
        self.assertTrue(medium["note"])

    def test_no_samples_at_all_returns_none(self):
        self.assertIsNone(cb.observed_result(None, bucket="short"))
        self.assertIsNone(cb.observed_result({"observed": {"samples": []}}, bucket="short"))

    def test_few_samples_give_min_max_range(self):
        entry = cb.apply_observed(None, 0.3, "short", 1.0, "USD")
        entry = cb.apply_observed(entry, 0.5, "short", 2.0, "USD")
        result = cb.observed_result(entry, bucket="short")
        self.assertEqual((result["low"], result["high"]), (0.3, 0.5))
        # 两条样本撑不起“这就是价”的结论，标 low 才诚实。
        self.assertEqual(result["confidence"], cb.CONFIDENCE_LOW)

    def test_unstable_samples_keep_the_range(self):
        entry = None
        for i, amount in enumerate([0.10, 0.12, 0.14, 0.16, 0.18, 0.20]):
            entry = cb.apply_observed(entry, amount, "short", float(i), "USD", quantity=1)
        result = cb.observed_result(entry, bucket="short")
        # 0.10~0.20 比值 2.0 > 1.5：波动大，如实给区间而不是收敛成中位数。
        self.assertEqual(result["confidence"], cb.CONFIDENCE_MEDIUM)
        self.assertEqual((result["low"], result["high"]), (0.10, 0.20))
        self.assertEqual(result["amount"], 0.15)

    def test_blank_bucket_samples_only_serve_as_global_fallback(self):
        # 迁移过来的旧样本没有长度信息：只能进“全部样本”，不能冒充某一档。
        entry = cb.apply_observed(None, 0.4, "", 1.0, "USD")
        result = cb.observed_result(entry, bucket="short")
        # 能给出价，但必须明确标注“不是这一档的实测”，不能假装精确。
        self.assertEqual(result["amount"], 0.4)
        self.assertEqual(result["bucket"], "")
        self.assertTrue(result["note"])
        self.assertEqual(cb.observed_result(entry, bucket="")["samples"], 1)


class ResolutionIsolationTests(unittest.TestCase):
    """1k/2k/4k 各自计价：任何一档都不能借用另一档的样本。

    真实事故：节点上留着的 ``width/height=1024`` 盖掉了 Composer 里选的 ``2k``，
    估价被算成 1k 档，于是切 1k/2k/4k 金额纹丝不动；另一条路是空分桶被当成
    “全部样本”，拿 1k 的 0.03 去报 2k。两条都必须被钉死。
    """

    def _entry(self):
        entry = None
        for _ in range(3):
            entry = cb.apply_observed(entry, 0.03, "1k", 1.0, "USD")
        for _ in range(3):
            entry = cb.apply_observed(entry, 0.04, "2k", 2.0, "USD")
        return entry

    def test_each_resolution_reads_its_own_samples(self):
        entry = self._entry()
        self.assertEqual(cb.observed_result(entry, bucket="1k")["amount"], 0.03)
        self.assertEqual(cb.observed_result(entry, bucket="2k")["amount"], 0.04)

    def test_resolution_without_samples_refuses_other_tiers(self):
        # 4k 没跑过：绝不能拿 1k/2k 的价顶替，必须交给官网价那一档。
        self.assertIsNone(cb.observed_result(self._entry(), bucket="4k"))

    def test_empty_bucket_does_not_merge_tiered_samples(self):
        # 分辨率未知且没有可推断的兜底档：只认未分桶样本，不合并 1k/2k。
        entry = cb.apply_observed(self._entry(), 0.09, "", 9.0, "USD")
        result = cb.observed_result(entry, bucket="")
        self.assertEqual(result["amount"], 0.09)
        self.assertEqual(result["samples"], 1)

    def test_empty_bucket_uses_inferred_fallback_and_says_so(self):
        entry = self._entry()
        result = cb.observed_result(entry, bucket="", fallback_bucket="2k")
        self.assertEqual(result["amount"], 0.04)
        self.assertEqual(result["bucket"], "2k")
        self.assertIn("2K", result["note"])

    def test_estimate_infers_tier_when_only_one_resolution_was_run(self):
        # 只跑过 1k：分辨率缺失时按 1k 估算，而不是拿未分桶样本或猜 2k。
        entry = None
        for _ in range(3):
            entry = cb.apply_observed(entry, 0.03, "1k", 1.0, "USD")
        self.assertEqual(cb._infer_bucket("", entry["observed"]["samples"]), "1k")
        result = cb.estimate(entry, quantity=1, res="", bucket="")
        self.assertEqual(result["source"], cb.SOURCE_OBSERVED)
        self.assertEqual(result["amount"], 0.03)
        self.assertIn("1K", result["note"])

    def test_estimate_does_not_infer_when_several_resolutions_mixed(self):
        # 1k/2k 都跑过：无从判断本次是哪档，宁可交给官网价，也不能瞎猜。
        entry = self._entry()
        self.assertEqual(cb._infer_bucket("", entry["observed"]["samples"]), "")
        result = cb.estimate(entry, quantity=1, res="", bucket="")
        self.assertEqual(result["source"], cb.SOURCE_UNKNOWN)

    def test_pixel_label_maps_to_the_same_tier_as_its_shortcut(self):
        # 2048x2048 与 2k 必须落进同一个桶，两条入口不能算出两个价。
        self.assertEqual(cb.resolution_bucket("2048x2048"), cb.resolution_bucket("2k"))
        self.assertEqual(cb.resolution_bucket("1024x1024"), "1k")
        self.assertEqual(cb.resolution_bucket("4096x4096"), "4k")


class PriorityTests(unittest.TestCase):
    """实扣 → 手工价 → 官方价 → unknown；用户定的规则是“永远以实测为准”。"""

    def _entry(self):
        entry = cb.with_official(None, {"unit": 0.15, "currency": "USD", "billing": "fixed"})
        entry = cb.with_manual(entry, {"unit": 9.9, "currency": "USD", "billing": "fixed"})
        return cb.apply_observed(entry, 0.068, "short", 1.0, "USD")

    def test_observed_wins_over_manual_and_reports_manual(self):
        # 跑过之后以实扣为准：手工价不再盖过真实扣费，只留一份参考。
        result = cb.estimate(self._entry(), bucket="short")
        self.assertEqual(result["source"], cb.SOURCE_OBSERVED)
        self.assertEqual(result["amount"], 0.068)
        self.assertEqual(result["manual"]["amount"], 9.9)

    def test_manual_is_used_when_nothing_has_been_run(self):
        entry = cb.with_manual(None, {"unit": 9.9, "currency": "USD", "billing": "fixed"})
        result = cb.estimate(entry, bucket="short")
        self.assertEqual(result["source"], cb.SOURCE_MANUAL)
        self.assertEqual(result["amount"], 9.9)

    def test_observed_beats_official_once_manual_is_gone(self):
        entry = cb.with_manual(self._entry(), None)
        result = cb.estimate(entry, bucket="short")
        self.assertEqual(result["source"], cb.SOURCE_OBSERVED)
        self.assertEqual(result["amount"], 0.068)

    def test_official_is_last_resort(self):
        entry = cb.with_manual(self._entry(), None)
        entry = cb.clear_observed(entry)
        result = cb.estimate(entry, bucket="short")
        self.assertEqual(result["source"], cb.SOURCE_OFFICIAL)
        self.assertEqual(result["amount"], 0.15)

    def test_nothing_means_unknown_not_a_made_up_number(self):
        self.assertEqual(cb.estimate(None)["source"], cb.SOURCE_UNKNOWN)
        self.assertIsNone(cb.estimate(None)["amount"])
        self.assertEqual(cb.estimate({})["confidence"], cb.CONFIDENCE_UNKNOWN)

    def test_official_never_overwrites_observed(self):
        entry = cb.apply_observed(None, 0.068, "short", 1.0, "USD")
        entry = cb.with_official(entry, {"unit": 99.0, "currency": "USD", "billing": "fixed"})
        self.assertEqual(cb.estimate(entry, bucket="short")["amount"], 0.068)
        self.assertEqual(entry["official"]["unit"], 99.0)  # 只是留档，不参与取值

    def test_clear_observed_keeps_other_columns(self):
        entry = cb.clear_observed(self._entry())
        self.assertNotIn("observed", entry)
        self.assertIn("manual", entry)
        self.assertIn("official", entry)

    def test_is_empty_only_when_all_columns_gone(self):
        self.assertTrue(cb.is_empty(None))
        self.assertFalse(cb.is_empty(self._entry()))
        entry = cb.with_manual(None, None)
        self.assertTrue(cb.is_empty(entry))


class ObservedConvergenceTests(unittest.TestCase):
    """不管一开始价格怎么定的，跑过几次后以实扣为准自动收敛。"""

    def _entry(self, amounts, bucket="2k"):
        entry = None
        for index, amount in enumerate(amounts):
            entry = cb.apply_observed(entry, amount, bucket, float(index), "USD", f"ev{index}", quantity=1)
        return entry

    def test_fixed_price_model_converges_to_a_single_number(self):
        # 定额模型每次都是 0.04：样本够多且稳定，就该报一个数而不是区间。
        result = cb.estimate(self._entry([0.04, 0.04, 0.04, 0.04]), bucket="2k")
        self.assertEqual(result["low"], result["high"])
        self.assertEqual(result["low"], 0.04)
        self.assertEqual(result["confidence"], cb.CONFIDENCE_HIGH)

    def test_token_priced_model_reports_a_range(self):
        # token 计价每次都不一样：如实给区间，不假装是固定价。
        result = cb.estimate(self._entry([0.028, 0.051, 0.059, 0.031]), bucket="2k")
        self.assertLess(result["low"], result["high"])
        self.assertEqual(result["confidence"], cb.CONFIDENCE_MEDIUM)

    def test_two_samples_are_not_called_a_conclusion(self):
        result = cb.estimate(self._entry([0.04, 0.04]), bucket="2k")
        self.assertEqual(result["confidence"], cb.CONFIDENCE_LOW)

    def test_stable_threshold_is_one_point_five(self):
        # 0.04/0.06 = 1.5 正好等于阈值，不算稳定（要求严格小于）。
        self.assertFalse(cb.is_stable({"low": 0.04, "high": 0.06}))
        self.assertTrue(cb.is_stable({"low": 0.04, "high": 0.059}))
        self.assertTrue(cb.is_stable({"low": 0.03, "high": 0.03}))


class ObservedQuantityTests(unittest.TestCase):
    """实扣样本是那一次调用的总扣费，不是单价：绝不能被数量再乘一遍。"""

    def _entry(self, amounts, quantity):
        entry = None
        for index, amount in enumerate(amounts):
            entry = cb.apply_observed(entry, amount, "1k", float(index), "USD", f"ev{index}", quantity=quantity)
        return entry

    def test_sample_keeps_its_quantity(self):
        entry = cb.apply_observed(None, 0.10, "1k", 1.0, "USD", "ev1", quantity=4)
        sample = entry["observed"]["samples"][0]
        self.assertEqual(sample["quantity"], 4)

    def test_uniform_quantity_is_reported(self):
        # 四张一次总扣 0.10：单价 0.025，本次也是 4 张，所以总价仍是 0.10。
        result = cb.estimate(self._entry([0.10, 0.10, 0.10], 4), quantity=4, res="1k", bucket="1k")
        self.assertEqual(result["amount"], 0.10)
        self.assertEqual(result["quantity"], 4)
        self.assertEqual(result["unitAmount"], 0.025)
        self.assertTrue(result["quantityUniform"])

    def test_mixed_quantities_are_flagged(self):
        # 混了 1 张和 4 张的样本：单价可比（0.03 / 0.025），但数量不一致要标出来。
        entry = None
        entry = cb.apply_observed(entry, 0.03, "1k", 1.0, "USD", "ev1", quantity=1)
        entry = cb.apply_observed(entry, 0.10, "1k", 2.0, "USD", "ev2", quantity=4)
        entry = cb.apply_observed(entry, 0.10, "1k", 3.0, "USD", "ev3", quantity=4)
        result = cb.estimate(entry, quantity=4, res="1k", bucket="1k")
        self.assertFalse(result["quantityUniform"])

    def test_quantity_scales_the_total_from_the_unit_price(self):
        # 单价 0.025 已经实测出来：选几张就报几张的钱，加张数必须跟着变。
        entry = self._entry([0.10, 0.10, 0.10], 4)
        one = cb.estimate(entry, quantity=1, res="1k", bucket="1k")
        eight = cb.estimate(entry, quantity=8, res="1k", bucket="1k")
        self.assertEqual(one["amount"], 0.025)
        self.assertEqual(eight["amount"], 0.2)
        self.assertEqual(one["unitAmount"], eight["unitAmount"])

    def test_unknown_quantity_is_declined_when_asking_for_several(self):
        # 历史样本没记张数：说不出单价，用户要 4 张时只能交给下一档，不能瞎乘。
        entry = cb.apply_observed(None, 0.04, "1k", 1.0, "USD", "ev1")
        self.assertIsNone(cb.observed_result(entry, bucket="1k", quantity=4))
        single = cb.observed_result(entry, bucket="1k", quantity=1)
        self.assertEqual(single["amount"], 0.04)
        self.assertIn("没有记录张数", single["note"])


class OfficialStaleTests(unittest.TestCase):
    """实测能推翻官网价时，判定官网价过期，永久以实测为准。"""

    def _entry(self, amounts, official_unit, bucket="2k"):
        entry = None
        for index, amount in enumerate(amounts):
            entry = cb.apply_observed(entry, amount, bucket, float(index), "USD", f"ev{index}", quantity=1)
        return cb.with_official(entry, {"unit": official_unit, "currency": "USD", "billing": "fixed"})

    def test_stable_observed_far_from_official_marks_it_stale(self):
        result = cb.estimate(self._entry([0.04, 0.04, 0.04], 0.03), bucket="2k")
        self.assertEqual(result["source"], cb.SOURCE_OBSERVED)
        self.assertEqual(result["amount"], 0.04)
        self.assertTrue(result.get("officialStale"))
        self.assertEqual(result["official"]["amount"], 0.03)

    def test_matching_official_is_not_stale(self):
        result = cb.estimate(self._entry([0.04, 0.04, 0.04], 0.04), bucket="2k")
        self.assertFalse(result.get("officialStale"))

    def test_small_difference_is_not_stale(self):
        # 10% 以内算汇率/四舍五入噪音，不该把官网价判成错的。
        result = cb.estimate(self._entry([0.04, 0.04, 0.04], 0.038), bucket="2k")
        self.assertFalse(result.get("officialStale"))

    def test_volatile_observed_never_overrules_official(self):
        # 波动大说明按量计费，官网那个单次价只是参考点，不属于“错”。
        result = cb.estimate(self._entry([0.028, 0.051, 0.059], 0.04), bucket="2k")
        self.assertFalse(result.get("officialStale"))

    def test_too_few_samples_cannot_overrule_official(self):
        result = cb.estimate(self._entry([0.04, 0.04], 0.03), bucket="2k")
        self.assertFalse(result.get("officialStale"))


class ManualPriceTests(unittest.TestCase):
    def test_per_unit_multiplies_quantity(self):
        entry = cb.with_manual(None, {"unit": 0.2, "currency": "CNY", "billing": "per_unit"})
        self.assertEqual(cb.manual_result(entry, quantity=3)["amount"], 0.6)

    def test_fixed_ignores_quantity(self):
        entry = cb.with_manual(None, {"unit": 0.42, "currency": "CNY", "billing": "fixed"})
        self.assertEqual(cb.manual_result(entry, quantity=8)["amount"], 0.42)

    def test_default_quantity_used_when_none_given(self):
        entry = cb.with_manual(None, {"unit": 0.5, "currency": "CNY", "billing": "per_second", "default_quantity": 5})
        self.assertEqual(cb.manual_result(entry, quantity=None)["amount"], 2.5)

    def test_invalid_unit_is_ignored(self):
        self.assertIsNone(cb.manual_result(cb.with_manual(None, {"unit": 0}), quantity=1))
        self.assertIsNone(cb.manual_result(cb.with_manual(None, {"unit": -3}), quantity=1))


class OfficialPriceTests(unittest.TestCase):
    def test_range_is_kept_when_resolution_unknown(self):
        entry = cb.with_official(None, {"unit": 0.13, "low": 0.13, "high": 0.52, "currency": "CNY", "billing": "fixed"})
        result = cb.official_result(entry)
        self.assertEqual((result["low"], result["high"]), (0.13, 0.52))

    def test_tier_is_picked_by_resolution(self):
        # 官方档位名的写法就是带比较符的边界值。
        tiers = {"≤2.36MP": 0.13, ">2.36MP": 0.52}
        entry = cb.with_official(None, {"unit": 0.13, "tiers": tiers, "currency": "CNY", "billing": "fixed"})
        self.assertEqual(cb.official_result(entry, res="1.5K")["amount"], 0.13)
        self.assertEqual(cb.official_result(entry, res="2K")["amount"], 0.52)

    def test_named_resolution_tiers_pick_the_matching_step(self):
        # Dola-Seedream-5.5 的真实档位：1.5K / 2K / 3K 三档不同价。
        tiers = {"1.5K": 0.02, "2K": 0.035, "3K": 0.079}
        entry = cb.with_official(None, {"unit": 0.02, "tiers": tiers, "currency": "USD", "billing": "fixed"})
        self.assertEqual(cb.official_result(entry, res="1.5K")["amount"], 0.02)
        self.assertEqual(cb.official_result(entry, res="2K")["amount"], 0.035)
        self.assertEqual(cb.official_result(entry, res="3K")["amount"], 0.079)

    def test_resolution_beyond_last_tier_uses_last_tier(self):
        tiers = {"1.5K": 0.02, "2K": 0.035, "3K": 0.079}
        entry = cb.with_official(None, {"unit": 0.02, "tiers": tiers, "currency": "USD", "billing": "fixed"})
        self.assertEqual(cb.official_result(entry, res="4K")["amount"], 0.079)

class DurationTierTests(unittest.TestCase):
    """视频档位是「分辨率 × 时长」：两维都要响应，且不能把时长乘两遍。

    真实事故：官网 ``alibaba/wan-2.6/image-to-video`` 的档位是
    ``{"720p · 5": 0.38, "720p · 10": 0.75, "1080p · 5": 0.63, ...}``，旧实现只按分辨率
    挑档——5 秒和 15 秒报同一个价，用户改时长金额毫不动。
    """

    TIERS = {
        "720p · 5": 0.38, "720p · 10": 0.75, "720p · 15": 1.13,
        "1080p · 5": 0.63, "1080p · 10": 1.25, "1080p · 15": 1.88,
    }

    def _entry(self):
        return cb.with_official(None, {
            "tiers": dict(self.TIERS), "currency": "USD", "billing": "per_unit",
        })

    def test_duration_changes_the_quote(self):
        entry = self._entry()
        self.assertEqual(cb.official_result(entry, quantity=5, res="720p")["amount"], 0.38)
        self.assertEqual(cb.official_result(entry, quantity=10, res="720p")["amount"], 0.75)
        self.assertEqual(cb.official_result(entry, quantity=15, res="720p")["amount"], 1.13)

    def test_resolution_and_duration_both_apply(self):
        entry = self._entry()
        self.assertEqual(cb.official_result(entry, quantity=10, res="720p")["amount"], 0.75)
        self.assertEqual(cb.official_result(entry, quantity=10, res="1080p")["amount"], 1.25)

    def test_duration_is_not_multiplied_again(self):
        # 5 秒档的 0.38 已经是那段时长的总价：再乘 5 会变成 1.90。
        entry = self._entry()
        result = cb.official_result(entry, quantity=5, res="720p")
        self.assertEqual(result["amount"], 0.38)
        self.assertNotEqual(result["amount"], 0.38 * 5)

    def test_unknown_duration_does_not_guess(self):
        # 时长不明、各档价又不同：不能说死一个数，交给低~高区间。
        entry = self._entry()
        result = cb.official_result(entry, res="720p")
        self.assertIsNone(result)

    def test_unknown_duration_uses_the_price_when_all_tiers_agree(self):
        entry = cb.with_official(None, {
            "tiers": {"720p · 5": 0.38, "720p · 10": 0.38}, "currency": "USD", "billing": "per_unit",
        })
        self.assertEqual(cb.official_result(entry, res="720p")["amount"], 0.38)

    def test_short_side_labels_parse_as_resolution(self):
        # 720p / 1080p 只给短边，必须能折成像素，否则整档挑不出来。
        self.assertAlmostEqual(cb._res_megapixels("720p"), 0.9216, places=3)
        self.assertAlmostEqual(cb._res_megapixels("1080p"), 2.0736, places=3)
        self.assertEqual(cb._tier_seconds("720p · 10"), 10)
        self.assertIsNone(cb._tier_seconds("720p"))


    def test_unknown_resolution_does_not_guess_a_tier(self):
        tiers = {"≤2.36MP": 0.13, ">2.36MP": 0.52}
        entry = cb.with_official(None, {"unit": 0.13, "low": 0.13, "high": 0.52, "tiers": tiers, "currency": "CNY", "billing": "fixed"})
        result = cb.official_result(entry, res="auto")
        self.assertEqual((result["low"], result["high"]), (0.13, 0.52))

    def test_equal_tier_bounds_do_not_collide(self):
        # ≤236万 / >236万 曾是同一个阈值，导致放大尺寸按低价报。
        tiers = {"≤2.36MP": 0.13, ">2.36MP": 0.52}
        entry = cb.with_official(None, {"unit": 0.13, "tiers": tiers, "currency": "CNY", "billing": "fixed"})
        self.assertEqual(cb.official_result(entry, res="1K")["amount"], 0.13)
        self.assertEqual(cb.official_result(entry, res="4K")["amount"], 0.52)


class CurrencyConversionTests(unittest.TestCase):
    RATES = {"CNY": 1.0, "USD": 7.1}

    def test_converts_amount_and_range(self):
        entry = cb.apply_observed(None, 1.0, "short", 1.0, "USD")
        result = cb.convert(cb.estimate(entry, bucket="short"), self.RATES, "CNY")
        self.assertEqual(result["currency"], "CNY")
        self.assertEqual(result["amount"], 7.1)

    def test_converts_nested_reference_of_observed_result(self):
        # 实扣为准时手工价退成参考字段，换算要把它一起换掉，否则悬浮里两个币种并存。
        entry = cb.with_manual(cb.apply_observed(None, 1.0, "short", 1.0, "USD"), {"unit": 2.0, "currency": "USD", "billing": "fixed"})
        result = cb.convert(cb.estimate(entry, bucket="short"), self.RATES, "CNY")
        self.assertEqual(result["source"], cb.SOURCE_OBSERVED)
        self.assertEqual(result["amount"], 7.1)
        self.assertEqual(result["manual"]["amount"], 14.2)

    def test_missing_rate_keeps_native_currency(self):
        entry = cb.apply_observed(None, 1.0, "short", 1.0, "USD")
        result = cb.convert(cb.estimate(entry, bucket="short"), {}, "CNY")
        self.assertTrue(result["rateMissing"])
        self.assertEqual(result["currency"], "USD")


class BookNormalizationTests(unittest.TestCase):
    def test_book_keys_carry_profile_and_endpoint(self):
        self.assertEqual(cb.cost_key("Profile-A", "model", "ep"), "profile-a::model::ep")
        self.assertNotEqual(cb.cost_key("a", "model", "ep"), cb.cost_key("b", "model", "ep"))

    def test_normalize_keeps_meta_marks(self):
        # migrated_at / bucketed_at 读盘时不能被丢掉，否则迁移与分桶会反复重跑。
        book = cb.normalize_book({
            "schema_version": cb.COST_BOOK_SCHEMA_VERSION,
            "migrated_at": 111.0,
            "bucketed_at": 222.0,
            "entries": {"p::model::ep": {"observed": {"samples": [{"amount": 0.1, "bucket": "short", "at": 1.0}]}}},
        })
        self.assertEqual(book["migrated_at"], 111.0)
        self.assertEqual(book["bucketed_at"], 222.0)
        self.assertIn("p::model::ep", book["entries"])

    def test_wrong_schema_version_reads_as_empty(self):
        book = cb.normalize_book({"schema_version": 1, "entries": {"p::model::ep": {"observed": {}}}})
        self.assertEqual(book["entries"], {})

    def test_garbage_input_reads_as_empty(self):
        for bad in (None, "nope", [], {"entries": "x"}):
            self.assertEqual(cb.normalize_book(bad)["entries"], {})

    def test_samples_without_bucket_stay_unbucketed(self):
        book = cb.normalize_book({
            "schema_version": cb.COST_BOOK_SCHEMA_VERSION,
            "entries": {"p::model::ep": {"observed": {"samples": [{"amount": 0.1}, {"amount": 0.2, "bucket": "weird"}]}}},
        })
        samples = book["entries"]["p::model::ep"]["observed"]["samples"]
        self.assertEqual([row["bucket"] for row in samples], ["", ""])


if __name__ == "__main__":
    unittest.main()