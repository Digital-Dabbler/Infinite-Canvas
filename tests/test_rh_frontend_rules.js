// Node 直测共享纯函数模块：显示规则应用器 + 家族/档位命名词典。
// 运行：node tests/test_rh_frontend_rules.js
const assert = require('assert');
const path = require('path');
const rules = require(path.join(__dirname, '..', 'static', 'js', 'rh-display-rules.js'));
const names = require(path.join(__dirname, '..', 'static', 'js', 'rh-model-names.js'));

let passed = 0;
function test(label, fn){
    fn();
    passed += 1;
    console.log(`ok - ${label}`);
}

const capability = {
    provider: 'runninghub',
    display: {
        format_field: 'outputFormat',
        alpha_formats: ['png', 'webp'],
        size_string: { multiple: 16, separator: 'x' },
        ratio_grid: rules.RATIO_GRID,
        gif_ratios: rules.GIF_RATIOS,
        resolution_mode: 'adaptive',
    },
    fields: [
        { key: 'outputFormat', type: 'LIST', default: 'png', options: [
            { value: 'jpeg', label: 'JPEG' }, { value: 'png', label: 'PNG' },
            { value: 'webp', label: 'WEBP' }, { value: 'gif', label: 'GIF' }, { value: 'svg', label: 'SVG' },
        ] },
        { key: 'frameCount', type: 'INT', default: 9, min: 1, max: 30, step: 1, visible_when: { field: 'outputformat', values: ['gif'] } },
        { key: 'frameDurationMs', type: 'INT', default: 200, min: 40, max: 2000, step: 10, visible_when: { field: 'outputformat', values: ['gif'] } },
        { key: 'outputCompression', type: 'INT', default: 80, min: 1, max: 100, step: 1, visible_when: { field: 'outputformat', values: ['jpeg', 'jpg', 'webp'] } },
        { key: 'background', type: 'LIST', default: 'auto', alpha_formats: ['png', 'webp'], options: [
            { value: 'auto', label: 'Auto' }, { value: 'transparent', label: '透明' }, { value: 'opaque', label: '不透明' },
        ] },
        { key: 'quality', type: 'LIST', default: 'high', options: [
            { value: 'auto', label: 'auto' }, { value: 'low', label: 'low' }, { value: 'medium', label: 'medium' },
            { value: 'high', label: 'high' }, { value: 'xhigh', label: 'xhigh' }, { value: 'max', label: 'max' },
        ] },
    ],
};
const extras = capability.fields.filter(f => f.key !== 'outputFormat');

test('rule table matches backend contract', () => {
    assert.deepStrictEqual(Object.keys(rules.FIELD_VISIBILITY).sort(), ['framecount', 'framedurationms', 'outputcompression', 'svgmodel', 'svgreasoningeffort']);
    assert.deepStrictEqual(rules.ALPHA_FORMATS, ['png', 'webp']);
    assert.deepStrictEqual(rules.GIF_RATIOS, ['1:1']);
    assert.strictEqual(rules.RATIO_GRID.length, 15);
});

test('currentFormat reads override, params, then schema default', () => {
    assert.strictEqual(rules.currentFormat(capability, {}), 'png');
    assert.strictEqual(rules.currentFormat(capability, { outputFormat: 'gif' }), 'gif');
    assert.strictEqual(rules.currentFormat(capability, { outputFormat: 'gif' }, 'jpeg'), 'jpeg');
});

test('gif shows frames, jpeg hides them and shows compression', () => {
    const gifKeys = rules.visibleExtras(capability, extras, 'gif').map(f => f.key);
    assert.ok(gifKeys.includes('frameCount') && gifKeys.includes('frameDurationMs'));
    assert.ok(!gifKeys.includes('outputCompression'));
    const jpegKeys = rules.visibleExtras(capability, extras, 'jpeg').map(f => f.key);
    assert.ok(jpegKeys.includes('outputCompression'));
    assert.ok(!jpegKeys.includes('frameCount'));
});

