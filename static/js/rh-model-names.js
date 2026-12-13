// RunningHub 模型 ID → 中文家族/档位显示名（步骤②第⑤层）。
// 画布菜单与管理页共用这一份词典；未收录的家族/档位原样显示 ID，绝不隐藏模型。
// 双模：浏览器挂 window.RhModelNames，Node 测试直接 require。
(function(root, factory){
    const api = factory();
    if(typeof module === 'object' && module.exports) module.exports = api;
    if(root) root.RhModelNames = api;
})(typeof window !== 'undefined' ? window : null, function(){
    // 家族归并表：[ID 前缀, 分组键, 显示名]，按前缀长度从长到短匹配。
    // 版本号不参与分组，但要留在模型显示名里（如 gpt-image-2.5 → 全能图片G2.5-极速版）。
    const FAMILY_ALIASES = [
        ['dola-seedream', 'dola-seedream', 'Dola Seedream'],
        ['nano-banana-pro', 'nano-banana-pro', '全能图片Pro'],
        ['nano-banana2', 'nano-banana2', '全能图片V2'],
        ['nano banana 3', 'nano-banana-3', 'Nano Banana 3'],
        ['nano-banana', 'nano-banana', '全能图片'],
        ['gpt-image', 'gpt-image', '全能图片G'],
        ['seedream', 'seedream', 'Seedream'],
        ['qwen-image', 'qwen', '千问'],
        ['f-dev', 'f-dev', 'FLUX Dev'],
        ['flux', 'flux', 'FLUX'],
        ['krea', 'krea', 'Krea'],
        ['grok', 'grok', 'Grok'],
        ['xai', 'xai', 'xAI'],
        ['midjourney', 'midjourney', '悠船'],
        ['wan', 'wan', '万相'],
        ['luma', 'luma', 'Luma'],
        ['higgsfield', 'higgsfield', 'Higgsfield'],
        ['muse', 'muse', 'Muse'],
        ['minimax', 'minimax', 'MiniMax'],
        ['bytedance', 'bytedance', '即梦'],
        ['topazlabs', 'topaz', 'Topaz'],
        ['hypir', 'hypir', 'HYPIR'],
        ['marble', 'marble', 'Marble'],
        ['tripo', 'tripo', 'Tripo'],
    ];
    const SORTED_ALIASES = [...FAMILY_ALIASES].sort((a, b) => b[0].length - a[0].length);
    const FAMILY_LABELS = Object.fromEntries(FAMILY_ALIASES.map(([, key, label]) => [key, label]));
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
    const FAMILY_ORDER = [
        'gpt-image', 'nano-banana', 'nano-banana-pro', 'nano-banana2',
        'seedream', 'dola-seedream', 'qwen', 'flux', 'f-dev', 'krea',
        'grok', 'xai', 'midjourney', 'wan', 'luma', 'bytedance',
        'higgsfield', 'muse', 'minimax', 'topaz', 'hypir', 'marble', 'tripo',
    ];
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
        return String(id || '').trim().split('/').filter(Boolean);
    }
    function familyMatch(id){
        const head = splitId(id)[0] || '';
        const lower = head.toLowerCase();
        for(const [prefix, key, label] of SORTED_ALIASES){
            if(lower === prefix || lower.startsWith(prefix)) return { key, label, head, prefix };
        }
        return { key: lower || head, label: head, head, prefix: '' };
    }
    // 版本号只用于拼模型名：gpt-image-2.5 → 2.5；seedream-v5.5 → v5.5；luma uni-1 → 空。
    function versionToken(head, prefix){
        if(!prefix) return '';
        const rest = String(head || '').slice(prefix.length);
        const match = /^[-_\s]*v?(\d+(?:\.\d+)*)/i.exec(rest);
        return match ? String(match[0]).replace(/^[-_\s]+/, '') : '';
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
        if(!task) task = inferTask(id);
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
        const tier = tierLabelOf(parts);
        const taskLabel = TASK_LABELS[parts.task] || '';
        const version = versionToken(match.head, match.prefix);
        const autoLabel = `${familyLabel}${version}${tier ? '-' + tier : ''}`;
        const custom = String(configuredName || '').trim();
        const customClean = stripDeprecatedText(custom);
        const label = customClean && !isRawConfiguredName(custom, raw) ? customClean : autoLabel;
        return {
            id: raw,
            family: match.key,
            familyLabel,
            tierLabel: tier,
            task: parts.task,
            taskLabel,
            label: label || autoLabel,
            autoLabel,
            tool: isToolModel(raw, match.key),
            deprecated: isDeprecatedModel(raw, custom),
        };
    }
    // 菜单分组：家族按官方顺序，未收录家族排最后且保持 ID 顺序；组内已下架模型沉底。
    function group(models, configuredNames){
        const names = configuredNames && typeof configuredNames === 'object' ? configuredNames : {};
        const groups = [];
        const byFamily = new Map();
        for(const model of models || []){
            const info = display(model, names[model]);
            if(!byFamily.has(info.family)){
                const entry = { family: info.family, familyLabel: info.familyLabel, items: [] };
                byFamily.set(info.family, entry);
                groups.push(entry);
            }
            byFamily.get(info.family).items.push(info);
        }
        for(const entry of groups) entry.items.sort((a, b) => Number(a.deprecated) - Number(b.deprecated));
        const rank = family => {
            const index = FAMILY_ORDER.indexOf(family);
            return index === -1 ? FAMILY_ORDER.length : index;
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
            ? (task === 'image-to-image' || task === 'image-edit')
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
    return { FAMILY_LABELS, VARIANT_LABELS, CHANNEL_LABELS, TASK_LABELS, FAMILY_ORDER, display, group, parse, inferTask, taskAllowed, menuEligible, compatibleGroups, isRawConfiguredName, isToolModel, stripDeprecatedText };
});
