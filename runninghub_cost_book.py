# -*- coding: utf-8 -*-
"""RunningHub 费用账本的纯逻辑层（第二版，取代 runninghub_pricing 的历史统计路线）。

只做计算与校验，不碰网络、不碰磁盘。文件读写、锁、HTTP 路由都在 main.py 里。

## 三条来源，互不删除

每个“实际调用端点”一行账，行内含三栏彼此独立的记录：

1. ``official`` —— 官方标价。只有用户主动点“刷新价格”时才写入；失败一个字段
   都不改；已有实扣或手工价时不覆盖、不参与取值。
2. ``observed`` —— 每次任务成功返回的真实扣费。**绝对正确**，覆盖官网价。
   按提示词长度分桶（B 方案），桶随样本一起落库，改分档规则不必重算历史。
3. ``manual`` —— 管理员手填价格。权重最高，但**只覆盖估算、不覆盖实扣**：
   有实扣时以实扣为准，手工价只在悬浮说明里作对照。

读取顺序：手工价 → 实扣区间 → 官方标价 → unknown（诚实显示“费用待定”）。

## 实扣取值规则（2026-11-25 用真实控制台回执确认）

标准模型（``/openapi/v2/<endpoint>``）只收 API 费用，回执形如::

    {"consumeMoney": null, "consumeCoins": null, "taskCostTime": "0",
     "thirdPartyConsumeMoney": "0.068"}

且控制台“计费信息”的优惠后金额恰好等于 ``thirdPartyConsumeMoney``。所以标准模型
的实扣就是这个字段，**不能与 consumeMoney 相加**（run 工作流/应用时按秒计费的
consumeMoney 才另有值）。两个字段都为 null 才算本次没拿到金额。
"""

from typing import Any, Dict, List, Optional, Tuple

import re

COST_BOOK_SCHEMA_VERSION = 2

KINDS = {"model", "app", "workflow"}

# 每个端点最多保留的实扣样本数（FIFO，只存金额 > 0 的记录）。
OBSERVED_SAMPLE_CAP = 60

# 实扣样本的分桶维度：**分辨率优先**，提示词长度只在没有分辨率信息时兜底。
#
# 用户实测确认（2026-11-26）：RunningHub 标准模型按 resolution 计费，官网明码
# nano-banana-2.1 的 1k=0.03 / 2k=0.04 / 4k=0.1。只按提示词长度分桶会把 1k 和 2k
# 的扣费混在一个桶里取中位数，于是不论选 1k/2k/4k 都报同一个价——那正是用户报的 bug。
#
# 分辨率桶用官网自己的档位名（与 /openapi/v2 的 resolution 枚举一致）。
# 8k 也单列：画布的图片分辨率选项里有 8k，它的价格与 4k 不是一回事，混进 4k 会把
# 4k 的中位数抬高一个数量级。``auto`` 单列同理：平台自己挑档位，扣费不属于任何一档，
# 否则 auto 的扣费会混进某一档把那一档的中位数带偏。
VIDEO_RESOLUTION_BUCKETS: Tuple[str, ...] = ("480p", "720p", "1080p", "1440p", "2160p")
RESOLUTION_BUCKETS: Tuple[str, ...] = ("1k", "2k", "4k", "8k", "auto") + VIDEO_RESOLUTION_BUCKETS
RESOLUTION_BUCKET_NAMES = RESOLUTION_BUCKETS

# 提示词长度分桶（B 方案）：少于 500 字 / 500~2000 字 / 多于 2000 字。
# 只在调用方拿不到分辨率（例如个别视频/工作流任务）时才作为分桶依据。
PROMPT_BUCKETS: Tuple[Tuple[str, int], ...] = (
    ("short", 500),
    ("medium", 2000),
)
PROMPT_BUCKET_MEDIUM = "medium"
PROMPT_BUCKET_LARGE = "large"
# 合法桶名集合（_clean_samples 用它校验落库的桶，非法值一律当“未分桶”）。
PROMPT_BUCKET_NAMES = tuple(name for name, _ in PROMPT_BUCKETS) + (PROMPT_BUCKET_LARGE,)
# 两类桶名合起来才是账本里允许出现的值。
BUCKET_NAMES = RESOLUTION_BUCKET_NAMES + PROMPT_BUCKET_NAMES

# 分桶规则版本。``bucket_runninghub_observed_book()`` 只在账本记录的版本低于它时
# 才重新归位存量样本——规则升级（例如从“只按提示词长度”改成“按分辨率优先”）后
# 老账号的旧样本也能补对档位，而不需要用户手工删账本。
BUCKET_RULE_VERSION = 3

# 样本数到多少才认为实测区间可信（与前端文案阈值一起用）。
OBSERVED_RELIABLE_SAMPLES = 3

# 最高价 / 最低价 小于这个比值就算“每次扣的钱一样”。
# 定额计费的模型样本会是 0.04/0.04/0.04（比值 1.0），token 计费会散开（如
# 0.028~0.059，比值 2.1）。用它区分“报价”和“区间”，不需要知道模型属于哪种计费。
OBSERVED_STABLE_RATIO = 1.5

# 实测与官网价的差额超过这个比例就认为官网价过期（10% 以内算汇率/四舍五入级别的噪音）。
OFFICIAL_STALE_TOLERANCE = 0.1

SOURCE_OBSERVED = "observed"
SOURCE_MANUAL = "manual"
SOURCE_OFFICIAL = "official"
SOURCE_UNKNOWN = "unknown"

CONFIDENCE_HIGH = "high"
CONFIDENCE_MEDIUM = "medium"
CONFIDENCE_LOW = "low"
CONFIDENCE_UNKNOWN = "unknown"

SITE_CURRENCIES = {"cn": "CNY", "ai": "USD"}
DEFAULT_CURRENCY = "CNY"
SUPPORTED_CURRENCIES = ("CNY", "USD")


# --- 基础工具 ---------------------------------------------------------------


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


def quantile(sorted_values: List[float], fraction: float) -> float:
    """线性插值分位数；sorted_values 需已升序且非空。"""
    count = len(sorted_values)
    if count == 1:
        return sorted_values[0]
    position = (count - 1) * fraction
    lower = int(position)
    upper = min(lower + 1, count - 1)
    weight = position - lower
    return sorted_values[lower] * (1 - weight) + sorted_values[upper] * weight


