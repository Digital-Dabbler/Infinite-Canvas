// -*- coding: utf-8 -*-
// 图层拆分发起面板的离线测试：直接执行生产函数段，不启动画布、不联网、不生成。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const SOURCE = fs.readFileSync('static/js/smart-canvas.js', 'utf8');
const HTML_SOURCE = fs.readFileSync('static/smart-canvas.html', 'utf8');
const CSS_SOURCE = fs.readFileSync('static/css/smart-canvas.css', 'utf8');
const SUBMIT_FUNCTIONS = [
  'saveCanvas', 'submitPsdDecompose', 'psdCreateNormalizeMode',
  'psdCreatePromptForMode', 'psdCreateValidatePrompt',
  'psdCreateNormalizeResolution', 'psdCreateMaxImages', 'psdCreateValidateMaxImages',
  'psdCanCommitCanvasTask', 'mergePsdPendingTask',
];

function extractFunction(name) {
  const marker = `function ${name}(`;
  const asyncMarker = `async function ${name}(`;
  const at = SOURCE.indexOf(marker);
  const asyncAt = SOURCE.indexOf(asyncMarker);
  const start = at >= 0 && (asyncAt < 0 || at < asyncAt) ? at : asyncAt;
  assert.notEqual(start, -1, `missing function ${name}`);
  let i = SOURCE.indexOf('{', start);
  let depth = 0;
  let quote = null;
  let escaped = false;
  for (; i < SOURCE.length; i += 1) {
    const c = SOURCE[i];
    if (quote) {
      if (escaped) { escaped = false; continue; }
      if (c === '\\') { escaped = true; continue; }
      if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') { quote = c; continue; }
    if (c === '{') depth += 1;
    else if (c === '}') { depth -= 1; if (depth === 0) return SOURCE.slice(start, i + 1); }
  }
  throw new Error(`unterminated function ${name}`);
}

function loadFunctions(names, context) {
  const code = names.map(extractFunction).join('\n') + '\n' + names.map(n => `this.${n}=${n};`).join('\n');
  vm.runInNewContext(code, context);
  return names.reduce((acc, n) => { acc[n] = context[n]; return acc; }, {});
}

function submitContext(options = {}) {
  const state = { calls: [], timers: [], toasts: [], nodes: [], connections: [], polls: [] };
  const source = { id: 'src', images: [{ url: '/assets/source.png' }] };
  state.nodes.push(source);
  if (options.reuse) {
    state.nodes[0] = {
      id: 'psd-existing', type: 'smart-psd', psd: null, images: [],
      pendingTasks: [{ taskId: 'old', kind: 'psd', serverManaged: true }], pending: 1,
    };
  }
  state.canvas = { nodes: state.nodes, connections: state.connections, settings: {} };
  const context = {
    console, JSON, Date, Math, Promise, Error, String, Number, Object, Array, encodeURIComponent,
    setTimeout: (fn, ms) => { state.timers.push({ fn, ms }); return 1; }, clearTimeout: () => {},
    canvasId: 'canvas-A', canvas: state.canvas, nodes: state.nodes,
    canvasEditRev: 7, canvasOperationBase: { nodes: [] }, canvasDirty: false, canvasSyncInFlight: false,
    saveTimer: null, initialSmartSettings: {}, canvasDefaultSmartSettings: null,
    viewport: { x: 0, y: 0, zoom: 1 }, canvasGenerationSettingsMemorySnapshot: () => ({}),
    canvasSharing: { role: 'editor' },
    PSD_REGION_PROTOTYPE_ENABLED: false,
    psdCreateMode: 'smart',
    psdCreateSourceNodeId: options.reuse ? 'psd-existing' : 'src',
    psdCreatePromptInput: { value: '' },
    psdCreateResolutionSelect: { value: options.resolution || 'auto' },
    psdCreateMaxImagesMode: options.maxImagesMode || 'default',
    psdCreateMaxImagesInput: { value: options.maxImagesValue || '' },
    setPsdCreateSettingsOpen: () => {},
    psdSourceInfo: () => ({ url: '/assets/source.png' }),
    toast: message => state.toasts.push(message), tr: key => key, closePsdCreateModal: () => {}, pushUndo: () => {},
    isSmartPsdNode: node => node.type === 'smart-psd', nodeRect: () => ({ x: 0, y: 0, width: 100, height: 100 }),
    nowMs: () => 1000,
    createSmartPsdNodeAt: point => {
      const node = { id: 'psd-new', type: 'smart-psd', x: point.x, y: point.y, images: [], psd: null };
      state.nodes.push(node); return node;
    },
    connectInputNode: (a, b) => state.connections.push({ a, b }),
    savePromptDraftForCurrent: () => {}, mediaItemForStorage: x => x, stripImageGenerationMeta: x => x,
    settingsForStorage: x => x, mergeCanvasMediaCatalog: () => {},
    canvasForStorage: () => ({ nodes: state.nodes, connections: state.connections, settings: {}, viewport: {} }),
    loadCanvasOperationBaseline: async () => ({ nodes: [] }),
    saveCanvasOperations: async () => {
      if (options.saveFail) throw new Error('internal operation save failed');
      context.canvasOperationBase = { nodes: state.canvas.nodes.map(node => ({ id: node.id })) };
      if (options.canvasSwitch) context.canvasId = 'canvas-B';
      if (options.sourceRemoved) {
        state.nodes = state.nodes.filter(node => node.id !== 'src');
        state.canvas.nodes = state.nodes;
        context.nodes = state.nodes;
      }
    },
    uid: prefix => `${prefix}-1`, render: () => {}, scheduleSave: () => {},
    fetch: async (url, fetchOptions) => {
      state.calls.push({ url, body: fetchOptions?.body ? JSON.parse(fetchOptions.body) : null });
      return { ok: true, json: async () => ({ ok: true, task_id: 'task-1', canvas_bound: options.bound !== false }) };
    },
    liveSmartNode: node => state.nodes.find(item => item.id === node.id) || node,
    startPsdTaskPoll: (nodeId, taskId) => state.polls.push({ nodeId, taskId }),
    smartPendingTasks: node => Array.isArray(node.pendingTasks) ? node.pendingTasks : [],
  };
  return { state, context };
}

test('saveCanvas 内部失败后 submitPsdDecompose 不发起生成 POST', async () => {
  const { state, context } = submitContext({ saveFail: true });
  const fns = loadFunctions(SUBMIT_FUNCTIONS, context);
  context.saveCanvas = fns.saveCanvas;
  await fns.submitPsdDecompose();
  const generation = state.calls.filter(call => call.url === '/api/canvas-psd-tasks');
  assert.equal(generation.length, 0);
  assert.equal(state.polls.length, 0);
});

test('psdCreate 纯函数正确规范模式、隔离草稿并校验描述', () => {
  const fns = loadFunctions(
    ['psdCreateNormalizeMode', 'psdCreatePromptForMode', 'psdCreateValidatePrompt'],
    { console, JSON, Date, Math, Promise, Error, String, Number, Object, Array },
  );
  assert.equal(fns.psdCreateNormalizeMode('describe'), 'describe');
  assert.equal(fns.psdCreateNormalizeMode('unknown'), 'smart');
  assert.equal(fns.psdCreatePromptForMode('smart', '  草稿  '), '');
  assert.equal(fns.psdCreatePromptForMode('describe', '  鲤鱼，K  '), '鲤鱼，K');
  assert.equal(fns.psdCreatePromptForMode('describe', 'x'.repeat(2001)).length, 2000);
  assert.equal(fns.psdCreateValidatePrompt('smart', '').ok, true);
  assert.equal(fns.psdCreateValidatePrompt('describe', '   ').key, 'smart.psd.describeRequired');
  assert.equal(fns.psdCreateValidatePrompt('describe', 'x'.repeat(2001)).key, 'smart.psd.promptTooLong');
  assert.equal(fns.psdCreateValidatePrompt('describe', '鲤鱼').ok, true);
});

test('智能模式提交不带草稿，描述模式提交原文', async () => {
  for (const sample of [
    { mode: 'smart', draft: '鲤鱼，K，仙鹤，福娃', expected: '' },
    { mode: 'describe', draft: '鲤鱼，K，仙鹤，福娃', expected: '鲤鱼，K，仙鹤，福娃' },
  ]) {
    const { state, context } = submitContext({ saveFail: false });
    context.psdCreateMode = sample.mode;
    context.psdCreatePromptInput = { value: sample.draft };
    const fns = loadFunctions(SUBMIT_FUNCTIONS, context);
    context.saveCanvas = fns.saveCanvas;
    await fns.submitPsdDecompose();
    const generation = state.calls.find(call => call.url === '/api/canvas-psd-tasks');
    assert.ok(generation, `${sample.mode} should submit; toasts=${JSON.stringify(state.toasts)}`);
    assert.equal(generation.body.prompt, sample.expected);
    assert.equal(generation.body.log_run.prompt, sample.expected);
  }
});

test('分辨率与最大张数参数严格校验', () => {
  const fns = loadFunctions(
    ['psdCreateNormalizeResolution', 'psdCreateMaxImages', 'psdCreateValidateMaxImages'],
    { console, JSON, Date, Math, Promise, Error, String, Number, Object, Array },
  );
  assert.equal(fns.psdCreateNormalizeResolution('1.5k'), '1.5k');
  assert.equal(fns.psdCreateNormalizeResolution('3k'), 'auto');
  assert.equal(fns.psdCreateMaxImages('default', '5'), undefined);
  assert.equal(fns.psdCreateMaxImages('custom', '5'), 5);
  assert.equal(fns.psdCreateMaxImages('custom', '2'), 2);
  assert.equal(fns.psdCreateMaxImages('custom', '100'), 100);
  for (const value of ['', '1', '101', '2.5', '2e1', 'abc', '-1']) {
    assert.equal(fns.psdCreateMaxImages('custom', value), null, value);
    assert.equal(fns.psdCreateValidateMaxImages('custom', value).ok, false, value);
  }
  assert.equal(fns.psdCreateValidateMaxImages('default', '').ok, true);
});

test('默认请求省略 max_images，自定义 5 写成 JSON 数字，非法值阻止提交', async () => {
  for (const sample of [
    { options: { saveFail: false }, expected: undefined },
    { options: { saveFail: false, maxImagesMode: 'custom', maxImagesValue: '5' }, expected: 5 },
    { options: { saveFail: false, maxImagesMode: 'custom', maxImagesValue: '2e1' }, expected: 'blocked' },
  ]) {
    const { state, context } = submitContext(sample.options);
    const fns = loadFunctions(SUBMIT_FUNCTIONS, context);
    context.saveCanvas = fns.saveCanvas;
    await fns.submitPsdDecompose();
    const generation = state.calls.find(call => call.url === '/api/canvas-psd-tasks');
    if (sample.expected === 'blocked') {
      assert.equal(generation, undefined);
      assert.ok(state.toasts.length > 0);
      continue;
    }
    assert.ok(generation);
    assert.equal(generation.body.max_images, sample.expected);
    assert.equal('max_images' in generation.body, sample.expected !== undefined);
  }
});

test('创建弹窗包含输出设置弹层与最大张数输入', () => {
  for (const id of ['psdCreateSettingsToggle', 'psdCreateSettingsPopover', 'psdCreateMaxImagesMode', 'psdCreateMaxImagesInput']) {
    assert.match(HTML_SOURCE, new RegExp(`id="${id}"`));
  }
  assert.match(HTML_SOURCE, /aria-controls="psdCreateSettingsPopover"/);
});

test('Esc 先关闭输出设置再关闭弹窗', () => {
  assert.match(SOURCE, /if\(psdCreateSettingsOpen\)\{\s*setPsdCreateSettingsOpen\(false\);\s*return;\s*\}/);
  assert.match(SOURCE, /setPsdCreateSettingsOpen\(false\);[\s\S]*setPsdCreateMaxImagesMode\('default'\)/);
});

test('输出设置弹层向上展开以避免被面板底部裁切', () => {
  assert.match(CSS_SOURCE, /\.psd-settings-popover\s*\{[^}]*bottom:\s*calc\(100%\s*\+\s*8px\)/);
  assert.doesNotMatch(CSS_SOURCE, /\.psd-settings-popover\s*\{[^}]*top:\s*calc\(100%/);
});

test('费用规格随分辨率变化且不把最大张数当总价', () => {
  const context = {
    console, JSON, Date, Math, Promise, Error, String, Number, Object, Array,
    psdCreateResolutionSelect: { value: '1.5k' },
  };
  const fns = loadFunctions(['psdCreateNormalizeResolution', 'psdCreatePriceSpec'], context);
  const spec = fns.psdCreatePriceSpec();
  assert.equal(spec.kind, 'model');
  assert.equal(spec.id, 'seedream-v5.5/layer-decomposition');
  assert.equal(spec.quantity, '');
  assert.equal(spec.res, '1.5k');
  assert.equal(spec.multiplier, 1);
});

test('面板提供费用说明并沿用公共估价组件', () => {
  assert.match(HTML_SOURCE, /id="psdCreatePriceNote"/);
  assert.match(HTML_SOURCE, /data-i18n="smart\.psd\.priceNote"/);
  assert.match(SOURCE, /RHPriceBadge\?\.attach\(psdCreateRunButton,\s*psdCreatePriceSpec\)/);
  assert.match(SOURCE, /psdCreateResolutionSelect\?\.addEventListener\('change',[\s\S]*refreshAnchor/);
  assert.doesNotMatch(SOURCE, /psdCreatePriceCache/);
});

test('绑定失败保留追踪但不轮询，画布与来源变化阻断提交', async () => {
  const bound = submitContext({ saveFail: false, bound: false });
  const boundFns = loadFunctions(SUBMIT_FUNCTIONS, bound.context);
  bound.context.saveCanvas = boundFns.saveCanvas;
  await boundFns.submitPsdDecompose();
  assert.equal(bound.state.polls.length, 0);
  const tracked = bound.state.nodes.find(node => node.id === 'psd-new').pendingTasks || [];
  assert.equal(tracked.some(task => task.bindFailed === true), true);

  for (const options of [{ canvasSwitch: true }, { sourceRemoved: true }]) {
    const scenario = submitContext({ saveFail: false, ...options });
    const fns = loadFunctions(SUBMIT_FUNCTIONS, scenario.context);
    scenario.context.saveCanvas = fns.saveCanvas;
    await fns.submitPsdDecompose();
    assert.equal(scenario.state.calls.some(call => call.url === '/api/canvas-psd-tasks'), false);
  }
});

test('并行任务场景下保留旧任务并追加新任务', async () => {
  const { state, context } = submitContext({ saveFail: false, reuse: true });
  const fns = loadFunctions(SUBMIT_FUNCTIONS, context);
  context.saveCanvas = fns.saveCanvas;
  await fns.submitPsdDecompose();
  const pending = state.nodes.find(node => node.id === 'psd-existing').pendingTasks || [];
  assert.deepEqual(pending.map(task => task.taskId), ['old', 'task-1']);
});

test('创建弹窗包含双模式按钮与可选描述区', () => {
  for (const id of ['psdCreateModeSmart', 'psdCreateModeDescribe', 'psdCreatePromptField']) {
    assert.match(HTML_SOURCE, new RegExp(`id="${id}"`));
  }
  assert.match(HTML_SOURCE, /id="psdCreateModeSmart"[^>]*aria-pressed="true"/);
  assert.match(HTML_SOURCE, /id="psdCreateModeDescribe"[^>]*aria-pressed="false"/);
});

test('P4-07 单框入口可见、选区层初始隐藏，脚本在主脚本前加载', () => {
  assert.match(HTML_SOURCE, /id="psdCreateModeRegion"/);
  assert.doesNotMatch(HTML_SOURCE, /id="psdCreateModeRegion"[^>]*\shidden(?:\s|>)/);
  assert.match(HTML_SOURCE, /id="psdCreateRegionPanel"[^>]*\shidden(?:\s|>)/);
  assert.match(HTML_SOURCE, /id="psdCreateRegionLayer"[^>]*\shidden(?:\s|>)/);
  assert.match(HTML_SOURCE, /id="psdCreateRegionPrompt"(?![^>]*maxlength)[^>]*>/);
  const regionsAt = HTML_SOURCE.indexOf('/static/js/psd-regions.js');
  const viewAt = HTML_SOURCE.indexOf('/static/js/psd-region-view.js');
  const mainAt = HTML_SOURCE.indexOf('/static/js/smart-canvas.js');
  assert.ok(regionsAt > 0 && viewAt > regionsAt && mainAt > viewAt);
  assert.match(SOURCE, /const PSD_REGION_PROTOTYPE_ENABLED = true;/);
  assert.match(CSS_SOURCE, /\.psd-region-layer\[hidden\][^{]*\{display:none!important\}/);
});

test('创建弹窗把模式与操作按钮组织为图下紧凑工具栏', () => {
  assert.match(HTML_SOURCE, /id="psdCreateStage"[\s\S]*id="psdCreateModeBar"[\s\S]*id="psdCreateRun"/);
  assert.match(CSS_SOURCE, /\.psd-create-toolbar\s*\{/);
});

test('创建弹窗允许 hidden 属性生效且不保留重复取消按钮', () => {
  assert.match(CSS_SOURCE, /\.psd-create-toolbar\s+\[hidden\]\s*\{[^}]*display:\s*none/);
  assert.doesNotMatch(HTML_SOURCE, /id="psdCreateCancel"/);
});

test('桌面端工具栏保持单行布局', () => {
  assert.match(CSS_SOURCE, /\.psd-create-toolbar\s*\{[^}]*min\(7\d\dpx/);
  assert.match(CSS_SOURCE, /\.psd-toolbar-row\s*\{[^}]*flex-wrap:\s*nowrap/);
  assert.match(CSS_SOURCE, /\.psd-toolbar-right\s*\{[^}]*flex-wrap:\s*nowrap/);
});

test('psdCanCommitCanvasTask 只接受未变化的画布、来源、角色和已确认目标', () => {
  const context = { console, JSON, Date, Math, Promise, Error, String, Number, Object, Array };
  const { psdCanCommitCanvasTask } = loadFunctions(['psdCanCommitCanvasTask'], context);
  const canvas = { id: 'canvas-A' };
  const base = {
    submissionCanvasId: 'canvas-A', canvasId: 'canvas-A', submissionCanvas: canvas, canvas,
    sourceId: 'src', currentSourceId: 'src', sourceUrl: '/assets/source.png',
    currentSourceUrl: '/assets/source.png', targetId: 'psd-new',
    confirmedTargetIds: ['psd-new'], role: 'editor',
  };
  assert.equal(psdCanCommitCanvasTask(base), true);
  assert.equal(psdCanCommitCanvasTask({ ...base, canvasId: 'canvas-B' }), false);
  assert.equal(psdCanCommitCanvasTask({ ...base, currentSourceId: 'other' }), false);
  assert.equal(psdCanCommitCanvasTask({ ...base, currentSourceUrl: '/assets/other.png' }), false);
  assert.equal(psdCanCommitCanvasTask({ ...base, confirmedTargetIds: [] }), false);
  assert.equal(psdCanCommitCanvasTask({ ...base, role: 'viewer' }), false);
  assert.equal(psdCanCommitCanvasTask({ ...base, role: 'viewer', submissionRole: 'editor' }), false);
  assert.equal(psdCanCommitCanvasTask({ ...base, role: 'editor', submissionRole: 'viewer' }), false);
  assert.equal(psdCanCommitCanvasTask({ ...base, role: 'owner', submissionRole: 'editor' }), true);
});

test('pendingTasks 增删只影响本次任务', () => {
  const context = { console, JSON, Date, Math, Promise, Error, String, Number, Object, Array };
  const fns = loadFunctions(['mergePsdPendingTask'], context);
  const oldTask = { taskId: 'old', kind: 'psd', serverManaged: true };
  const newTask = { taskId: 'new', kind: 'psd', serverManaged: true };
  const merged = fns.mergePsdPendingTask([oldTask], newTask);
  assert.deepEqual(merged.map(task => task.taskId), ['old', 'new']);
  const replaced = fns.mergePsdPendingTask(merged, { ...newTask, serverManaged: false });
  assert.deepEqual(replaced.map(task => task.taskId), ['old', 'new']);
  assert.equal(replaced.find(task => task.taskId === 'new').serverManaged, false);
});

test('region 模式只被显式识别，不污染普通描述草稿', () => {
  const fns = loadFunctions(['psdCreateNormalizeMode', 'psdCreatePromptForMode'], {
    console, JSON, Date, Math, Promise, Error, String, Number, Object, Array,
  });
  assert.equal(fns.psdCreateNormalizeMode('smart'), 'smart');
  assert.equal(fns.psdCreateNormalizeMode('describe'), 'describe');
  assert.equal(fns.psdCreateNormalizeMode('region'), 'region');
  assert.equal(fns.psdCreateNormalizeMode('unknown'), 'smart');
  assert.equal(fns.psdCreatePromptForMode('region', '只存在区域状态里的草稿'), '');
  assert.equal(fns.psdCreatePromptForMode('describe', '  普通描述  '), '普通描述');
});

test('显式禁用开关时 region 仍禁止回退到智能或发起请求', async () => {
  const { state, context } = submitContext({ saveFail: false });
  context.psdCreateMode = 'region';
  const fns = loadFunctions(SUBMIT_FUNCTIONS, context);
  context.saveCanvas = fns.saveCanvas;
  await fns.submitPsdDecompose();
  assert.equal(state.calls.length, 0);
  assert.equal(state.polls.length, 0);
  assert.equal(state.nodes.length, 1);
  assert.deepEqual(state.toasts, ['smart.psd.region.offlineOnly']);
});

test('setPsdCreateMode 在单框实验启用时连接三模式、视图同步与运行按钮状态', () => {
  const fakeButton = () => {
    const classes = new Set();
    const attrs = {};
    return {
      classes, attrs,
      classList: { toggle(name, on) { if (on) classes.add(name); else classes.delete(name); } },
      setAttribute(name, value) { attrs[name] = String(value); },
      focusCount: 0,
      focus() { this.focusCount += 1; },
    };
  };
  const calls = [];
  const controller = {
    setActive(value) { calls.push(`active:${value}`); },
    syncViewFromRenderedImage() { calls.push('syncView'); },
    refresh() { calls.push('refresh'); },
  };
  const smart = fakeButton();
  const describe = fakeButton();
  const region = fakeButton();
  const promptInput = { disabled: true, focusCount: 0, focus() { this.focusCount += 1; } };
  const context = {
    console, JSON, Date, Math, Promise, Error, String, Number, Object, Array,
    PSD_REGION_PROTOTYPE_ENABLED: true,
    psdCreateMode: 'smart',
    ensurePsdRegionController: () => controller,
    psdRegionController: controller,
    psdPreviewState: { pan: null },
    psdPreviewSyncFromRenderedImage: () => calls.push('syncMain'),
    psdCreateStage: { classList: { remove() {} } },
    psdCreateRunButton: { disabled: true },
    psdCreateModeSmartButton: smart,
    psdCreateModeDescribeButton: describe,
    psdCreateModeRegionButton: region,
    psdCreatePromptField: { hidden: true },
    psdCreatePromptInput: promptInput,
  };
  const fns = loadFunctions(['psdCreateNormalizeMode', 'setPsdCreateMode'], context);
  fns.setPsdCreateMode('region', false);
  assert.equal(context.psdCreateMode, 'region');
  assert.deepEqual(calls, ['syncView', 'active:true']);
  assert.equal(smart.classes.has('active'), false);
  assert.equal(describe.classes.has('active'), false);
  assert.equal(region.classes.has('active'), true);
  assert.equal(smart.attrs['aria-pressed'], 'false');
  assert.equal(describe.attrs['aria-pressed'], 'false');
  assert.equal(region.attrs['aria-pressed'], 'true');
  assert.equal(context.psdCreatePromptField.hidden, true);
  assert.equal(promptInput.disabled, true);

  fns.setPsdCreateMode('describe', false);
  assert.equal(context.psdCreateMode, 'describe');
  assert.deepEqual(calls.slice(-2), ['active:false', 'syncMain']);
  assert.equal(context.psdCreateRunButton.disabled, false);
  assert.equal(context.psdCreatePromptField.hidden, false);
  assert.equal(promptInput.disabled, false);
  assert.equal(describe.classes.has('active'), true);
  assert.equal(region.classes.has('active'), false);

  fns.setPsdCreateMode('smart', false);
  assert.equal(context.psdCreateMode, 'smart');
  assert.equal(smart.classes.has('active'), true);
  assert.equal(describe.classes.has('active'), false);
  assert.equal(context.psdCreateRunButton.disabled, false);

  fns.setPsdCreateMode('region');
  assert.equal(region.focusCount, 1);
  assert.deepEqual(calls.slice(-2), ['syncView', 'active:true']);
  fns.setPsdCreateMode('smart');
  assert.equal(smart.focusCount, 1);
  assert.deepEqual(calls.slice(-2), ['active:false', 'syncMain']);
  fns.setPsdCreateMode('describe');
  assert.equal(promptInput.focusCount, 1);

  const disabledContext = {
    console, JSON, Date, Math, Promise, Error, String, Number, Object, Array,
    PSD_REGION_PROTOTYPE_ENABLED: false, psdCreateMode: 'smart',
  };
  const disabledFns = loadFunctions(['psdCreateNormalizeMode', 'setPsdCreateMode'], disabledContext);
  assert.equal(disabledFns.setPsdCreateMode('region'), false);
  assert.equal(disabledContext.psdCreateMode, 'smart');
});

test('成功提交只创建一个结果节点，不因测试替身重复计数', async () => {
  const { state, context } = submitContext({ saveFail: false });
  const fns = loadFunctions(SUBMIT_FUNCTIONS, context);
  context.saveCanvas = fns.saveCanvas;
  await fns.submitPsdDecompose();
  assert.equal(state.nodes.filter(node => node.id === 'psd-new').length, 1);
  assert.equal(state.calls.filter(call => call.url === '/api/canvas-psd-tasks').length, 1);
});
