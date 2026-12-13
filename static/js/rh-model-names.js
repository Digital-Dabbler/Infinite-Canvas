// RunningHub 模型 ID → 中文家族/档位显示名（步骤②第⑤层）。
// 画布菜单与管理页共用这一份词典；未收录的家族/档位原样显示 ID，绝不隐藏模型。
// 双模：浏览器挂 window.RhModelNames，Node 测试直接 require。
(function(root, factory){
    const api = factory();
    if(typeof module === 'object' && module.exports) module.exports = api;
    if(root) root.RhModelNames = api;
})(typeof window !== 'undefined' ? window : null, function(){
    // 家族前缀 → 官方画布家族名。版本后缀（-2.6 / -pro 等）保留在 ID 里拼接。
    const FAMILY_LABELS = {
        'gpt-image': '全能图片G',
        'nano-banana': '全能图片',
        'seedream': 'Seedream',
        'qwen': 'Qwen',
        'minimax': 'MiniMax',
        'mai': 'MAI Image',
        'flux': 'FLUX',
        'kling': 'Kling',
        'krea': 'Krea',
        'midjourney': '悠船',
        'gemini': 'Gemini',
        'grok': 'Grok',
        'wan': 'Wan',
        'hunyuan': '混元',
        'doubao': '豆包',
        'jimeng': '即梦',
        'ideogram': 'Ideogram',
        'recraft': 'Recraft',
        'stable-diffusion': 'Stable Diffusion',
        'sdxl': 'SDXL',
        'hidream': 'HiDream',
        'lumina': 'Lumina',
        'cogview': 'CogView',
        'ernie': '文心',
        'step': 'Step',
        'sensevoice': 'SenseVoice',
        'z-image': 'Z-Image',
        'longcat': 'LongCat',
        'reve': 'Reve',
        'imagen': 'Imagen',
    };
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
        'low-price': '低价版',
        'official': '官方版',
    };
    const TASK_LABELS = {
        'text-to-image': '文生图',
        'image-to-image': '图生图',
        'image-edit': '图片编辑',
        'edit': '图片编辑',
    };
    const FAMILY_ORDER = [
        'gpt-image', 'nano-banana', 'seedream', 'qwen', 'minimax', 'mai',
        'flux', 'kling', 'krea', 'midjourney', 'gemini', 'grok', 'wan',
        'hunyuan', 'doubao', 'jimeng',
    ];

    function splitId(id){
        return String(id || '').trim().split('/').filter(Boolean);
    }
    function familyKeyOf(id){
        const head = splitId(id)[0] || '';
        // 家族前缀按最长匹配：nano-banana-pro 归 nano-banana，gpt-image-2.6 归 gpt-image。
        const keys = Object.keys(FAMILY_LABELS).sort((a, b) => b.length - a.length);
        for(const key of keys){
            if(head === key || head.startsWith(key + '-')) return key;
        }
        return head;
    }
    function familyLabelOf(id){
        const head = splitId(id)[0] || '';
        const key = familyKeyOf(id);
        const base = FAMILY_LABELS[key];
        if(!base) return head;
        const suffix = head.slice(key.length).replace(/^-/, '');
        if(!suffix) return base;
        // nano-banana-pro → 全能图片Pro；gpt-image-2.6 → 全能图片G2.6
        if(/^[a-z]+$/i.test(suffix) && VARIANT_LABELS[suffix.toLowerCase()] && key === 'nano-banana'){
            return base + VARIANT_LABELS[suffix.toLowerCase()];
        }
        return base + suffix;
    }
    function parse(id){
        const segments = splitId(id);
        const family = familyKeyOf(id);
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
        return { family, variant, channel, task };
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
        const parts = parse(raw);
        const familyLabel = familyLabelOf(raw);
        const tier = tierLabelOf(parts);
        const taskLabel = TASK_LABELS[parts.task] || '';
        const autoLabel = tier ? `${familyLabel}-${tier}` : familyLabel;
        const label = String(configuredName || '').trim() || autoLabel;
        return {
            id: raw,
            family: parts.family,
            familyLabel,
            tierLabel: tier,
            taskLabel,
            label,
            autoLabel,
        };
    }
    // 菜单分组：家族按官方顺序，未收录家族排最后且保持 ID 顺序；组内保持传入顺序。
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
        const rank = family => {
            const index = FAMILY_ORDER.indexOf(family);
            return index === -1 ? FAMILY_ORDER.length : index;
        };
        groups.sort((a, b) => rank(a.family) - rank(b.family));
        return groups;
    }
    return { FAMILY_LABELS, VARIANT_LABELS, CHANNEL_LABELS, TASK_LABELS, FAMILY_ORDER, display, group, parse };
});