def cost_key(profile_id: Any, kind: Any, endpoint: Any) -> str:
    """账本隔离键：配置组 | 类型 | 实际调用端点。

    不同配置组的同一个端点可能走不同密钥与折扣，绝不能跨组串用价格。
    """
    profile = str(profile_id or "").strip().lower() or "-"
    kind_text = str(kind or "").strip().lower() or "-"
    endpoint_text = str(endpoint or "").strip().strip("/")
    return "::".join((profile, kind_text, endpoint_text))


def empty_book() -> Dict[str, Any]:
    return {"schema_version": COST_BOOK_SCHEMA_VERSION, "entries": {}}


# 账本顶层除 entries 外的元信息（迁移标记、更新时间）要原样带下去，
# 否则每次读盘都会把它们丢掉，迁移与分桶标记就会反复重跑。
_BOOK_META_KEYS = ("migrated_at", "bucketed_at", "bucket_rule_version", "updated_at")


def normalize_book(raw: Any) -> Dict[str, Any]:
    """把磁盘上的账本读成可信结构；结构不合法时返回空账本。

    旧版 runninghub_price_stats.json 不是这个结构，由 main.py 负责一次性迁移，
    这里只认 v2 结构，避免把遗留的 ``samples`` 平铺数组误读成分桶样本。
    """
    if not isinstance(raw, dict) or raw.get("schema_version") != COST_BOOK_SCHEMA_VERSION:
        return empty_book()
    entries = raw.get("entries")
    if not isinstance(entries, dict):
        return empty_book()
    clean: Dict[str, Dict[str, Any]] = {}
    for key, entry in entries.items():
        if not isinstance(entry, dict):
            continue
        name = str(key or "").strip()
        if not name:
            continue
        row = dict(entry)
        # 样本一律经 _clean_samples 规整：读盘时就丢掉零金额/坏结构，下游不必再防。
        observed = row.get("observed")
        if isinstance(observed, dict):
            samples = _clean_samples(observed.get("samples"))
            if samples:
                kept = dict(observed)
                kept["samples"] = samples
                kept["count"] = len(samples)
                # summary 是 estimate 判断“实扣档是否可用”的唯一依据，必须由样本
                # 现算而不是信盘上的旧值：写样本的路径不一定重算它，样本被截断或
                # 币种切换后旧 summary 还会指向已经不存在的样本。
                kept["summary"] = observed_summary(samples)
                row["observed"] = kept
            else:
                row.pop("observed", None)
        clean[name] = row
    book: Dict[str, Any] = {"schema_version": COST_BOOK_SCHEMA_VERSION, "entries": clean}
    for key in _BOOK_META_KEYS:
        if raw.get(key) is not None:
            book[key] = raw[key]
    return book


# --- 实扣取值 ---------------------------------------------------------------

_NULL_MONEY_TEXTS = {"", "null", "none", "nan", "undefined"}


def money_from_usage(raw_usage: Any) -> Optional[float]:
    """从上游 ``usage`` 里取本次真实扣费金额。

    标准模型只有 ``thirdPartyConsumeMoney`` 有值；跑工作流/应用时 ``consumeMoney``
    （按秒计费）才另有值。两者取“有值的那个”，**绝不相加**：标准模型下相加虽不会
    错（另一个是 null），但会把“按秒 + 三方”的语义写错，并且在 consumeMoney 有值
    的应用任务上重复计算。两个都为 null 时返回 None，表示这次没拿到金额。
    """
    if not isinstance(raw_usage, dict):
        return None
    for key in ("thirdPartyConsumeMoney", "consumeMoney"):
        text = raw_usage.get(key)
        if isinstance(text, str) and text.strip().lower() in _NULL_MONEY_TEXTS:
            continue
        money = as_money(text)
        if money is not None and money > 0:
            return money
    return None


def usage_from_response(raw_response: Any) -> Optional[Dict[str, Any]]:
    """从提交/查询响应里定位 usage 对象；入参本身就是 usage 也直接认。"""
    if not isinstance(raw_response, dict):
        return None
    if "consumeMoney" in raw_response or "thirdPartyConsumeMoney" in raw_response:
        return raw_response
    usage = raw_response.get("usage")
    if isinstance(usage, dict):
        return usage
    # /openapi/v2/query 把每个子任务的 usage 挂在 taskUsageList 上；标准模型任务只有一条，
    # 取第一条即可，多条时也取第一条（同一任务共享同一次扣费语义）。
    task_rows = raw_response.get("taskUsageList")
    if isinstance(task_rows, list):
        for row in task_rows:
            if isinstance(row, dict) and isinstance(row.get("usage"), dict):
                return row["usage"]
    data = raw_response.get("data")
    if isinstance(data, dict):
        nested = data.get("usage")
        if isinstance(nested, dict):
            return nested
        # 老接口把计费放在 data 里平铺（code/money/coinCount 之外少见），一并兜住。
        if "consumeMoney" in data or "thirdPartyConsumeMoney" in data:
            return data
    return None


# --- 提示词分桶 -------------------------------------------------------------


def resolution_bucket(res: Any) -> str:
    """把本次分辨率标签归到 ``1k`` / ``2k`` / ``4k``；认不出返回空串。

    官网档位名就是这三个词（``/openapi/v2`` 的 resolution 枚举）。画布上也可能存
    具体像素（``2048x2048``）或画幅（``1.5K``），统一按百万像素就近归到三档之一：

    * <= 2.36MP（约 1k 档）→ ``1k``
    * <= 8MP（约 2k 档）→ ``2k``
    * 更大 → ``4k``

    边界取在官方档位名的交界处（1k≈1.05MP、2k≈4.19MP、4k≈16.8MP），不靠猜。
    """
    text = str(res or "").strip()
    if not text:
        return ""
    lowered = text.lower()
    # “自动”是平台自己挑档位，单独成桶；它不是“没拿到分辨率”，不能退到提示词桶。
    if lowered in ("auto", "default", "自动"):
        return "auto"
    # 先认显式的 1k/2k/4k/8k 写法（含 "1K"、"1 k"、"resolution: 2k"）。
    match = re.search(r"(?<![0-9.])([1248])\s*k(?![a-z0-9])", lowered)
    if match:
        return f"{match.group(1)}k"
    # 视频用 720p/1080p 这种短边写法，**不能**折成 1k/2k：720p 与 1080p 都会落进
    # 同一档，实测样本混在一起取中位数，改分辨率金额就不动了。单独成桶。
    short_side = _SHORT_SIDE_RE.search(text)
    if short_side:
        return f"{short_side.group(1)}p"
    megapixels = _res_megapixels(text)
    if megapixels is None:
        return ""
    if megapixels <= 2.36:
        return "1k"
    if megapixels <= 8.0:
        return "2k"
    if megapixels <= 30.0:
        return "4k"
    return "8k"