test('transparent background only for alpha formats', () => {
    const background = capability.fields.find(f => f.key === 'background');
    assert.strictEqual(rules.backgroundOptions(capability, background, 'jpeg').map(o => o.value).join(','), 'auto,opaque');
    assert.strictEqual(rules.backgroundOptions(capability, background, 'png').length, 3);
    // GIF 不支持透明背景（官方文档只给 png/webp 透明）。
    assert.strictEqual(rules.backgroundOptions(capability, background, 'gif').length, 2);
});

test('switching gif to jpeg drops invalidated params', () => {
    const params = { outputFormat: 'gif', frameCount: 9, frameDurationMs: 200, background: 'transparent' };
    const dropped = rules.invalidParamKeys(capability, params, 'jpeg');
    assert.ok(dropped.includes('frameCount') && dropped.includes('frameDurationMs') && dropped.includes('background'));
    assert.ok(!dropped.includes('outputFormat'));
});

test('switching png to gif drops the transparent background', () => {
    const dropped = rules.invalidParamKeys(capability, { background: 'transparent' }, 'gif');
    assert.deepStrictEqual(dropped, ['background']);
});

test('size-string synthesis switches ratio subset and title for gif', () => {
    const png = rules.ratioDisplay(capability, 'png');
    assert.strictEqual(png.synthesized, true);
    assert.strictEqual(png.ratios.length, 15);
    assert.strictEqual(png.resolutionTitleKey, 'smart.resolution');
    const gif = rules.ratioDisplay(capability, 'gif');
    assert.deepStrictEqual(gif.ratios, ['1:1']);
    assert.strictEqual(gif.resolutionTitleKey, 'smart.outputSize');
    assert.strictEqual(rules.ratioDisplay({ provider: 'runninghub', fields: [] }, 'png').synthesized, false);
});

test('numeric fields with bounds become sliders', () => {
    const frames = capability.fields.find(f => f.key === 'frameCount');
    assert.deepStrictEqual(rules.sliderSpec(frames), { min: 1, max: 30, step: 1 });
    assert.strictEqual(rules.sliderSpec(capability.fields.find(f => f.key === 'quality')), null);
});

test('quality labels fall back to Chinese when schema is English', () => {
    const quality = capability.fields.find(f => f.key === 'quality');
    assert.strictEqual(rules.optionLabel(quality, { value: 'xhigh', label: 'xhigh' }), '极高');
    assert.strictEqual(rules.optionLabel(quality, { value: 'auto', label: 'auto' }), '自动');
});

test('naming: official tier names for GPT Image 2.6 / 2.5 / 2', () => {
    const sun = names.display('gpt-image-2.6/sunburst/text-to-image/stable-token');
    assert.strictEqual(sun.familyLabel, 'GPT Image');
    assert.strictEqual(sun.groupLabel, 'GPT Image');
    assert.strictEqual(sun.label, 'GPT Image 2.6-高品质版');
    const flare = names.display('gpt-image-2.6/flare/image-to-image/stable-token');
    assert.strictEqual(flare.label, 'GPT Image 2.6-极速版');
    assert.strictEqual(flare.taskLabel, '图生图');
    const cheap = names.display('gpt-image-2.5/sunburst/text-to-image/channel-low-price');
    assert.strictEqual(cheap.label, 'GPT Image 2.5-高品质低价版');
    const official = names.display('gpt-image-2/text-to-image-official-stable');
    assert.strictEqual(official.label, 'GPT Image 2-官方稳定版');
    const channel = names.display('gpt-image-2/text-to-image-channel-low-price');
    assert.strictEqual(channel.label, 'GPT Image 2-低价渠道版');
});

