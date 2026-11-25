# -*- coding: utf-8 -*-
"""RunningHub 官方标价的解析与模型名匹配工具（纯逻辑层）。

这里只保留两件事：

1. 把 ``static/runninghub/official_prices.json`` 这类官网抓取结果清洗成账本可用的
   条目（``normalize_official_prices``）。
2. 把一个画布模型 ID 展开成可能的官网 SKU 键，并在候选键对不上时按“只收敛写法、
   绝不跨型号借价”的规则找同款（``model_price_keys`` / ``loose_model_keys``）。

估价优先级、实扣统计、分档收敛都已经搬到 ``runninghub_cost_book``：
旧版这里还有“历史实扣 → 单价表 → GPU 分钟兜底”的三档闸门，2026-11-25 按用户
要求重做成“手工价 → 实扣 → 官方价”，GPU 兜底（来源不明的假数）已删除。

本模块不碰网络、不碰磁盘，方便离线单元测试。
"""

from typing import Any, Dict, List, Optional, Tuple

import re

OFFICIAL_PRICES_SCHEMA_VERSION = 2

BILLING_MODES = {"per_unit", "per_second", "per_minute", "fixed"}

# 单价合理区间（按条目自身币种）。超过上限或 ≤0 视为非法录入。
UNIT_PRICE_MIN = 0.0001
UNIT_PRICE_MAX = 1000.0

# RunningHub 两个站点各自用一种币种结算，绝不混用：
# 国内站 runninghub.cn 用人民币，国际站 runninghub.ai 用美元。
SITE_CURRENCIES = {"cn": "CNY", "ai": "USD"}
DEFAULT_CURRENCY = "CNY"
SUPPORTED_CURRENCIES = ("CNY", "USD")


def site_key(site: Any) -> str:
    """把站点标识（cn/ai，或含域名的 URL）归一成 ``'cn'`` 或 ``'ai'``。"""
    text = str(site or "").strip().lower()
    if "runninghub.ai" in text or text == "ai":
        return "ai"
    if "runninghub.cn" in text or text == "cn":
        return "cn"
    key = text.strip("/").split(".")[0]
    return key if key in SITE_CURRENCIES else "cn"


def site_currency(site: Any) -> str:
    return SITE_CURRENCIES.get(site_key(site), DEFAULT_CURRENCY)


def normalize_currency(value: Any) -> str:
    text = str(value or "").strip().upper()
    return text if text in SUPPORTED_CURRENCIES else DEFAULT_CURRENCY


def as_money(value: Any) -> Optional[float]:
    """把任意输入解析成一个合法金额，非法返回 None。"""
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    if number != number:  # NaN
        return None
    if number < 0:
        return None
    return round(number, 6)


def _valid_unit(value: Any) -> Optional[float]:
    money = as_money(value)
    if money is None:
        return None
    if money < UNIT_PRICE_MIN or money > UNIT_PRICE_MAX:
        return None
    return money


# 画布模型 ID 的档位后缀 → 官网 SKU 名里的档位段。
# 渠道低价版在官网目录（国际站）记作 /economy，官方稳定版记作 /stable。
MODEL_TIER_SUFFIXES = (
    ("-channel-low-price", "economy"),
    ("-official-stable", "stable"),
)
MODEL_TIER_NAMES = frozenset(tier for _, tier in MODEL_TIER_SUFFIXES)


def model_price_keys(model_id: str) -> List[str]:
    """把一个画布模型 ID 展开成官网价目表候选键，原始 ID 始终排在最前。

    RunningHub 的模型 ID 是 ``<产品>/<操作>-<档位后缀>``，例如
    ``nano-banana/text-to-image-channel-low-price``；官网价目表用的是
    ``<产品>/<操作>/<档位>``，例如 ``nano-banana/text-to-image/economy``。
    这里补齐两种写法，调用方按顺序命中第一个有价的键。

    也兼容直接把官网 SKU 写法当模型 ID 的情况
    （``gpt-image-2.5/flare/text-to-image/economy``）：它就是那条 SKU 本身，
    不再补反档位键，否则 economy 版会撞到 stable 版的价。
    """
    raw = str(model_id or "").strip().strip("/")
    if not raw:
        return []
    keys = [raw]
    for suffix, tier in MODEL_TIER_SUFFIXES:
        if not raw.endswith(suffix):
            continue
        base = raw[: -len(suffix)].strip("/")
        if base:
            keys.append(f"{base}/{tier}")
            keys.append(f"{base}/{'stable' if tier == 'economy' else 'economy'}")
        break
    ordered: List[str] = []
    for key in keys:
        if key and key not in ordered:
            ordered.append(key)
    return ordered


# 模型 ID 的写法归一：同一款模型可能被写成 text2image / t2i / txt2img 等。
# 只处理“同一个名字的不同写法”，绝不把两条不同型号的 SKU 合并——
# 例如 Dola-Seedream-5.5 与 Seedream-5.5 是官网上两条独立 SKU，价格相同
# 也必须各查各的价目表，不能互相顶替。
_OPERATION_ALIASES = {
    "text2image": "text-to-image",
    "t2i": "text-to-image",
    "txt2img": "text-to-image",
    "image2image": "image-to-image",
    "i2i": "image-to-image",
    "img2img": "image-to-image",
    "edit": "image-to-image",
    "text2video": "text-to-video",
    "t2v": "text-to-video",
    "image2video": "image-to-video",
    "i2v": "image-to-video",
    "layerdecomposition": "layer-decomposition",
}
# 版本号里的 "v" 只是写法差异（seedream-v5.5 与 seedream-5.5 同一个名字），
# 规范化产品名时删掉；注意这只作用于同一型号内部，不会把 Dola- 前缀去掉，
# 因为 Dola Seedream 与 Seedream 在官网是两条不同的 SKU。
_VERSION_V_RE = re.compile(r"v(?=\d)")