def sample_bucket(res: Any = None, prompt: Any = None) -> str:
    """决定这次扣费归到哪个桶：分辨率优先，其次提示词长度，都没有返回空串。

    分辨率是 RunningHub 标准模型的真实计价维度，必须在第一优先级——按提示词长度
    给按分辨率计费的模型分桶，等于把 1k 和 2k 的扣费混在一起取中位数。
    """
    by_res = resolution_bucket(res)
    if by_res:
        return by_res
    return prompt_bucket(prompt)


def prompt_bucket(prompt: Any) -> str:
    """按提示词长度分桶；空提示词归到 short 桶（真实扣费通常按最小档计）。

    ``prompt`` 既可以是提示词文本，也可以是它的字符数——两者都能正确落桶。
    **整数一定按“字数”理解**：``len(str(1200))`` 只有 4，会把一条长提示词的扣费
    错记成短提示词样本，进而把这一档的估值压到几分之一。

    ``None`` 表示“这次没拿到提示词长度”（不是空提示词），返回空串：样本照收但
    不归任何档，只在“全部样本”兜底时出现，绝不冒充某一档。
    """
    if prompt is None:
        return ""
    if isinstance(prompt, bool):
        length = 0
    elif isinstance(prompt, int):
        length = max(0, prompt)
    else:
        length = len(str(prompt))
    for name, limit in PROMPT_BUCKETS:
        if length < limit:
            return name
    return PROMPT_BUCKET_LARGE


def bucket_label(bucket: Any) -> str:
    """桶的中文说明，给悬浮提示用（分辨率桶与提示词长度桶都能认）。"""
    name = str(bucket or "").strip()
    if name == "auto":
        return "自动分辨率"
    if name in VIDEO_RESOLUTION_BUCKETS:
        return f"{name.upper()} 分辨率"
    if name in RESOLUTION_BUCKET_NAMES:
        return f"{name.upper()} 分辨率"
    return prompt_bucket_label(name)


def prompt_bucket_label(bucket: Any) -> str:
    """桶的中文说明，给悬浮提示用。"""
    name = str(bucket or "").strip()
    if not name:
        return "未记录提示词长度"
    for index, (item, limit) in enumerate(PROMPT_BUCKETS):
        if item != name:
            continue
        lower = 0 if index == 0 else PROMPT_BUCKETS[index - 1][1]
        return f"{lower}~{limit}字" if lower else f"少于{limit}字"
    return f"多于{PROMPT_BUCKETS[-1][1]}字"


# --- 实扣样本 ---------------------------------------------------------------


def _clean_samples(rows: Any) -> List[Dict[str, Any]]:
    """把落库的样本行规整成 ``{amount, bucket, at, event_id, quantity}``；无金额的行丢弃。

    ``bucket`` 为空表示“这条扣费没记录提示词长度”（旧样本或调用方没传字数），
    一律保留为空、不推断成某一档：读的时候空桶样本只作为“全部样本”兜底，
    不会被当成短提示词样本去给长提示词报价。

    ``quantity`` 是那次调用要了几个结果（图片张数/视频条数）。它只用来判断
    样本之间是否可比、以及本次选择的数量和样本是否一致，**绝不参与乘法**：
    ``amount`` 已经是那次调用实际扣掉的总钱数。
    """
    clean: List[Dict[str, Any]] = []
    for row in rows if isinstance(rows, list) else []:
        if not isinstance(row, dict):
            continue
        amount = as_money(row.get("amount"))
        if amount is None or amount <= 0:
            continue
        bucket = str(row.get("bucket") or "").strip()
        if bucket not in BUCKET_NAMES:
            bucket = ""
        try:
            at = float(row.get("at") or 0)
        except (TypeError, ValueError):
            at = 0.0
        try:
            quantity = int(row.get("quantity") or 0)
        except (TypeError, ValueError):
            quantity = 0
        event_id = str(row.get("event_id") or "").strip()
        clean.append({"amount": amount, "bucket": bucket, "at": at, "event_id": event_id,
                      "quantity": max(0, quantity)})
    return clean


def observed_summary(
    rows: Any, bucket: Optional[str] = None, *, single_bucket: bool = False
) -> Optional[Dict[str, Any]]:
    """把样本收敛成单价统计 ``{count, median, low, high, quantity, quantityUniform, unitKnown}``。

    ``bucket`` 为空时用全部样本。某个桶还没有样本时**不拿别的桶顶替**：那会把
    长提示词的估值报低好几倍，调用方应退回到“全部样本”并如实标注。

    ``single_bucket=True`` 表示“只看这一个桶，别合并别的桶”；``bucket`` 为空时即为
    “只看还没分桶的样本”。估价走这个模式（见 :func:`observed_result`），后台展示
    仍用默认模式看全量走势。

    **返回的金额是单价，不是那一次的总价。** 样本里存的是那次调用实际扣掉的总钱数
    （``amount``）和那次要了几个（``quantity``），这里统一折算成单价再统计——否则
    “跑 1 张 $0.04”和“跑 4 张 $0.16”会被当成两个不同的价而判成波动，而把它们混进
    同一个中位数又会让加张数时金额不动。折算后两者都是 $0.04/张，报价时再乘回去。

    数量未知的历史样本（``quantity`` 为 0）不参与单价统计，只能通过
    ``quantityUnknown`` 报告出来，由调用方决定是否只按单次使用。
    """
    clean = _clean_samples(rows)
    wanted = str(bucket or "").strip()
    if wanted or single_bucket:
        clean = [row for row in clean if row["bucket"] == wanted]
    if not clean:
        return None
    # 有数量的样本折成单价；没有数量的样本单独统计，不能混进单价序列。
    unit_rows = [row for row in clean if row["quantity"] > 0]
    unknown_rows = [row for row in clean if row["quantity"] <= 0]
    ordered = sorted(row["amount"] / row["quantity"] for row in unit_rows)
    quantities = [row["quantity"] for row in unit_rows]
    uniform = bool(quantities) and len(set(quantities)) == 1
    if not ordered:
        return {
            "count": 0,
            "low": None,
            "high": None,
            "median": None,
            "p25": None,
            "p75": None,
            "quantity": 0,
            "quantityUniform": False,
            "unitKnown": False,
            "quantityUnknown": len(unknown_rows),
            "unknownLow": min((row["amount"] for row in unknown_rows), default=None),
            "unknownHigh": max((row["amount"] for row in unknown_rows), default=None),
            "unknownMedian": None if not unknown_rows else round(
                quantile(sorted(row["amount"] for row in unknown_rows), 0.5), 6
            ),
        }
    return {
        "count": len(ordered),
        "low": ordered[0],
        "high": ordered[-1],
        "median": round(quantile(ordered, 0.5), 6),
        "p25": round(quantile(ordered, 0.25), 6),
        "p75": round(quantile(ordered, 0.75), 6),
        "quantity": quantities[-1] if quantities else 0,
        "quantityUniform": uniform,
        "unitKnown": True,
        "quantityUnknown": len(unknown_rows),
        "unknownLow": min((row["amount"] for row in unknown_rows), default=None),
        "unknownHigh": max((row["amount"] for row in unknown_rows), default=None),
        "unknownMedian": None if not unknown_rows else round(
            quantile(sorted(row["amount"] for row in unknown_rows), 0.5), 6
        ),
    }