test('naming: configured name wins, unknown families never hidden', () => {
    assert.strictEqual(names.display('gpt-image-2.6/sunburst/text-to-image/stable-token', '管理员改名').label, '管理员改名');
    const unknown = names.display('brand-new-model/text-to-image');
    assert.strictEqual(unknown.label, 'brand-new-model');
    const models = ['gpt-image-2.6/sunburst/text-to-image/stable-token', 'brand-new-model/text-to-image', 'seedream-v5-pro/text-to-image'];
    const groups = names.group(models, {});
    assert.strictEqual(groups.reduce((n, g) => n + g.items.length, 0), models.length);
    assert.strictEqual(groups[0].family, 'gpt-image');
    assert.strictEqual(groups[groups.length - 1].family, 'brand-new-model');
});

test('naming: raw configured IDs fall back to readable labels, custom names win', () => {
    const rawName = 'RH gpt-image-2.5/flare/image-to-image/economy';
    const info = names.display('gpt-image-2.5/flare/image-to-image/economy', rawName);
    assert.strictEqual(info.label, 'GPT Image 2.5-极速版·经济版');
    assert.strictEqual(info.task, 'image-to-image');
    assert.strictEqual(info.taskLabel, '图生图');
    // 管理员手写的中文名仍然优先。
    assert.strictEqual(names.display('gpt-image-2.5/flare/image-to-image/economy', '我的极速图生图').label, '我的极速图生图');
});

test('naming: task inferred from natural-language model names', () => {
    assert.strictEqual(names.display('Luma uni-1 Text to Image').task, 'text-to-image');
    assert.strictEqual(names.display('Luma uni-1 Image to Image').task, 'image-to-image');
    assert.strictEqual(names.display('Luma uni-1 Image Edit').task, 'image-edit');
    assert.strictEqual(names.display('brand-new-model').task, '');
});

test('compatible groups filter by input images, unknown task stays visible', () => {
    const models = [
        'gpt-image-2.5/flare/text-to-image/stable-token',
        'gpt-image-2.5/flare/image-to-image/stable-token',
        'gpt-image-2.5/flare/image-to-image/economy',
        'brand-new-model',
    ];
    const textOnly = names.compatibleGroups(models, {}, false);
    const textItems = textOnly.flatMap(group => group.items);
    assert.deepStrictEqual(textItems.map(info => info.id), ['gpt-image-2.5/flare/text-to-image/stable-token', 'brand-new-model']);
    assert.ok(textItems.every(info => info.task === 'text-to-image' || !info.task));
    const withImage = names.compatibleGroups(models, {}, true);
    const imageItems = withImage.flatMap(group => group.items);
    assert.deepStrictEqual(imageItems.map(info => info.id), ['gpt-image-2.5/flare/image-to-image/stable-token', 'gpt-image-2.5/flare/image-to-image/economy', 'brand-new-model']);
    assert.ok(imageItems.every(info => info.task === 'image-to-image' || info.task === 'image-edit' || !info.task));
});

