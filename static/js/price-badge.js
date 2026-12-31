/* RunningHub 事前估价徽标。
 *
 * 目标：在任何"运行"意味的按钮旁显示本次调用的预估金额，让用户点之前就知道大概花多少。
 * 只在走 RunningHub 平台时出现，其它平台/离线/无配置组一律静默不显示，绝不禁用按钮。
 *
 * 价格只有三档，与后端 runninghub_cost_book 完全一致，读取顺序就是下面这个顺序：
 *   observed —— 每次任务返回的真实扣费（绝对正确）。按分辨率档分桶取样；
 *               样本够多且稳定就收敛成单值，样本少或波动大就给实测区间
 *   manual   —— 管理员手填价（只作参考，不覆盖实测）
 *   official —— 官网标价（只在管理员主动刷新时写入，最低优先级；实测长期与它
 *               不符时会被判定过期，永远以实测为准）
 *   unknown  —— 三者都没有，如实显示"费用待定"，不再用 GPU 时长编一个假数
 *
 * 用法：RHPriceBadge.attach(anchorEl, () => ({kind, id, quantity, res, promptChars}))
 *   anchorEl 是插入锚点（运行按钮），回调返回当前要估价的调用身份；返回 null 表示不走 RH，隐藏。
 */
(function () {
    "use strict";

    const TTL_MS = 60 * 1000;      // 与后端估价缓存同量级，避免频繁请求
    const DEBOUNCE_MS = 300;

    const cache = new Map();       // specKey -> {at, estimate}
    const inflight = new Map();    // specKey -> Promise

    function tr(key, fallback) {
        try {
            if (window.StudioI18n && window.StudioI18n.t) {
                const value = window.StudioI18n.t(key);
                if (value && value !== key) return value;
            }
        } catch (_) { /* 词条未就绪时回落 */ }
        return fallback;
    }

    function trfLite(key, value, fallback) {
        return tr(key, fallback).replaceAll("{n}", String(value));
    }

    function readBridge() {
        const bridge = window.__rhPriceContext;
        return bridge && typeof bridge === "object" ? bridge : null;
    }

    // 直接 fetch 拿不到"用户到底是谁、属于哪个配置组"。浏览器可能兑现了同源缓存的
    // 旧响应（或代理缓存），把上一组/上一台机器的估价结果原样塞回来；前端也分不清。
    // 请求带上一个只增不减的 nonce 让每次都是新 URL，再核对响应里的 user_id /
    // profile_id 与当前会话一致，不一致就重发一次——宁可多一次请求，也不能显示别人的价。
    function fetchEstimate(spec) {
        const key = JSON.stringify([readBridge(),backendKey(spec)]);
        const now = Date.now();
        const hit = cache.get(key);
        if (hit && now - hit.at < TTL_MS) return hit.estimate;
        if (inflight.has(key)) return inflight.get(key);
        function send(params, nonce) {
            params.set("_", String(nonce));
            return fetch(`/api/runninghub/estimate?${params.toString()}`, { credentials: "same-origin", cache: "no-store" })
                .then(response => response.ok ? response.json() : null);
        }
        function payload(body) {
            const raw = (body && body.estimate) || { confidence: "unknown" };
            const estimate = Object.assign({}, raw);
            if (!estimate.currency && body && body.currency) {
                estimate.currency = body.currency;
            }
            return estimate;
        }
        function identityMatches(body) {
            const bridge = readBridge();
            if (!bridge || !body) return true;   // 没有会话信息可核对时按原样采用
            if (body.user_id != null && bridge.userId && String(body.user_id) !== String(bridge.userId)) return false;
            if (body.profile_id != null && bridge.profileId && String(body.profile_id) !== String(bridge.profileId)) return false;
            return true;
        }
        const request = (function run() {
            const nonce = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
            const make = () => {
                const params = new URLSearchParams({ kind: spec.kind, id: spec.id });
                if (spec.quantity != null && spec.quantity !== "") params.set("quantity", String(spec.quantity));
                // 分辨率标签（2k / 1371x2589）用于在官方分档价里挑到对应档位。
                if (spec.res != null && spec.res !== "") params.set("res", String(spec.res));
                // 提示词字数决定实扣样本落哪个长度桶，长提示词不会被短提示词的样本报低。
                if (spec.promptChars != null && spec.promptChars !== "") params.set("promptChars", String(spec.promptChars));
                return params;
            };
            return send(make(), nonce).then(body => {
                if (identityMatches(body)) return payload(body);
                // 身份对不上：丢掉这份响应，换一个 nonce 再要一次。
                return send(make(), `${nonce}r`).then(second => {
                    if (identityMatches(second)) return payload(second);
                    return { confidence: "error" };
                });
            });
        })()
            .catch(() => ({ confidence: "error" }))
            .then(estimate => {
                cache.set(key, { at: Date.now(), estimate });
                return estimate;
            })
            .finally(() => inflight.delete(key));
        inflight.set(key, request);
        return request;
    }

    // 币种跟着账号结算站点走：runninghub.ai 是美元、runninghub.cn 是人民币。
    // 后端把金额换算成该配置组的结算币种后才返回 currency，这里只负责符号。
    function symbolOf(currency) {
        return String(currency || "").toUpperCase() === "USD" ? "$" : "¥";
    }

    function money(value, currency) {
        const number = Number(value);
        if (!Number.isFinite(number) || number <= 0) return "";
        const sign = symbolOf(currency);
        if (number >= 10) return `${sign}${number.toFixed(1)}`;
        if (number >= 1) return `${sign}${number.toFixed(2)}`;
        // 国际站大量图片模型单价带有效千分位/万分位（如 $0.015、$0.027、$0.009、$0.0077）：
        // 常规 2 位小数金额仍展示两位（如 $0.06、$0.10），有第 3~4 位非零数字时如实保留，
        // 避免 $0.015 被粗暴四舍五入成 $0.02、或 <$0.005 时变成 $0.00 消失。
        const fixed4 = number.toFixed(4);
        const trimmed = fixed4.replace(/0+$/, "");
        const dotIndex = trimmed.indexOf(".");
        const decimals = dotIndex >= 0 ? trimmed.length - dotIndex - 1 : 0;
        if (decimals <= 2) return `${sign}${number.toFixed(2)}`;
        return `${sign}${trimmed}`;
    }

    // 后端估价身份：kind|id|quantity|res|promptChars（不含 multiplier，次数只在客户端乘算）。
    function backendKey(spec) {
        const res = spec.res == null ? "" : String(spec.res);
        const chars = spec.promptChars == null ? "" : String(spec.promptChars);
        return `${spec.kind}|${spec.id}|${spec.quantity == null ? "" : spec.quantity}|${res}|${chars}`;
    }
    // 前端渲染身份：再带上 multiplier，次数变化时复用缓存结果重绘、不重复请求。
    function specKey(spec) {
        const mult = Number(spec.multiplier || 1);
        return `${backendKey(spec)}|${mult}`;
    }

    // 实扣来源的悬浮说明：把"命中多少样本、稳不稳、有没有拿别的档估算"如实说清。
    // 后端已经把结论写进 note（实测稳定 / 实测波动 / 实测样本不足），这里只补样本数。
    function observedTip(estimate) {
        const count = Number(estimate.samples || 0);
        const pending = tr("smart.price.pending", "费用待定");
        if (estimate.note) {
            return count ? `${estimate.note}（共 ${count} 次实测）` : estimate.note;
        }
        if (count > 0) {
            return trfLite("smart.price.historyTip", count, "基于最近 {n} 次实测扣费，与实际扣费一致");
        }
        return pending;
    }

    // 把估价结果转成 {label, tone, title} 三段：徽标文案、配色、悬浮说明。
    // multiplier 是本次点击要提交的效果数（图片 n 张 / 循环 n 次）。
    //
    // 数量一律由**后端**乘：估价请求已经把 quantity 带过去了，后端返回的就是"这次
    // 这么多个结果"的总价（实扣按单价 × 数量、官网价与手工价本身就是单价）。
    // 前端再乘一次就会多算，所以这里不再有任何客户端倍率计算——只把数量写进提示。
    function describe(estimate, multiplier) {
        const factor = Math.max(1, Number(multiplier || 1));
        const confidence = String(estimate && estimate.confidence || "unknown");
        if (confidence === "error") return null; // 网络失败静默，不打扰
        if (confidence === "unknown" || estimate.source === "unknown") {
            return {
                label: tr("smart.price.pending", "费用待定"),
                tone: "muted",
                title: tr("smart.price.pendingTip", "该模型还没有实测扣费或官方标价，运行一次后自动记录"),
            };
        }
        const currency = String(estimate.currency || "CNY");
        // 后端已按本次数量算好总价，所有档位都直接展示，不再乘倍率。
        const amount = money(Number(estimate.amount || 0), currency);
        if (!amount) {
            return { label: tr("smart.price.pending", "费用待定"), tone: "muted", title: "" };
        }
        const low = money(Number(estimate.low || 0), currency);
        const high = money(Number(estimate.high || 0), currency);
        // 实扣有波动时才展示区间；只有一次样本或官方固定价时就是单值。
        const spread = Boolean(low && high && low !== high);
        let label = spread ? `≈${low}~${high}` : `≈${amount}`;
        let title;
        if (estimate.source === "observed") {
            title = observedTip(estimate);
            // 实测已能推翻官网价时把两个数都摆出来，用户一眼能看到差在哪。
            const quoted = estimate.official;
            if (estimate.officialStale && quoted && Number(quoted.amount || 0) > 0) {
                const quotedAmount = money(Number(quoted.amount), currency);
                if (quotedAmount) {
                    title += `；官网标价 ${quotedAmount} 与实际不符，已以实测为准`;
                }
            }
            // 有手工价时也一并说明，但手工价不参与取值。
            const manualRef = estimate.manual;
            if (manualRef && Number(manualRef.amount || 0) > 0) {
                const manualAmount = money(Number(manualRef.amount), currency);
                if (manualAmount) {
                    title += `；手工价 ${manualAmount}（仅供参考，不覆盖实测）`;
                }
            }
        } else if (estimate.source === "manual") {
            title = tr("smart.price.manualTip", "按管理员录入的单次价格估算");
            // 手工价只覆盖估算：同时有实测扣费时，把实测值也摆在悬浮里，实扣永远不被顶替。
            const seen = estimate.observed;
            if (seen && Number(seen.amount || 0) > 0) {
                const seenAmount = money(Number(seen.amount), currency);
                const seenCount = Number(seen.samples || 0);
                if (seenAmount) {
                    title += `；本模型实测约 ${seenAmount}（${seenCount} 次扣费记录）`;
                }
            }
        } else if (estimate.source === "official") {
            title = tr("smart.price.officialTip", "按 RunningHub 官方标价估算，实际以扣费为准");
        } else {
            title = "";
        }
        if (factor > 1) {
            title = trfLite("smart.price.multiplierTip", factor, "本次点击提交 {n} 次") + " · " + title;
            // 单价 × 数量的推导讲清楚，用户能核对为什么是这个数。
            const unit = Number(estimate.unitAmount || 0);
            if (estimate.source === "observed" && unit > 0) {
                const unitText = money(unit, currency);
                if (unitText) title += `；按实测单价 ${unitText} × ${factor} 张`;
            }
        }
        if (estimate.rateMissing) {
            title = tr("smart.price.rateMissingTip", "缺少汇率，按原始标价币种显示");
        }
        // observed/sparse 用 ok，manual/official 用 weak：越可能偏离真实扣费，视觉越弱。
        const tone = confidence === "low" ? "weak" : (estimate.source === "observed" ? "ok" : "weak");
        return { label, tone, title };
    }

    function ensureBadge(anchor) {
        const parent = anchor.parentElement;
        if (!parent) return null;
        let badge = parent.querySelector(":scope > .rh-price-badge");
        if (badge) return badge;
        badge = document.createElement("span");
        badge.className = "rh-price-badge";
        badge.setAttribute("role", "note");
        badge.hidden = true;
        // 徽标插在按钮左侧（图2 的形态）：运行按钮多为固定宽度的胶囊/圆形，
        // 塞进按钮内部会挤破布局，紧邻其外最贴近参考 UI。
        parent.insertBefore(badge, anchor);
        return badge;
    }

    function render(badge, described) {
        // 组合胶囊（参考 UI）只有真有钱数时才撑起边框；没有估价就退回单个圆形按钮。
        const pill = badge.closest(".run-pill");
        if (!described) {
            badge.hidden = true;
            badge.textContent = "";
            badge.removeAttribute("title");
            badge.dataset.tone = "";
            if (pill) pill.classList.remove("has-price");
            return;
        }
        badge.hidden = false;
        badge.textContent = described.label;
        badge.dataset.tone = described.tone;
        if (described.title) badge.title = described.title;
        else badge.removeAttribute("title");
        if (pill) pill.classList.add("has-price");
    }

    function attach(anchor, specFn) {
        if (!anchor || typeof specFn !== "function") return { refresh() {} };
        // 重复挂载时复用同一个徽标：旧版会再插一个 span，两个徽标同抢 .run-pill 的
        // has-price，且旧闭包永远停在最后一次 spec 上。
        const existing = anchor._rhPriceAttached;
        if (existing) return existing;
        const badge = ensureBadge(anchor);
        if (!badge) return { refresh() {} };
        let timer = 0;
        let seq = 0;        // 每次 refresh 递增，用来丢弃过期结果
        async function refresh() {
            let spec;
            try {
                spec = specFn();
            } catch (_) {
                spec = null;
            }
            if (!spec || !spec.kind || !spec.id) {
                render(badge, null);
                seq += 1;
                return;
            }
            // 用递增序号而不是"记住上一次请求过的参数"判重：同一个参数在一次拉取失败、
            // 网络恢复或用户切回该模型时必须能重新拉取，否则徽标会长期停在空白上。
            const mine = ++seq;
            const estimate = await fetchEstimate(spec);
            // 期间参数又变了就丢弃：否则会把上一参数的价格渲染到新模型上。
            if (mine !== seq) return;
            render(badge, describe(estimate, spec.multiplier));
        }
        function schedule() {
            clearTimeout(timer);
            timer = setTimeout(refresh, DEBOUNCE_MS);
        }
        anchor._rhPriceRefresh = schedule;
        const handle = { refresh: schedule };
        anchor._rhPriceAttached = handle;
        refresh();
        return handle;
    }

    // Repairs submit independent single-image jobs, even for fixed per-call rates.
    async function imageBatch(spec, count){
        const unit = await fetchEstimate({...spec, kind:'model', quantity:'1'});
        if(!(unit?.amount > 0) || ['unknown','error'].includes(unit.confidence) || unit.source==='unknown') return null;
        const total = {...unit};
        for(const key of ['amount','low','high']) total[key] = Number(unit[key] || 0) * count;
        const result = describe(total, 1);
        if(count > 1) result.title = `${describe(unit,1).label} × ${count} · ${result.title}`;
        return result;
    }
    window.RHPriceBadge = { imageBatch, attach, refreshAnchor(anchor) { if (anchor && anchor._rhPriceRefresh) anchor._rhPriceRefresh(); } };
})();