def is_stable(summary: Optional[Dict[str, Any]]) -> bool:
    """这组实测样本是否“每次扣的钱基本一样”。

    只看最高/最低的比值，不看方差：样本少时方差没用，而比值对“是不是同一个价”
    这个判断足够。最低价 <=0（不该出现，扣费为 0 的样本不入账）按不稳定处理。
    """
    if not isinstance(summary, dict):
        return False
    try:
        low = float(summary.get("low"))
        high = float(summary.get("high"))
    except (TypeError, ValueError):
        return False
    if low <= 0 or high <= 0:
        return False
    return (high / low) < OBSERVED_STABLE_RATIO


def apply_observed(
    entry: Optional[Dict[str, Any]],
    amount: Any,
    bucket: Any,
    observed_at: float,
    currency: Optional[str] = None,
    event_id: Any = None,
    quantity: Any = None,
) -> Optional[Dict[str, Any]]:
    """把一次实扣并入 ``observed`` 栏并返回更新后的行（不改入参）。

    ``amount`` 必须是**那一次调用实际扣掉的总钱数**（上游 returned 的
    thirdPartyConsumeMoney 之类），不是单价；``quantity`` 只记下那次要了几个
    结果，供读取时判断样本是否可比，**不参与任何乘法**。

    金额 <=0 或非法返回 None，表示不该记录（失败任务没有扣费）。
    配置组切了结算站点（新样本币种与旧样本不同）时清空旧样本，绝不混算。
    ``event_id`` 记下这条扣费来自哪次用量事件，事后能从审计里补出提示词长度。
    """
    money = as_money(amount)
    if money is None or money <= 0:
        return None
    row = dict(entry or {})
    observed = dict(row.get("observed") or {})
    normalized_cur = normalize_currency(currency) if currency else None
    existing_cur = normalize_currency(observed.get("currency")) if observed.get("currency") else None
    if normalized_cur and existing_cur and normalized_cur != existing_cur:
        rows: List[Dict[str, Any]] = []
    else:
        rows = _clean_samples(observed.get("samples"))
    try:
        at = float(observed_at)
    except (TypeError, ValueError):
        at = 0.0
    sample: Dict[str, Any] = {"amount": money, "bucket": str(bucket or "").strip(), "at": at}
    event_text = str(event_id or "").strip()
    if event_text:
        sample["event_id"] = event_text
    try:
        count = int(quantity or 0)
    except (TypeError, ValueError):
        count = 0
    if count > 0:
        sample["quantity"] = count
    rows.append(sample)
    if len(rows) > OBSERVED_SAMPLE_CAP:
        rows = rows[-OBSERVED_SAMPLE_CAP:]
    observed["samples"] = rows
    observed["count"] = len(rows)
    if normalized_cur:
        observed["currency"] = normalized_cur
    observed["last_at"] = at
    row["observed"] = observed
    return row


def has_event_sample(entry: Optional[Dict[str, Any]], event_id: Any) -> bool:
    """这一行里是否已经记过 ``event_id`` 对应的那笔扣费。

    收口路径不止一条（用量事件收口、图层拆分、视频各自都会带着同一个上游响应
    调记账口），同一个 event_id 必须只进样本一次，否则同一笔钱被记成两笔，
    实扣中位数会直接翻倍。样本超出容量被截断后旧 event_id 会消失，这只是让
    “很久以前的重复”重新可能，不影响近期正确性。
    """
    key = str(event_id or "").strip()
    if not key or not isinstance(entry, dict):
        return False
    observed = entry.get("observed")
    if not isinstance(observed, dict):
        return False
    for row in _clean_samples(observed.get("samples")):
        if str(row.get("event_id") or "") == key:
            return True
    return False


def _has_resolution_bucket(rows: Any) -> bool:
    """样本里是否已经存在“按分辨率分好的”桶（说明这个模型是按分辨率计费的）。"""
    for row in _clean_samples(rows):
        if str(row.get("bucket") or "") in RESOLUTION_BUCKET_NAMES:
            return True
    return False


