// RunningHub 模型 ID → 中文家族/档位显示名（步骤②第⑤层）。
// 画布菜单与管理页共用这一份词典；未收录的家族/档位原样显示 ID，绝不隐藏模型。
// 双模：浏览器挂 window.RhModelNames，Node 测试直接 require。
(function(root, factory){
    const api = factory();
    if(typeof module === 'object' && module.exports) module.exports = api;
    if(root) root.RhModelNames = api;
})(typeof window !== 'undefined' ? window : null, function(){
    // 家族归并表：[ID 前缀, 系列键, 系列显示名, 分组键, 分组显示名]，按前缀长度从长到短匹配。
    // 系列 = 右侧条目的名字来源；分组 = 左侧分类。多数情况两者相同，
    // Nano Banana / Seedream 这类多系列合并的分组才需要拆开——否则合并后条目会撞名
    // （Pro 与 V2 的 familyLabel 都会变成同一个「Nano Banana」）。
    // 版本号不参与分组，但要留在模型显示名里（如 gpt-image-2.5 → GPT Image 2.5-极速版）。
    const FAMILY_ALIASES = [
        ['dola-seedream', 'dola-seedream', 'Dola Seedream', 'seedream', 'Seedream'],
        ['nano-banana-pro', 'nano-banana-pro', 'Nano Banana Pro', 'nano-banana', 'Nano Banana'],
        ['nano-banana2', 'nano-banana2', 'Nano Banana V2', 'nano-banana', 'Nano Banana'],
        ['nano banana 3', 'nano-banana-3', 'Nano Banana 3', 'nano-banana', 'Nano Banana'],
        ['nano-banana', 'nano-banana', 'Nano Banana', 'nano-banana', 'Nano Banana'],
        ['gpt-image', 'gpt-image', 'GPT Image', 'gpt-image', 'GPT Image'],
        ['seedream', 'seedream', 'Seedream', 'seedream', 'Seedream'],
        ['qwen-image', 'qwen', '千问', 'qwen', '千问'],
        ['f-dev', 'f-dev', 'FLUX Dev', 'f-dev', 'FLUX Dev'],
        ['flux', 'flux', 'FLUX', 'flux', 'FLUX'],
        ['krea', 'krea', 'Krea', 'krea', 'Krea'],
        ['grok', 'grok', 'Grok', 'grok', 'Grok'],
        ['xai', 'xai', 'xAI', 'xai', 'xAI'],
        ['midjourney', 'midjourney', '悠船', 'midjourney', '悠船'],
        ['wan', 'wan', '万相', 'wan', '万相'],
        ['luma', 'luma', 'Luma', 'luma', 'Luma'],
        ['higgsfield', 'higgsfield', 'Higgsfield', 'higgsfield', 'Higgsfield'],
        ['muse', 'muse', 'Muse', 'muse', 'Muse'],
        ['minimax', 'minimax', 'MiniMax', 'minimax', 'MiniMax'],
        ['bytedance', 'bytedance', '即梦', 'bytedance', '即梦'],
        ['topazlabs', 'topaz', 'Topaz', 'topaz', 'Topaz'],
        ['hypir', 'hypir', 'HYPIR', 'hypir', 'HYPIR'],
        ['marble', 'marble', 'Marble', 'marble', 'Marble'],
        ['tripo', 'tripo', 'Tripo', 'tripo', 'Tripo'],
    ];
    const SORTED_ALIASES = [...FAMILY_ALIASES].sort((a, b) => b[0].length - a[0].length);
    const FAMILY_LABELS = Object.fromEntries(FAMILY_ALIASES.map(([, key, label]) => [key, label]));
    // 版本号无法从 ID 头部推出时按系列补齐（nano banana 3 的版本号就在前缀里）。
    const SERIES_VERSION = {
        'nano-banana-3': '3',
    };
    // 组内系列优先级：仅在版本号无法区分时兜底（Nano Banana 的 V2 / Pro 都没有版本号）。
    // 数字越小越靠前。版本号能分出高下时这条不生效——Dola Seedream 排第一是因为它现在是
    // 5.5，将来出 seedream-v6 会靠版本号自动超过它，不是写死的置顶。
    const SERIES_RANK = {
        'nano-banana': { 'nano-banana-3': 0, 'nano-banana': 1, 'nano-banana2': 2, 'nano-banana-pro': 3 },
        'seedream': { 'dola-seedream': 0, 'seedream': 1 },
    };
    // 系列名以英文字母结尾时与版本号之间补空格（GPT Image 2.6），中文保持紧贴（千问3.0）。
    function joinVersion(label, version){
        if(!version) return label;
        return /[A-Za-z]$/.test(label) ? `${label} ${version}` : `${label}${version}`;
    }
    // 版本号转成可比较的数字序列；无版本号返回空数组（排序时沉到有版本号的之后）。
    function versionNumbers(token){
        const match = /(\d+(?:\.\d+)*)/.exec(String(token || ''));
        return match ? match[1].split('.').map(Number) : [];
    }
    const VARIANT_LABELS = {
        'sunburst': '高品质版',
        'flare': '极速版',
        'stable': '稳定版',
        'pro': 'Pro',
        'lite': 'Lite',
        'turbo': 'Turbo',
        'flash': 'Flash',
        'plus': 'Plus',
        'max': 'Max',
        'mini': 'Mini',
        'base': '基础版',
    };
    const CHANNEL_LABELS = {
        'official-stable': '官方稳定版',
        'channel-low-price': '低价渠道版',
        'stable-token': '',
        'economy': '经济版',
        'low-price': '低价版',
        'official': '官方版',
    };
    const TASK_LABELS = {
        'text-to-image': '文生图',
        'image-to-image': '图生图',
        'image-edit': '图片编辑',
        'edit': '图片编辑',
        'svg-layering': 'SVG 分层',
    };
    // 左侧分组顺序。合并后 nano-banana-* 四个系列同属 nano-banana，
    // seedream 与 dola-seedream 同属 seedream；即梦（bytedance）保持独立分组。
    const GROUP_ORDER = [
        'gpt-image', 'nano-banana', 'seedream', 'qwen', 'flux', 'f-dev', 'krea',
        'grok', 'xai', 'midjourney', 'wan', 'luma', 'bytedance',
        'higgsfield', 'muse', 'minimax', 'topaz', 'hypir', 'marble', 'tripo',
    ];
    // 兼容旧导出名：分组键已与系列键合一，外部若仍读 FAMILY_ORDER 拿到的是分组顺序。
    const FAMILY_ORDER = GROUP_ORDER;
    // 生图链路之外的工具模型：放大 / 3D / 增强。选进生成面板也无法出图，直接从菜单剔除。
    const TOOL_FAMILIES = new Set(['topaz', 'hypir', 'marble', 'tripo']);
    const TOOL_ID_RE = /(image-upscale|upsample|upscale|image-to-world|multi-image-to-world|image-to-splat|context-ir|i2va)/i;
    const DEPRECATED_RE = /(\[deprecated\]|已下架)/i;
    // 任务类型推断：面板按节点输入图决定只列文生图还是图生图/编辑，
    // 除路径段外还要认「Luma uni-1 Text to Image」这类自然语言命名。
    const TASK_PATTERNS = [
        ['image-edit', /(image[\s_-]*edit|image[\s_-]*editor|图片编辑|图像编辑)/i],
        ['image-to-image', /(image[\s_-]*to[\s_-]*(image|img)|img[\s_-]*to[\s_-]*img|i2i|图生图)/i],
        ['text-to-image', /(text[\s_-]*to[\s_-]*(image|img)|txt[\s_-]*to[\s_-]*(image|img)|t2i|文生图)/i],
        ['svg-layering', /(svg[\s_-]*layer|svg[\s_-]*分层|svg 分层)/i],
    ];
    function inferTask(text){
        const value = String(text || '');
        for(const [task, pattern] of TASK_PATTERNS){
            if(pattern.test(value)) return task;
        }
        return '';
    }
    function splitId(id){
        const value = String(id || '').trim();
        const economy = /^Nano Banana 3 (Edit|SVG Layering|Text-to-Image|Upscale) Economy$/i.exec(value);
        if(economy){
            const task = economy[1].toLowerCase().replace(' ', '-');
            return ['nano banana 3', task === 'edit' ? 'image-edit' : task, 'economy'];
        }
        return value.split('/').filter(Boolean);
    }
    function familyMatch(id){
        const head = splitId(id)[0] || '';
        const lower = head.toLowerCase();
        for(const [prefix, key, label, groupKey, groupLabel] of SORTED_ALIASES){
            if(lower === prefix || lower.startsWith(prefix)){
                return { key, label, groupKey, groupLabel, head, prefix };
            }
        }
        return { key: lower || head, label: head, groupKey: lower || head, groupLabel: head, head, prefix: '' };
    }
    // 版本号只用于拼模型名：gpt-image-2.5 → 2.5；seedream-v5.5 → v5.5；luma uni-1 → 空。
    function versionToken(head, prefix){
        if(!prefix) return '';
        const rest = String(head || '').slice(prefix.length);
        const match = /^[-_\s]*v?(\d+(?:\.\d+)*)/i.exec(rest);
        return match ? String(match[0]).replace(/^[-_\s]+/, '') : '';
    }
    // 排序版本号：取前缀后紧跟的版本（versionToken），前缀里已含版本号的系列用 SERIES_VERSION 补。
    // 不做「整段 head 里搜 v 前缀」的宽松提取——midjourney 的 v61 会被当成 61 排到 v8.2 前面，
    // 这类命名无法安全推断，宁可保持配置里的原始顺序。
    function sortVersionToken(head, prefix, seriesKey){
        return versionToken(head, prefix) || SERIES_VERSION[seriesKey] || '';
    }
    function parse(id){
        const segments = splitId(id);
        const family = familyMatch(id).key;
        let variant = '';
        let channel = '';
        let task = '';
        for(const segment of segments.slice(1)){
            const lower = segment.toLowerCase();
            if(TASK_LABELS[lower]){ task = lower; continue; }
            if(VARIANT_LABELS[lower] && !variant){ variant = lower; continue; }
            if(Object.prototype.hasOwnProperty.call(CHANNEL_LABELS, lower) && !channel){ channel = lower; continue; }
            // 旧格式 task-channel 连写：text-to-image-official-stable
            for(const taskKey of Object.keys(TASK_LABELS)){
                if(lower.startsWith(taskKey + '-')){
                    task = taskKey;
                    const rest = lower.slice(taskKey.length + 1);
                    if(Object.prototype.hasOwnProperty.call(CHANNEL_LABELS, rest) && !channel) channel = rest;
                }
            }
        }
        if(!task) task = / Edit$/i.test(id) ? 'image-edit' : inferTask(id);
        return { family, variant, channel, task };
    }
    // 配置名如果是原始 ID（注册表自动填充的 display_name），回退到可读名；
    // 管理员手写的中文名仍优先，测试锁定这一条。
    function isRawConfiguredName(name, id){
        const text = String(name || '').trim();
        if(!text) return false;
        if(text === String(id || '').trim()) return true;
        return text.includes('/');
    }
    function isToolModel(id, family){
        return TOOL_FAMILIES.has(family) || TOOL_ID_RE.test(String(id || ''));
    }
    // 「-(已下架) 可用…代替」「[Deprecated] …」只保留可读模型名，状态用独立小标表达。
    function stripDeprecatedText(text){
        return String(text || '')
            .replace(/\s*[-–—]?\s*[\[\(（]?\s*(?:deprecated|已下架)\s*[\]\)）]?.*$/i, '')
            .trim();
    }
    function isDeprecatedModel(id, name){
        return DEPRECATED_RE.test(String(id || '')) || DEPRECATED_RE.test(String(name || ''));
    }
    function tierLabelOf(parts){
        const variantLabel = parts.variant ? (VARIANT_LABELS[parts.variant] || parts.variant) : '';
        const channelLabel = Object.prototype.hasOwnProperty.call(CHANNEL_LABELS, parts.channel)
            ? CHANNEL_LABELS[parts.channel]
            : (parts.channel || '');
        if(parts.channel === 'channel-low-price' && variantLabel){
            // 官方：高品质 + 低价渠道 = 高品质低价版
            return variantLabel.replace(/版$/, '') + '低价版';
        }
        if(variantLabel && channelLabel) return variantLabel + '·' + channelLabel;
        return variantLabel || channelLabel;
    }
    // configuredName：管理员在配置组里钉死的显示名，优先级最高。
    function display(id, configuredName){
        const raw = String(id || '').trim();
        const match = familyMatch(raw);
        const parts = parse(raw);
        if(!parts.task) parts.task = inferTask(configuredName);
        const familyLabel = match.label;
        const tier = raw === 'kling-v4/long-image' ? '长图'
            : /^MiniMax-H3-Image Highspeed /i.test(raw) ? 'H3 高速版'
            : /^MiniMax-H3-Image /i.test(raw) ? 'H3'
            : /^FLUX 3\.1 Image Fast /i.test(raw) ? 'Fast'
            : raw.startsWith('muse-image-2/') ? 'Image 2'
            : tierLabelOf(parts);
        const taskLabel = TASK_LABELS[parts.task] || '';
        // 显示名只拼 ID 里真实存在的版本号；SERIES_VERSION 仅供排序，
        // 否则 nano banana 3 会拼成「Nano Banana 33」（系列名已含 3）。
        const version = versionToken(match.head, match.prefix);
        const autoLabel = `${joinVersion(familyLabel, version)}${tier ? '-' + tier : ''}`;
        const custom = String(configuredName || '').trim();
        const customClean = stripDeprecatedText(custom);
        const label = customClean && !isRawConfiguredName(custom, raw) ? customClean : autoLabel;
        const sortVersion = sortVersionToken(match.head, match.prefix, match.key);
        return {
            id: raw,
            family: match.key,
            familyLabel,
            group: match.groupKey,
            groupLabel: match.groupLabel,
            version,
            versionNumbers: versionNumbers(sortVersion),
            seriesRank: (SERIES_RANK[match.groupKey] || {})[match.key],
            tierLabel: tier,
            task: parts.task,
            taskLabel,
            label: label || autoLabel,
            autoLabel,
            tool: isToolModel(raw, match.key),
            deprecated: isDeprecatedModel(raw, custom),
        };
    }
    // 菜单分组：按分组键归并（Nano Banana 四个系列、Seedream 两个系列各合成一组），
    // 分组按官方顺序，未收录分组排最后；组内按 compareItems 从新到旧。
    function compareVersionDesc(a, b){
        const left = a.versionNumbers || [];
        const right = b.versionNumbers || [];
        if(!left.length && !right.length) return 0;
        if(!left.length) return 1;
        if(!right.length) return -1;
        const len = Math.max(left.length, right.length);
        for(let i = 0; i < len; i++){
            const diff = (right[i] || 0) - (left[i] || 0);
            if(diff) return diff;
        }
        return 0;
    }
    // 组内排序：已下架沉底 → 版本号从新到旧 → 系列优先级兜底（V2/Pro 这类无版本号的系列）。
    // 比较器对同档模型返回 0，交给 Array#sort 的稳定性保留配置里的原始顺序。
    function compareItems(a, b){
        const deprecated = Number(a.deprecated) - Number(b.deprecated);
        if(deprecated) return deprecated;
        const version = compareVersionDesc(a, b);
        if(version) return version;
        const rankA = a.seriesRank === undefined ? Number.MAX_SAFE_INTEGER : a.seriesRank;
        const rankB = b.seriesRank === undefined ? Number.MAX_SAFE_INTEGER : b.seriesRank;
        return rankA - rankB;
    }
    // 菜单分组：按分组键归并（Nano Banana 四个系列、Seedream 两个系列各合成一组），
    // 分组按官方顺序，未收录分组排最后；组内按 compareItems 从新到旧。
    function group(models, configuredNames){
        const names = configuredNames && typeof configuredNames === 'object' ? configuredNames : {};
        const groups = [];
        const byGroup = new Map();
        for(const model of models || []){
            const info = display(model, names[model]);
            if(!byGroup.has(info.group)){
                const entry = { family: info.group, familyLabel: info.groupLabel, items: [] };
                byGroup.set(info.group, entry);
                groups.push(entry);
            }
            byGroup.get(info.group).items.push(info);
        }
        for(const entry of groups) entry.items.sort(compareItems);
        const rank = key => {
            const index = GROUP_ORDER.indexOf(key);
            return index === -1 ? GROUP_ORDER.length : index;
        };
        groups.sort((a, b) => rank(a.family) - rank(b.family));
        return groups;
    }
    // 按节点是否已有输入图筛选任务类型：无图只给文生图，有图只给图生图/编辑；
    // 推断不出任务的模型两种状态都保留，避免误藏可用模型；工具类模型永远不进菜单。
    function taskAllowed(task, hasReferenceInput){
        if(!task) return true;
        if(task === 'svg-layering') return true;
        return hasReferenceInput
            ? (task === 'image-to-image' || task === 'image-edit' || task === 'edit')
            : task === 'text-to-image';
    }
    function menuEligible(info, hasReferenceInput){
        return Boolean(info) && !info.tool && taskAllowed(info.task, hasReferenceInput);
    }
    function compatibleGroups(models, configuredNames, hasReferenceInput){
        return group(models, configuredNames)
            .map(entry => ({ ...entry, items: entry.items.filter(info => menuEligible(info, hasReferenceInput)) }))
            .filter(entry => entry.items.length);
    }
    // 生成方式只认模型 ID 的真实输入：文生图不吃参考图，图生图/编辑要用参考图。
    // 这里刻意不看显示名——配置组里的名字可能被人手写成另一种任务，以 ID 为准。
    const HAS_IMAGE_INPUT_RE = /(?:image|img)[-_\s]*to[-_\s]*(?:image|img)|\/(?:edit|inpaint|outpaint)(?:[-_/]|$)|(?:^|[-_/])edit(?:[-_/]|$)|controlnet|\/图生图|\/图片编辑|\/图像编辑|\/image edit|\/image editor/i;
    function imageInputMode(info){
        if(!info || info.tool) return '';
        if(info.task === 'image-to-image' || info.task === 'image-edit' || info.task === 'edit') return 'reference';
        // image edit：上游写法带空格（nano banana 3/image edit/…），也按图生图算。
        if(HAS_IMAGE_INPUT_RE.test(String(info.id || ''))) return 'reference';
        if(info.task === 'text-to-image') return 'text';
        return '';
    }
    return { FAMILY_LABELS, VARIANT_LABELS, CHANNEL_LABELS, TASK_LABELS, FAMILY_ORDER, GROUP_ORDER, SERIES_RANK, display, group, parse, inferTask, taskAllowed, menuEligible, compatibleGroups, imageInputMode, isRawConfiguredName, isToolModel, stripDeprecatedText };
});