test('family aliases merge vendor prefixes and keep clean labels', () => {
    const seed4 = names.display('seedream-v4.5/text-to-image');
    const seed5 = names.display('seedream-v5.5/text-to-image');
    assert.strictEqual(seed4.family, 'seedream');
    assert.strictEqual(seed5.family, 'seedream');
    assert.strictEqual(seed4.familyLabel, 'Seedream');
    const dola = names.display('Dola-Seedream-5.5/text-to-image');
    assert.strictEqual(dola.family, 'dola-seedream');
    assert.strictEqual(dola.familyLabel, 'Dola Seedream');
    // Dola 与 Seedream 归入同一分组，但条目名保留各自系列标识。
    assert.strictEqual(dola.group, 'seedream');
    assert.strictEqual(dola.groupLabel, 'Seedream');
    assert.strictEqual(names.display('nano-banana2-gemini31flash/text-to-image').family, 'nano-banana2');
    assert.strictEqual(names.display('nano-banana2-gemini31flash/text-to-image').familyLabel, 'Nano Banana V2');
    assert.strictEqual(names.display('nano-banana-pro/edit-official-stable').familyLabel, 'Nano Banana Pro');
    // 全能图片 / V2 / Pro / 3 四个系列归入同一个 Nano Banana 分组。
    for(const id of ['nano-banana-2.1/text-to-image', 'nano-banana2-gemini31flash/text-to-image', 'nano-banana-pro/edit-official-stable', 'nano banana 3/text to Image/stable-token']){
        assert.strictEqual(names.display(id).group, 'nano-banana', id);
        assert.strictEqual(names.display(id).groupLabel, 'Nano Banana', id);
    }
    assert.strictEqual(names.display('qwen-image-2.0-pro/text-to-image').familyLabel, '千问');
    assert.strictEqual(names.display('midjourney-text-to-image-v6').familyLabel, '悠船');
    assert.strictEqual(names.display('Luma uni-1 Text to Image', 'Luma uni-1 文生图').familyLabel, 'Luma');
    // 即梦保持独立分组，不并入 Seedream。
    assert.strictEqual(names.display('bytedance/jimeng-4.6/text-to-image').group, 'bytedance');
    assert.strictEqual(names.display('bytedance/jimeng-4.6/text-to-image').groupLabel, '即梦');
});

test('group order and newest-first sorting inside each group', () => {
    const models = [
        'seedream-v4.5/text-to-image',
        'seedream-v5.5/text-to-image',
        'Dola-Seedream-5.5/text-to-image',
        'Dola-Seedream-5.0-flash/text-to-image',
        'nano-banana-pro/text-to-image-official-stable',
        'nano-banana2-gemini31flash/text-to-image-official-stable',
        'nano-banana-2.1/text-to-image-official-stable',
        'nano banana 3/text to Image/stable-token',
        'gpt-image-2/text-to-image-official-stable',
        'gpt-image-2.6/sunburst/text-to-image/stable-token',
    ];
    const groups = names.group(models, {});
    assert.deepStrictEqual(groups.map(g => g.familyLabel), ['GPT Image', 'Nano Banana', 'Seedream']);

    const gpt = groups[0].items.map(i => i.id);
    assert.strictEqual(gpt[0], 'gpt-image-2.6/sunburst/text-to-image/stable-token');
    assert.strictEqual(gpt[gpt.length - 1], 'gpt-image-2/text-to-image-official-stable');

    // Nano Banana 3 固定最上；其余按 2.1 → V2 → Pro。
    const nb = groups[1].items.map(i => i.family);
    assert.deepStrictEqual(nb, ['nano-banana-3', 'nano-banana', 'nano-banana2', 'nano-banana-pro']);

    // Dola 5.5 排第一是因为版本号最新，不是写死置顶——出 seedream-v6 会被自动超过。
    const sd = groups[2].items.map(i => i.id);
    assert.strictEqual(sd[0], 'Dola-Seedream-5.5/text-to-image');
    assert.strictEqual(sd[1], 'seedream-v5.5/text-to-image');
    assert.strictEqual(sd[sd.length - 1], 'seedream-v4.5/text-to-image');
    const future = names.group(['Dola-Seedream-5.5/text-to-image', 'seedream-v6/text-to-image'], {});
    assert.strictEqual(future[0].items[0].id, 'seedream-v6/text-to-image');

    // 合并后条目名仍带系列标识，不会撞名。
    const labels = groups[1].items.map(i => i.label);
    assert.strictEqual(new Set(labels).size, labels.length);
});