def observed_result(
    entry: Optional[Dict[str, Any]],
    bucket: Optional[str] = None,
    fallback_bucket: Optional[str] = None,
    quantity: Any = None,
) -> Optional[Dict[str, Any]]:
    """实扣栏给出的估价；没有样本返回 None 交给下一档。

    收敛规则（用户定的兜底策略：不管一开始价格怎么定的，跑过几次后以实扣为准）：

    * 样本 1~2 条：给 min~max 区间，**不假装是统计结论**；
    * 样本 >=3 条且稳定（最高/最低 < ``OBSERVED_STABLE_RATIO``）：报中位数，标“实测稳定”；
    * 样本 >=3 条但波动大：给 min~max 区间，标“波动”。

    这样定额模型（样本全是同一个数）会收敛成单值，token 模型（样本散开）会如实
    给区间——**不需要知道模型属于哪种计费类型**，样本自己会说话。

    金额口径：样本折成**单价**统计（见 :func:`observed_summary`），这里再乘本次要的
    ``quantity``。所以“跑 1 张 $0.04”之后把张数改成 4，报出来是 $0.16，而不是死守 $0.04。

    ``bucket`` 为空表示“本次调用的分桶键无从得知”，此时不能断言样本属于哪一档：
    * 给了 ``fallback_bucket``：改为查这一档，并在说明里点明是用它代替；
    * 没给：只把“也是未分桶”的样本当成可用的全局结论，**绝不合并有档位的样本**
      ——否则 1k 的价会被拿去报 2k。
    """
    if not isinstance(entry, dict):
        return None
    observed = entry.get("observed")
    if not isinstance(observed, dict):
        return None
    rows = observed.get("samples")
    currency = normalize_currency(observed.get("currency") or DEFAULT_CURRENCY)
    wanted = str(bucket or "").strip()
    substituted = ""
    if not wanted:
        wanted = str(fallback_bucket or "").strip()
        if wanted:
            substituted = wanted
    summary = observed_summary(rows, bucket=wanted, single_bucket=True)
    exact_bucket = True
    if summary is None and wanted and _has_resolution_bucket(rows):
        # 该分辨率档还没有样本，但别的分辨率档有：**不拿别的分辨率顶替**。
        # 1k 的 0.03 拿去报 4k 会低报一个数量级，宁可退回官网价（调用方下一档）。
        return None
    if summary is None and wanted:
        # 该长度档还没有样本：退回全部样本，但要标注，不能假装精确。
        summary = observed_summary(rows)
        exact_bucket = False
    if summary is None:
        return None
    requested = _requested_quantity(quantity)
    count = summary["count"]
    note = ""
    unit_known = bool(summary.get("unitKnown"))
    if not unit_known:
        # 历史样本没记数量：说不出单价，只能在"本次也是 1 个"时按总额用。
        if requested > 1:
            return None
        amount = summary.get("unknownMedian")
        low = summary.get("unknownLow")
        high = summary.get("unknownHigh")
        if amount is None:
            return None
        unknown_note = "实测样本没有记录张数，按单次总价参考"
        if not exact_bucket:
            unknown_note = f"{unknown_note}；该档尚无实测，按全部样本估算"
        if substituted:
            unknown_note = f"{unknown_note}；本次分辨率未知，按 {bucket_label(substituted)} 的实测估算"
        return _make_result(
            amount, low, high, CONFIDENCE_LOW, SOURCE_OBSERVED,
            samples=int(summary.get("quantityUnknown") or 0),
            currency=currency,
            bucket=str(wanted) if exact_bucket else "",
            note=unknown_note,
            quantity=requested,
            quantity_uniform=True,
        )
    stable = is_stable(summary)
    if count >= OBSERVED_RELIABLE_SAMPLES and stable:
        # 样本够多且单价离散很小：中位数就是这一档的单价，区间收敛成一个点。
        unit = summary["median"]
        unit_low = unit_high = unit
        confidence = CONFIDENCE_HIGH
        note = "实测稳定"
    elif count >= OBSERVED_RELIABLE_SAMPLES:
        # 样本够多但单价仍不一样（token 计价之类）：如实给区间。
        unit, unit_low, unit_high = summary["median"], summary["low"], summary["high"]
        confidence = CONFIDENCE_MEDIUM
        note = "实测波动"
    else:
        # 样本太少，不能声称中位数是结论；给实测区间并标次数。
        unit, unit_low, unit_high = summary["median"], summary["low"], summary["high"]
        confidence = CONFIDENCE_LOW
        note = "实测样本不足"
    amount = unit * requested
    low = unit_low * requested
    high = unit_high * requested
    if low == high:
        amount = low
    if requested > 1:
        note = f"{note}（单价 × {requested} 张）"
    if not exact_bucket:
        note = f"{note}；该档尚无实测，按全部样本估算"
    if substituted:
        note = f"{note}；本次分辨率未知，按 {bucket_label(substituted)} 的实测估算"
    return _make_result(
        amount,
        low,
        high,
        confidence,
        SOURCE_OBSERVED,
        samples=count,
        currency=currency,
        bucket=str(wanted) if exact_bucket else "",
        note=note,
        quantity=requested,
        quantity_uniform=bool(summary.get("quantityUniform")),
        unit_amount=unit,
    )


def _requested_quantity(quantity: Any) -> int:
    """本次要几个结果；缺省按 1。用于把实测单价乘回总价。"""
    try:
        value = int(float(quantity))
    except (TypeError, ValueError):
        return 1
    return value if value > 0 else 1


# --- 手工价与官方价 ---------------------------------------------------------


def manual_result(entry: Optional[Dict[str, Any]], quantity: Any = None) -> Optional[Dict[str, Any]]:
    """管理员手填价；没有返回 None。单价 × 数量，fixed 不计数量。"""
    if not isinstance(entry, dict):
        return None
    manual = entry.get("manual")
    if not isinstance(manual, dict):
        return None
    currency = normalize_currency(manual.get("currency") or DEFAULT_CURRENCY)
    billing = str(manual.get("billing") or "fixed").strip().lower()
    unit = as_money(manual.get("unit"))
    if unit is None or unit <= 0:
        return None
    factor = 1.0 if billing == "fixed" else _quantity(quantity, manual.get("default_quantity"))
    amount = unit * factor
    return _make_result(
        amount, amount, amount, CONFIDENCE_HIGH, SOURCE_MANUAL,
        currency=currency, note=str(manual.get("note") or "")[:120],
    )


def official_result(
    entry: Optional[Dict[str, Any]], quantity: Any = None, res: Any = None
) -> Optional[Dict[str, Any]]:
    """官方标价；有分档时按本次分辨率收敛成一档。"""
    if not isinstance(entry, dict):
        return None
    official = entry.get("official")
    if not isinstance(official, dict):
        return None
    currency = normalize_currency(official.get("currency") or DEFAULT_CURRENCY)
    billing = str(official.get("billing") or "fixed").strip().lower()
    tiers = official.get("tiers")
    if not tiers:
        # 落盘只有档位名的写法（notes = {"1k": 0.03, "2k": 0.04, ...}）时同样要按档收敛，
        # 否则 1k/2k/4k 会被压成 unit 单一价，任何分辨率都报最低档。
        notes = official.get("notes")
        if isinstance(notes, dict) and len(notes) > 1:
            tiers = notes
    picked_detail = _pick_tier_detail(tiers, res, quantity) if tiers else None
    picked = picked_detail[0] if picked_detail else None
    # 档位名里已经写明时长（如 "720p · 8"）：这一档的价就是那段时长的总价，
    # 再乘一次数量会把 5 秒的 0.38 报成 25 秒的钱。
    picked_has_quantity = bool(picked_detail and picked_detail[1])
    unit = as_money(official.get("unit"))
    if (unit is None or unit <= 0) and picked is None:
        return None
    factor = 0.0 if picked_has_quantity else (1.0 if billing == "fixed" else _quantity(quantity, official.get("default_quantity")))
    if picked is not None:
        # 挑到具体档位：这一档就是本次的价，区间收敛成一个点。
        amount = low = high = picked if picked_has_quantity else picked * factor
    else:
        amount = unit * factor
        low_unit = as_money(official.get("low"))
        high_unit = as_money(official.get("high"))
        low = (low_unit * factor) if (low_unit and low_unit > 0) else amount
        high = (high_unit * factor) if (high_unit and high_unit > 0) else amount
    if low > high:
        low, high = high, low
    return _make_result(
        amount, low, high, CONFIDENCE_LOW, SOURCE_OFFICIAL,
        currency=currency, note=str(official.get("price_text") or "")[:120],
    )