def _fold_name(text: str) -> str:
    """去掉分隔符并转小写，只用于比较。"""
    return "".join(ch for ch in str(text or "").lower() if ch.isalnum())


def _fold_product(text: str) -> str:
    """产品名规范化：除分隔符外再去掉版本号后的 v。"""
    return _VERSION_V_RE.sub("", _fold_name(text))


def _normalize_model_name(model_id: str) -> Tuple[str, str]:
    """把模型 ID 拆成（规范化产品名, 规范化操作名）。

    不可靠的部分返回空串，调用方据此放弃兜底，绝不硬猜。
    """
    raw = str(model_id or "").strip().strip("/")
    if not raw:
        return "", ""
    parts = [part for part in raw.replace("_", "-").split("/") if part]
    if not parts:
        return "", ""
    operation = parts[-1] if len(parts) > 1 else ""
    product = "/".join(parts[:-1]) if len(parts) > 1 else parts[0]
    return _fold_product(product), _fold_name(_OPERATION_ALIASES.get(operation, operation))


def model_name_variants(model_id: str) -> List[str]:
    """同一模型名的字母大小写写法（不含原始 ID）。

    只在大小写上做等价，不改型号本身：Dola Seedream 与 Seedream 是官网
    两条独立 SKU，绝不通过剥掉前缀来互相顶替价格。
    """
    raw = str(model_id or "").strip().strip("/")
    if not raw:
        return []
    return [raw.lower()] if raw.lower() != raw else []


def loose_model_keys(model_keys: List[str], candidates: List[str]) -> List[str]:
    """按规范化模型名，在候选键里找出与 ``model_keys`` 同名同操作的那些键。

    只收敛写法（分隔符、大小写、版本号 v、操作同义词），跨型号不借价。
    """
    wanted = set()
    for candidate in candidates or []:
        product, operation = _normalize_model_name(candidate)
        if product and operation:
            wanted.add((product, operation))
    if not wanted:
        return []
    matches: List[str] = []
    skip = set(candidates or [])
    for key in model_keys or []:
        if key in skip:
            continue
        product, operation = _normalize_model_name(key)
        if product and operation and (product, operation) in wanted:
            matches.append(key)
    return matches


def _tier_notes(raw: Any) -> Dict[str, float]:
    """从官方条目里取“档位名 → 单价”，兼容 notes 字典与 tiers 列表两种写法。"""
    notes: Dict[str, float] = {}
    if isinstance(raw, dict):
        for label, amount in raw.items():
            money = as_money(amount)
            if str(label).strip() and money is not None and money > 0:
                notes[str(label)] = money
        return notes
    if isinstance(raw, list):
        for item in raw:
            if not isinstance(item, dict):
                continue
            label = str(item.get("label") or "").strip()
            money = as_money(item.get("price"))
            if label and money is not None and money > 0:
                notes.setdefault(label, money)
    return notes


def normalize_official_prices(raw: Any, site: Optional[str] = None) -> Dict[str, Dict[str, Any]]:
    """把官方价目表清洗成账本 ``official`` 栏可用的条目。

    当 ``raw`` 含 ``models_by_site`` 且传入 ``site``（``'cn'`` 或 ``'ai'``）时，优先取
    目标站点的原生价格表，缺失条目再从另一站点补充（跨站补充保留原 currency 供上层换算）。

    返回的每条都是 ``{unit, low, high, currency, billing, price_text, tiers, scraped_at}``，
    与运行时的 ``data/runninghub_costs.json`` 结构一致，便于刷新时整条替换。
    """
    source = raw if isinstance(raw, dict) else {}
    by_site = source.get("models_by_site") if isinstance(source.get("models_by_site"), dict) else {}
    if site and by_site:
        primary_site = site_key(site)
        secondary_site = "cn" if primary_site == "ai" else "ai"
        primary_raw = by_site.get(primary_site) if isinstance(by_site.get(primary_site), dict) else {}
        secondary_raw = by_site.get(secondary_site) if isinstance(by_site.get(secondary_site), dict) else {}
        entries: Dict[str, Any] = dict(secondary_raw)
        entries.update(primary_raw)
    else:
        entries = source.get("models") if isinstance(source.get("models"), dict) else {}

    models: Dict[str, Dict[str, Any]] = {}
    for key, entry in entries.items():
        key = str(key or "").strip()
        if not key or not isinstance(entry, dict):
            continue
        billing = str(entry.get("billing") or "per_unit").strip().lower()
        if billing not in BILLING_MODES:
            continue
        unit = _valid_unit(entry.get("unit_cny"))
        if unit is None:
            continue
        entry_site = entry.get("site")
        inferred_cur = entry.get("currency") or entry.get("site_currency") or (
            site_currency(entry_site) if entry_site else DEFAULT_CURRENCY
        )
        clean: Dict[str, Any] = {
            "unit": unit,
            "billing": billing,
            "currency": normalize_currency(inferred_cur),
        }
        low = _valid_unit(entry.get("low_cny"))
        high = _valid_unit(entry.get("high_cny"))
        if low is not None and high is not None:
            clean["low"] = min(low, high)
            clean["high"] = max(low, high)
        label = str(entry.get("price_text") or entry.get("unit_label") or "").strip()[:60]
        if label:
            clean["price_text"] = label
        tiers = _tier_notes(entry.get("notes") or entry.get("tiers"))
        if tiers:
            clean["tiers"] = tiers
        scraped = as_money(entry.get("scraped_at") or source.get("generated_at"))
        if scraped:
            clean["scraped_at"] = scraped
        models[key] = clean
    return models