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

test('naming: official tier names for G2.6 / G2.5 / G2', () => {
    const sun = names.display('gpt-image-2.6/sunburst/text-to-image/stable-token');
    assert.strictEqual(sun.familyLabel, '全能图片G');
    assert.strictEqual(sun.label, '全能图片G2.6-高品质版');
    const flare = names.display('gpt-image-2.6/flare/image-to-image/stable-token');
    assert.strictEqual(flare.label, '全能图片G2.6-极速版');
    assert.strictEqual(flare.taskLabel, '图生图');
    const cheap = names.display('gpt-image-2.5/sunburst/text-to-image/channel-low-price');
    assert.strictEqual(cheap.label, '全能图片G2.5-高品质低价版');
    const official = names.display('gpt-image-2/text-to-image-official-stable');
    assert.strictEqual(official.label, '全能图片G2-官方稳定版');
    const channel = names.display('gpt-image-2/text-to-image-channel-low-price');
    assert.strictEqual(channel.label, '全能图片G2-低价渠道版');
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
    assert.strictEqual(info.label, '全能图片G2.5-极速版·经济版');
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
    assert.strictEqual(names.display('nano-banana2-gemini31flash/text-to-image').family, 'nano-banana2');
    assert.strictEqual(names.display('nano-banana2-gemini31flash/text-to-image').familyLabel, '全能图片V2');
    assert.strictEqual(names.display('nano-banana-pro/edit-official-stable').familyLabel, '全能图片Pro');
    assert.strictEqual(names.display('qwen-image-2.0-pro/text-to-image').familyLabel, '千问');
    assert.strictEqual(names.display('midjourney-text-to-image-v6').familyLabel, '悠船');
    assert.strictEqual(names.display('Luma uni-1 Text to Image', 'Luma uni-1 文生图').familyLabel, 'Luma');
});

test('nano banana 3 family, task inference and svg mode visibility', () => {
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