def _quantity(quantity: Any, default_quantity: Any) -> float:
    for candidate in (quantity, default_quantity, 1):
        try:
            number = float(candidate)
        except (TypeError, ValueError):
            continue
        if number and number > 0:
            return number
    return 1.0


_RES_RE = re.compile(r"(\d+(?:\.\d+)?)\s*[kK]", re.IGNORECASE)
_MEGAPIXEL_RE = re.compile(r"(\d+(?:\.\d+)?)\s*万?\s*(?:像素|px|pixel)", re.IGNORECASE)
# 官方档位名里最常见的写法是 "≤2.36MP" / ">2.36MP"，单独认一个 MP 单位。
_MP_UNIT_RE = re.compile(r"(\d+(?:\.\d+)?)\s*(?:MP|Mpx|megapixels?)\b", re.IGNORECASE)
_DIMENSIONS_RE = re.compile(r"(\d{3,5})\s*[x×*]\s*(\d{3,5})", re.IGNORECASE)
# 视频官方档位用 "720p/1080p" 这种**短边**写法；不认它就会把整档价格算不出来。
_SHORT_SIDE_RE = re.compile(r"(?<![0-9])(480|540|720|1080|1440|2160)\s*[pP](?![a-zA-Z0-9])")
_SHORT_SIDE_16_9 = {"480": 854.0, "540": 960.0, "720": 1280.0, "1080": 1920.0, "1440": 2560.0, "2160": 3840.0}


def _res_megapixels(res: Any) -> Optional[float]:
    """把档位说明里的“≤2.36MP / 236万像素 / 1024x1024 / 2K”解析成百万像素。"""
    text = str(res or "").strip()
    if not text:
        return None
    match = _MP_UNIT_RE.search(text)
    if match:
        return float(match.group(1))
    match = _DIMENSIONS_RE.search(text)
    if match:
        return (float(match.group(1)) * float(match.group(2))) / 1_000_000.0
    match = _SHORT_SIDE_RE.search(text)
    if match:
        # 720p/1080p 只给了短边，按 16:9 还原成像素数，和 "1280x720" 落到同一档。
        short = _SHORT_SIDE_16_9.get(match.group(1))
        if short:
            return (short * short * 9.0 / 16.0) / 1_000_000.0
    match = _MEGAPIXEL_RE.search(text)
    if match:
        value = float(match.group(1))
        return value if value > 1000 else value / 100.0
    match = _RES_RE.search(text)
    if match:
        value = float(match.group(1))
        return (value * 1024.0) ** 2 / 1_000_000.0
    try:
        pixels = float(text)
    except (TypeError, ValueError):
        return None
    if pixels >= 100000:
        return pixels / 1_000_000.0
    return None


def _tier_rows(tiers: Any) -> List[Tuple[float, float]]:
    """把档位写成统一口径：``[(上限像素, 单价)]`` 或 ``[(下限像素, 单价)]``。

    真实来源是官网的 ``{"≤2.36MP": 0.016, ">2.36MP": 0.081}`` 这种“带比较符的档位名”，
    所以档位名的比较符本身就是边界值；也兼容 ``[[上限, 单价], ...]`` 的旧写法。
    """
    rows: List[Tuple[float, float]] = []
    if isinstance(tiers, dict):
        items = list(tiers.items())
    elif isinstance(tiers, (list, tuple)):
        items = []
        for item in tiers:
            if isinstance(item, (list, tuple)) and len(item) >= 2:
                # 旧写法没有比较符，按“上限”理解：取档位名里的数字当上限。
                items.append((item[0], item[1]))
            elif isinstance(item, dict):
                items.append((item.get("label"), item.get("price")))
    else:
        return rows
    for label, price in items:
        money = as_money(price)
        text = str(label or "").strip()
        if money is None or money <= 0 or not text:
            continue
        value = _res_megapixels(text) or as_money(text)
        if value is None or value <= 0:
            continue
        # "<" / ">" 是排他边界：用极小量错开，免得 ≤236万 与 >236万 撞在同一个阈值上。
        if ">" in text:
            value += 1e-6
        elif "<" in text:
            value -= 1e-6
        rows.append((value, money))
    return rows


_TIER_SECONDS_RE = re.compile(r"(?<![0-9.])(\d{1,3})(?![0-9.%])")
_TIER_SEPARATORS = ("·", "・", "•", "|", "/")


def _tier_seconds(label: Any) -> Optional[int]:
    """档位名里带的“时长/数量”数字，例如 ``720p · 8`` 的 8。

    官网对视频是**按 分辨率 × 时长**报价的（``720p · 5`` = 0.38、``720p · 10`` = 0.75），
    只按分辨率挑档会把 15 秒的价报成 5 秒的价。这里把第二段纯数字认成时长。
    """
    text = str(label or "").strip()
    if not text:
        return None
    for sep in _TIER_SEPARATORS:
        if sep in text:
            head, _, tail = text.partition(sep)
            break
    else:
        return None
    candidate = tail.strip()
    # 后面还可能跟着单位（"5s"/"5 秒"），取第一段数字即可；带 % 的是折扣不是时长。
    if "%" in candidate:
        return None
    match = _TIER_SECONDS_RE.search(candidate)
    if not match:
        return None
    try:
        value = int(match.group(1))
    except (TypeError, ValueError):
        return None
    return value if value > 0 else None


