// RunningHub 参数面板显示规则（步骤②第③层）的纯函数应用器。
// 规则数据与 main.py 的 RUNNINGHUB_* 表保持一致；后端能力结构已下发
// visible_when / alpha_formats / display 元数据，这里优先读元数据，
// 元数据缺失（旧缓存能力）时回落到同一份常量表。
// 双模：浏览器挂 window.RhDisplayRules，Node 测试直接 require。
(function(root, factory){
    const api = factory();
    if(typeof module === 'object' && module.exports) module.exports = api;
    if(root) root.RhDisplayRules = api;
})(typeof window !== 'undefined' ? window : null, function(){
    const FIELD_VISIBILITY = {
        framecount: { field: 'outputformat', values: ['gif'] },
        framedurationms: { field: 'outputformat', values: ['gif'] },
        svgmodel: { field: 'outputformat', values: ['svg'] },
        svgreasoningeffort: { field: 'outputformat', values: ['svg'] },
        outputcompression: { field: 'outputformat', values: ['jpeg', 'jpg', 'webp'] },
    };
    // 透明背景只支持带 alpha 通道的 png/webp；GIF 不支持透明（官方 API 文档）。
    const ALPHA_FORMATS = ['png', 'webp'];
    // 官方文档只给出方形 GIF 上限（auto/512、方形表），非方形实测被拒；
    // 因此 GIF 下只保留方形与「自适应」。
    const GIF_RATIOS = ['1:1'];
    const RATIO_GRID = ['1:1', '1:2', '2:1', '1:3', '3:1', '2:3', '3:2', '3:4', '4:3', '4:5', '5:4', '9:16', '21:9', '9:21', '16:9'];
    const OPTION_LABELS_ZH = {
        quality: { auto: '自动', low: '低', medium: '中等', high: '高', xhigh: '极高', max: '最大' },
        background: { auto: '自动', transparent: '透明', opaque: '不透明' },
        complexity: { auto: '自动', low: '低', medium: '中等', high: '高' },
        moderation: { auto: '自动', low: '低', medium: '中等', high: '高' },
        reasoninglevel: { low: '低', medium: '中', high: '高' },
        svgreasoningeffort: { low: '低', medium: '中', high: '高' },
    };
    const FORMAT_KEY_RE = /(^|_)(output)?format|imageformat|fileformat/i;
    const BACKGROUND_KEY_RE = /(^|_)(output)?background|^bg$|backgroundmode/i;

    const lower = value => String(value == null ? '' : value).trim().toLowerCase();
    const fieldsOf = capability => (capability && Array.isArray(capability.fields) ? capability.fields : []);
    const optionsOf = field => (field && Array.isArray(field.options) ? field.options : []);

    function formatFieldKey(capability){
        const meta = capability && capability.display && capability.display.format_field;
        if(meta) return String(meta);
        const hit = fieldsOf(capability).find(f => FORMAT_KEY_RE.test(String(f && f.key || '')));
        return hit ? String(hit.key) : '';
    }
    function formatField(capability){
        const key = lower(formatFieldKey(capability));
        return fieldsOf(capability).find(f => lower(f && f.key) === key) || null;
    }
    function currentFormat(capability, params, override){
        if(override != null && override !== '') return lower(override);
        const field = formatField(capability);
        if(!field) return '';
        const key = String(field.key);
        const bag = params && typeof params === 'object' ? params : {};
        if(Object.prototype.hasOwnProperty.call(bag, key) && bag[key] != null && bag[key] !== '') return lower(bag[key]);
        if(field.default != null && field.default !== '') return lower(field.default);
        const first = optionsOf(field)[0];
        return first ? lower(first.value) : '';
    }
    function visibilityRule(field){
        if(field && field.visible_when && field.visible_when.field) return field.visible_when;
        return FIELD_VISIBILITY[lower(field && field.key)] || null;
    }
    function isVisible(field, format){
        const rule = visibilityRule(field);
        if(!rule) return true;
        return (rule.values || []).map(lower).includes(lower(format));
    }
    function visibleExtras(capability, extras, format){
        return (extras || []).filter(field => isVisible(field, format));
    }
    function alphaFormats(field){
        if(field && Array.isArray(field.alpha_formats) && field.alpha_formats.length) return field.alpha_formats.map(lower);
        return ALPHA_FORMATS;
    }
    function backgroundOptions(capability, field, format){
        const options = optionsOf(field);
        if(!BACKGROUND_KEY_RE.test(String(field && field.key || ''))) return options;
        const allowed = alphaFormats(field);
        if(allowed.includes(lower(format))) return options;
        return options.filter(option => lower(option && option.value) !== 'transparent');
    }
    function optionLabel(field, option){
        const mapping = OPTION_LABELS_ZH[lower(field && field.key)] || {};
        const zh = mapping[lower(option && option.value)];
        return zh || String((option && (option.label || option.value)) || '');
    }
    // size 字符串模型：比例网格 + 单档「自适应」分辨率是显示层合成，提交由服务端换算。
    function ratioDisplay(capability, format){
        const display = (capability && capability.display) || {};
        if(!display.size_string) return { synthesized: false };
        const ratios = lower(format) === 'gif'
            ? (display.gif_ratios || GIF_RATIOS)
            : (display.ratio_grid || RATIO_GRID);
        return {
            synthesized: true,
            ratios: ratios.slice(),
            resolutionMode: 'adaptive',
            resolutionTitleKey: lower(format) === 'gif' ? 'smart.outputSize' : 'smart.resolution',
        };
    }
    // 切格式后应从 settings.imageModelParams 删除的键（前端清理，服务端同样兜底）。
    function invalidParamKeys(capability, params, newFormat){
        const bag = params && typeof params === 'object' ? params : {};
        const format = lower(newFormat);
        const dropped = [];
        for(const key of Object.keys(bag)){
            const field = fieldsOf(capability).find(f => String(f && f.key) === key);
            if(field && !isVisible(field, format)){ dropped.push(key); continue; }
            if(
                field
                && BACKGROUND_KEY_RE.test(key)
                && lower(bag[key]) === 'transparent'
                && !alphaFormats(field).includes(format)
            ){ dropped.push(key); }
        }
        return dropped;
    }
    function sliderSpec(field){
        const type = String((field && field.type) || '').toUpperCase();
        if(!['INT', 'INTEGER', 'FLOAT', 'NUMBER'].includes(type)) return null;
        const min = Number(field && field.min);
        const max = Number(field && field.max);
        const step = Number(field && field.step);
        if(!Number.isFinite(min) || !Number.isFinite(max) || max <= min) return null;
        return { min, max, step: Number.isFinite(step) && step > 0 ? step : 1 };
    }
    return {
        FIELD_VISIBILITY, ALPHA_FORMATS, GIF_RATIOS, RATIO_GRID, OPTION_LABELS_ZH,
        formatFieldKey, formatField, currentFormat, visibilityRule, isVisible,
        visibleExtras, backgroundOptions, optionLabel, ratioDisplay, invalidParamKeys, sliderSpec,
    };
});