test('nano banana 3 family, task inference and svg mode visibility', () => {
    for(const [kind,task] of [['Edit','image-edit'],['Text-to-Image','text-to-image'],['SVG Layering','svg-layering']]){
        const info = names.display('Nano Banana 3 '+kind+' Economy');
        assert.strictEqual(info.family,'nano-banana-3');
        assert.strictEqual(info.task,task);
        assert.strictEqual(names.parse(info.id).channel,'economy');
    }
    const t2i = names.display('nano banana 3/text to Image/stable-token');
    assert.strictEqual(t2i.family, 'nano-banana-3');
    assert.strictEqual(t2i.familyLabel, 'Nano Banana 3');
    assert.strictEqual(t2i.task, 'text-to-image');
    const edit = names.display('nano banana 3/image edit/stable-token');
    assert.strictEqual(edit.task, 'image-edit');
    const svg = names.display('nano banana 3/SVG Layering/stable-token');
    assert.strictEqual(svg.task, 'svg-layering');
    assert.strictEqual(svg.taskLabel, 'SVG 分层');
    assert.strictEqual(names.menuEligible(svg, false), true);
    assert.strictEqual(names.menuEligible(svg, true), true);
    const upscale = names.display('nano banana 3/upscale/stable-token');
    assert.strictEqual(upscale.tool, true);
    assert.strictEqual(names.menuEligible(upscale, true), false);
});

test('task alias edit is eligible for reference-input models', () => {
    const ids = [
        'nano-banana-pro/edit-official-stable',
        'nano-banana-pro/edit-ultra-official-stable',
        'nano-banana-pro/edit-channel-low-price',
        'gpt-image-2.0/edit-channel-low-price',
        'krea-v3/edit',
        'xai/grok-imagine-image/edit-official-stable',
        'xai/rhart-imagine-image-quality/edit-official-stable',
    ];
    for(const id of ids){
        const info = names.display(id);
        assert.strictEqual(info.task, 'edit', id);
        assert.strictEqual(info.taskLabel, '图片编辑', id);
        assert.strictEqual(names.menuEligible(info, true), true, id);
        assert.strictEqual(names.menuEligible(info, false), false, id);
    }
    const groups = names.compatibleGroups(ids, {}, true);
    assert.strictEqual(groups.flatMap(g => g.items).length, ids.length);
});

test('tool models are excluded from the generation menu', () => {
    const tools = [
        'topazlabs-image-upscale-detail-faces',
        'hypir-balance',
        'marble-1.0/image-to-world',
        'tripo/image-to-splat',
        'bytedance/jimeng-seed3-tilesr/image-upscale',
        'MiniMax-H3-Context-IR (i2va)',
    ];
    for(const id of tools){
        const info = names.display(id);
        assert.strictEqual(info.tool, true, id);
        assert.strictEqual(names.menuEligible(info, false), false, id);
    }
    const models = ['topazlabs-image-upscale-cgi', 'gpt-image-2.5/flare/text-to-image/stable-token'];
    const groups = names.compatibleGroups(models, {}, false);
    const ids = groups.flatMap(group => group.items.map(info => info.id));
    assert.deepStrictEqual(ids, ['gpt-image-2.5/flare/text-to-image/stable-token']);
});

test('deprecated models are cleaned, badged and sorted last', () => {
    const deprecatedName = '全能图片G-1.5-图生图-低价渠道版-(已下架) 可用全能图片G-2 模型代替';
    const info = names.display('gpt-image-1.5/edit-channel-low-price-[Deprecated] Please use gpt-image-2 instead', deprecatedName);
    assert.strictEqual(info.label, '全能图片G-1.5-图生图-低价渠道版');
    assert.strictEqual(info.deprecated, true);
    const groups = names.group([
        'gpt-image-1.5/text-to-image-official-stable',
        'gpt-image-1.5/text-to-image-channel-low-price-[Deprecated] Please use gpt-image-2 instead',
    ], {
        'gpt-image-1.5/text-to-image-channel-low-price-[Deprecated] Please use gpt-image-2 instead': deprecatedName,
    });
    const items = groups[0].items;
    assert.strictEqual(items[0].deprecated, false);
    assert.strictEqual(items[items.length - 1].deprecated, true);
});

console.log(`\n${passed} tests passed`);