def _pick_tier_detail(tiers: Any, res: Any, quantity: Any = None) -> Optional[Tuple[float, bool]]:
    """挑档，返回 ``(单价, 该价是否已经把数量算进去了)``；挑不出返回 None。

    两种档位写法必须分别对待：

    * **边界写法**（``≤2.36MP`` / ``>2.36MP``）：取“第一个边界 >= 本次像素”的档，
      价格是每张的单价，调用方要再乘数量。
    * **枚举写法**（``720p · 8`` / ``1k`` / ``4k``）：档位名里已经把分辨率和时长写死，
      这一档的价格就是**跑这么长时间的总价**，调用方绝不能再乘一次时长，否则
      5 秒 $0.38 会被报成 25 秒的钱。

    分辨率和时长都对不上时返回 None——宁可交给官网的低~高区间，也不猜一个数。
    """
    megapixels = _res_megapixels(res)
    parsed = _tier_rows(tiers)
    if not parsed:
        return None
    labels = list(tiers.keys()) if isinstance(tiers, dict) else []
    boundary_style = any(("≤" in str(x) or ">" in str(x) or "<" in str(x)) for x in labels)
    if boundary_style:
        if megapixels is None:
            return None
        parsed.sort()
        for limit, price in parsed:
            if megapixels <= limit:
                return (price, False)
        return (parsed[-1][1], False)
    # 枚举写法：逐档对齐分辨率与时长。
    wanted_seconds = None
    try:
        value = int(float(quantity))
        wanted_seconds = value if value > 0 else None
    except (TypeError, ValueError):
        wanted_seconds = None
    entries = []
    for label, price in (tiers.items() if isinstance(tiers, dict) else []):
        money = as_money(price)
        if money is None or money <= 0:
            continue
        entries.append({
            "mp": _res_megapixels(label),
            "seconds": _tier_seconds(label),
            "price": money,
        })
    if not entries:
        return None
    # 先按时长过滤：档位写了秒数就必须对上，没写秒数的档位留着兜底。
    with_seconds = [item for item in entries if item["seconds"] is not None]
    if wanted_seconds is not None and with_seconds:
        matched = [item for item in entries if item["seconds"] == wanted_seconds]
        if matched:
            entries = matched
        else:
            plain = [item for item in entries if item["seconds"] is None]
            if not plain:
                return None
            entries = plain
    elif with_seconds and wanted_seconds is None:
        # 时长都不知道，条目又按秒分档：只有各档同价才敢报。
        prices = {item["price"] for item in entries}
        if len(prices) != 1:
            return None
        return (next(iter(prices)), True)
    # 再按分辨率过滤：取最接近本次像素的档，差太远就不认。
    if megapixels is not None:
        with_res = [item for item in entries if item["mp"] is not None]
        if with_res:
            best = min(abs(item["mp"] - megapixels) for item in with_res)
            tolerance = max(best * 0.35, 0.25)
            near = [item for item in with_res if abs(item["mp"] - megapixels) <= tolerance]
            if near:
                entries = near
            else:
                # 超出官网档位范围：高于最高档按最高档算（不可能更便宜），
                # 低于最低档按最低档算；夹在中间却对不上，说明档位口径不同，不猜。
                top = max(item["mp"] for item in with_res)
                bottom = min(item["mp"] for item in with_res)
                if megapixels >= top:
                    entries = [item for item in with_res if item["mp"] == top]
                elif megapixels <= bottom:
                    entries = [item for item in with_res if item["mp"] == bottom]
                else:
                    return None
        else:
            entries = with_res
    prices = {item["price"] for item in entries}
    if len(prices) != 1:
        return None
    # 挑中的档位如果带秒数，价格已经是那段时长的总价，调用方不能再乘。
    encodes_quantity = any(item["seconds"] is not None for item in entries)
    return (next(iter(prices)), encodes_quantity)


def _pick_tier(tiers: Any, res: Any, quantity: Any = None) -> Optional[float]:
    """兼容旧调用：只要单价。"""
    detail = _pick_tier_detail(tiers, res, quantity)
    return detail[0] if detail else None


# --- 对外结果 ---------------------------------------------------------------


def _make_result(
    amount, low, high, confidence, source, samples=0, currency=None, note="", bucket="",
    quantity=0, quantity_uniform=False, unit_amount=None,
) -> Dict[str, Any]:
    payload = {
        "amount": None if amount is None else round(float(amount), 4),
        "low": None if low is None else round(float(low), 4),
        "high": None if high is None else round(float(high), 4),
        "confidence": confidence,
        "source": source,
        "samples": int(samples or 0),
        "note": note,
        "currency": currency,
        "bucket": bucket,
    }
    # 只有实扣来源才有"样本是在多少个结果下跑出来的"这一说法。
    if source == SOURCE_OBSERVED:
        payload["quantity"] = int(quantity or 0)
        payload["quantityUniform"] = bool(quantity_uniform)
        # 单价：金额已经是"单价 × 本次数量"的总价，页面要说明单张多少钱时用它。
        if unit_amount is not None:
            payload["unitAmount"] = round(float(unit_amount), 4)
    return payload


def empty_result() -> Dict[str, Any]:
    return _make_result(None, None, None, CONFIDENCE_UNKNOWN, SOURCE_UNKNOWN)


def official_disagrees(observed: Optional[Dict[str, Any]], official: Optional[Dict[str, Any]]) -> bool:
    """实测样本是否已经足够推翻官网价。

    条件是“样本够多 + 波动小 + 与官网价差得明显”，三个同时满足才算官网价过期：

    * 样本不足时差额可能只是运气，不能据此判定官网价错；
    * 波动大说明这个模型按量计费，官网那个单次价本来就只是一个参考点，不属于“错”；
    * 差异不到 ``OFFICIAL_STALE_TOLERANCE`` 属于四舍五入/汇率级别的噪音。

    用户定的规则是“永远以实测为准”，所以判定成立后调用方直接采信实测金额，
    并在结果里标 ``officialStale``，让设置页能显示“官网价与实际不符”。
    """
    if not isinstance(observed, dict) or not isinstance(official, dict):
        return False
    try:
        samples = int(observed.get("samples") or 0)
    except (TypeError, ValueError):
        samples = 0
    if samples < OBSERVED_RELIABLE_SAMPLES:
        return False
    if not is_stable(observed):
        return False
    measured = as_money(observed.get("amount"))
    quoted = as_money(official.get("amount"))
    if measured is None or quoted is None or measured <= 0 or quoted <= 0:
        return False
    currency_a = normalize_currency(observed.get("currency"))
    currency_b = normalize_currency(official.get("currency"))
    if currency_a and currency_b and currency_a != currency_b:
        return False
    return abs(measured - quoted) / quoted > OFFICIAL_STALE_TOLERANCE


def _infer_bucket(res: Any, rows: Any) -> str:
    """本次分辨率没带过来时，从已有样本的分档推断本次属于哪一档。

    Composer 里的分辨率经常还是默认的 ``auto``（新画布的默认值），但样本已经按
    1k/2k/4k 分好了：这时如果拿“未分桶样本”或“全部样本”去估，用户看到的永远是
    老价格。规则——只用**唯一确定了某个分辨率**的样本推断（只有 1k 样本就说明跑的是
    1k）；有多个分辨率并存、或历史上写过比例值（``""`` 桶遗留），就什么都不推，
    宁可显示官网价，也不能拿 1k 的价去报 2k。
    """
    if str(res or "").strip():
        return ""
    seen = set()
    for row in _clean_samples(rows):
        value = str(row.get("bucket") or "")
        if value in RESOLUTION_BUCKET_NAMES:
            seen.add(value)
    if len(seen) == 1:
        return next(iter(seen))
    return ""


def estimate(
    entry: Optional[Dict[str, Any]],
    quantity: Any = None,
    res: Any = None,
    bucket: Optional[str] = None,
) -> Dict[str, Any]:
    """按 实扣 → 手工价 → 官方价 的顺序给出预估；都没有返回 unknown。

    实扣排最前是用户定的“永远以实测为准”：不管一开始的价是怎么定的，跑过几次
    有样本后就以实际扣费为准。手工价只覆盖**估算**——两者都有时徽标会把实扣除价
    一并写进悬浮说明，实扣永远不被手工价伪装成别的数。
    """
    manual = manual_result(entry, quantity)
    fallback = ""
    if not str(bucket or "").strip():
        observed_rows = (entry or {}).get("observed") if isinstance(entry, dict) else None
        fallback = _infer_bucket(res, (observed_rows or {}).get("samples"))
    observed = observed_result(entry, bucket=bucket, fallback_bucket=fallback, quantity=quantity)
    official = official_result(entry, quantity, res)
    if observed:
        result = dict(observed)
        # 实测已能推翻官网价：标出来，设置页据此提示“官网价与实际不符，已采用实测”。
        if manual:
            result["manual"] = _reference(manual)
        if official and official_disagrees(observed, official):
            result["officialStale"] = True
            result["official"] = _reference(official)
        return result
    if manual:
        result = dict(manual)
        if official:
            result["official"] = _reference(official)
        return result
    if official:
        return official
    return empty_result()


def _reference(result: Optional[Dict[str, Any]]) -> Dict[str, Any]:
    """把另一档的价塞进结果的参考字段（只供展示，不参与取值）。"""
    payload = result if isinstance(result, dict) else {}
    return {
        "amount": payload.get("amount"),
        "low": payload.get("low"),
        "high": payload.get("high"),
        "currency": payload.get("currency"),
        "source": payload.get("source"),
        "samples": payload.get("samples"),
        "bucket": payload.get("bucket") or "",
        "note": payload.get("note") or "",
    }


def convert(result: Optional[Dict[str, Any]], rates: Optional[Dict[str, Any]], target: Any) -> Dict[str, Any]:
    """把结果金额换算到目标币种；缺汇率时保留原币种并标 rateMissing。"""
    if not isinstance(result, dict):
        return empty_result()
    payload = dict(result)
    currency = str(payload.get("currency") or "").strip().upper()
    target_currency = str(target or "").strip().upper()
    if not currency or not target_currency or currency == target_currency:
        payload["currency"] = target_currency or currency
        return payload
    table = rates if isinstance(rates, dict) else {}
    source_rate = as_money(table.get(currency))
    target_rate = as_money(table.get(target_currency))
    if not source_rate or not target_rate or source_rate <= 0 or target_rate <= 0:
        payload["rateMissing"] = True
        return payload
    ratio = source_rate / target_rate
    for field in ("amount", "low", "high"):
        value = as_money(payload.get(field))
        payload[field] = None if value is None else round(value * ratio, 4)
    # 参考字段（另一档的价）也要跟着换，否则悬浮说明里会出现两个币种并存。
    for key in ("observed", "manual", "official"):
        nested = payload.get(key)
        if not isinstance(nested, dict):
            continue
        converted = dict(nested)
        for field in ("amount", "low", "high"):
            value = as_money(converted.get(field))
            if value is not None:
                converted[field] = round(value * ratio, 4)
        converted["currency"] = target_currency
        payload[key] = converted
    payload["currency"] = target_currency
    payload["rate"] = round(ratio, 6)
    return payload


def currency_symbol(currency: Any) -> str:
    return "$" if normalize_currency(currency) == "USD" else "¥"


# --- 账本写入 ---------------------------------------------------------------


def with_official(entry: Optional[Dict[str, Any]], official: Dict[str, Any]) -> Dict[str, Any]:
    """写入官方价栏。

    用户定的规则：已有实扣或手工价时不覆盖、不参与取值，只在行里留一份参考。
    这里无条件把 official 栏换成最新抓取结果——是否弃用由 ``estimate`` 的优先级决定，
    “不覆盖”体现在它永远不会盖过另外两栏。
    """
    row = dict(entry or {})
    row["official"] = dict(official)
    return row


def with_manual(entry: Optional[Dict[str, Any]], manual: Optional[Dict[str, Any]]) -> Dict[str, Any]:
    """写入（或清空）手工价栏；manual 为 None 表示删除这一栏。"""
    row = dict(entry or {})
    if manual is None:
        row.pop("manual", None)
    else:
        row["manual"] = dict(manual)
    return row


def clear_observed(entry: Optional[Dict[str, Any]]) -> Dict[str, Any]:
    """清空实扣样本（记错模型时的补救入口），保留官方价与手工价。"""
    row = dict(entry or {})
    row.pop("observed", None)
    return row


def is_empty(entry: Optional[Dict[str, Any]]) -> bool:
    """三栏都没有内容，可以从账本里删掉这一行。"""
    if not isinstance(entry, dict):
        return True
    return not any(entry.get(key) for key in ("official", "observed", "manual"))