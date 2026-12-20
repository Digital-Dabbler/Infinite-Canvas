// P4-04：用生产提交/保存/确认/轮询函数与全内存替身验证异常路径；不联网、不生成。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const R = require('../static/js/psd-regions.js');

const SOURCE = fs.readFileSync('static/js/smart-canvas.js', 'utf8');
const FUNCTIONS = [
  'saveCanvas', 'submitPsdDecompose', 'psdCreateNormalizeMode',
  'psdCreatePromptForMode', 'psdCreateValidatePrompt',
  'psdCreateNormalizeResolution', 'psdCreateMaxImages', 'psdCreateValidateMaxImages',
  'psdCanCommitCanvasTask', 'mergePsdPendingTask', 'psdRegionErrorText', 'psdCaptureRegionSubmission',
  'rememberPsdRegionReview', 'psdRegionReviewForNode', 'psdRegionReviewHtml',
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
  vm.runInNewContext(names.map(extractFunction).join('\n') + '\n' + names.map(name => `this.${name}=${name};`).join('\n'), context);
  return names.reduce((acc, name) => { acc[name] = context[name]; return acc; }, {});
}
function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}
const clone = value => JSON.parse(JSON.stringify(value));
const tick = async (count = 6) => { for (let i = 0; i < count; i += 1) await Promise.resolve(); };
async function waitFor(predicate, message, timeout = 1000) {
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    if (predicate()) return;
    await new Promise(resolve => setImmediate(resolve));
  }
  throw new Error(message || 'waitFor timeout');
}

function draftRegionState(options = {}) {
  let state = R.createState({ imageWidth: options.width || 1600, imageHeight: options.height || 1000, maxRegions: 1 });
  if (options.rect) {
    state = R.beginDraw(state, { x: options.rect[0], y: options.rect[1] });
    state = R.updateGesture(state, { x: options.rect[2], y: options.rect[3] });
    state = R.commitGesture(state);
    if (options.description !== undefined) state = R.setDescription(state, options.description);
    if (options.format === 'list') state = R.setFormat(state, 'list');
  }
  return state;
}
function regionControllerFor(getState) {
  return { getState: () => getState(), getActiveRegion: () => R.activeRegion(getState()) };
}

function createHarness(options = {}) {
  const taskGate = options.taskGate || deferred();
  const state = {
    events: [], saveCalls: [], fetchCalls: [], toasts: [], polls: [], timers: [],
    undos: 0, closeCount: 0, scheduleSaveCount: 0, uid: {},
  };
  const source = options.reuse
    ? {
        id: 'psd-existing', type: 'smart-psd', psd: options.sourceHasPsd ? { layers: [{ id: 'existing' }] } : null,
        images: [], pendingTasks: clone(options.reusePending || []), pending: (options.reusePending || []).length,
      }
    : { id: 'src', type: 'smart-image-generation', images: [{ url: '/assets/source.png' }] };
  const canvasA = { nodes: [source], connections: [], logs: [], settings: {}, viewport: {}, generationSettingsMemory: {} };
  const canvasB = { nodes: [{ id: 'canvas-b-node', type: 'smart-image-generation', images: [] }], connections: [{ from: 'canvas-b-node', to: 'b2' }], logs: [], settings: {}, viewport: {} };
  const stripTransient = node => {
    const copy = clone(node);
    copy.running = false;
    copy.pending = 0;
    copy.queued = false;
    delete copy.pendingTasks;
    delete copy.submitting;
    delete copy.jimengPending;
    delete copy._runMetaTargetId;
    return copy;
  };
  const context = {
    console, JSON, Date, Math, Promise, Error, String, Number, Object, Array, Boolean, Set, Map, RegExp, encodeURIComponent,
    setTimeout: (fn, ms) => { const id = state.timers.length + 1; state.timers.push({ id, fn, ms, cleared: false }); return id; },
    clearTimeout: id => { const timer = state.timers.find(item => item.id === id); if (timer) timer.cleared = true; },
    canvasId: 'canvas-A', canvas: canvasA, nodes: canvasA.nodes,
    psdResultReviewRecords: new Map(), PSD_RESULT_REVIEW_LIMIT: 24,
    PsdRegions: options.regionApi || R,
    escapeHtml: value => String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
    escapeAttr: value => String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
    canvasEditRev: 7, canvasDirty: false, canvasSyncInFlight: false, saveTimer: null,
    canvasOperationBase: options.missingBaseline ? null : { nodes: clone(canvasA.nodes), connections: [], logs: [] },
    initialSmartSettings: {}, canvasDefaultSmartSettings: null, viewport: { x: 0, y: 0, zoom: 1 },
    canvasGenerationSettingsMemorySnapshot: () => ({}), canvasSharing: { role: options.role || 'editor' },
    PSD_REGION_PROTOTYPE_ENABLED: options.regionEnabled === true,
    psdRegionController: options.regionController || null,
    psdCreateMode: options.mode || 'smart',
    psdCreateSourceNodeId: options.sourceNodeId || source.id,
    psdCreatePromptInput: { value: options.draft ?? '' },
    psdCreateResolutionSelect: { value: options.resolution || '1k' },
    psdCreateMaxImagesMode: options.maxImages ? 'custom' : 'default',
    psdCreateMaxImagesInput: { value: options.maxImages ? String(options.maxImages) : '' },
    setPsdCreateSettingsOpen: open => state.events.push(`settings:${open}`),
    setPsdCreateMode: mode => { context.psdCreateMode = mode; state.events.push(`mode:${mode}`); },
    psdSourceInfo: () => api.sourceInfo,
    toast: message => state.toasts.push(message), tr: key => key,
    trf: (key, vars) => {
      let text = key;
      for (const [name, value] of Object.entries(vars || {})) text = text.split(`{${name}}`).join(String(value));
      return text;
    },
    closePsdCreateModal: () => {
      state.closeCount += 1;
      state.events.push('close');
      context.psdCreateSourceNodeId = '';
    },
    pushUndo: () => { state.undos += 1; state.events.push('undo'); },
    isSmartPsdNode: node => node?.type === 'smart-psd',
    nodeRect: () => ({ x: 0, y: 0, width: 100, height: 100 }),
    nowMs: () => 1000,
    uid: prefix => { state.uid[prefix] = (state.uid[prefix] || 0) + 1; return `${prefix}-${state.uid[prefix]}`; },
    createSmartPsdNodeAt: point => {
      const node = { id: context.uid('psd'), type: 'smart-psd', x: point.x, y: point.y, images: [], psd: null };
      context.nodes.push(node);
      state.events.push(`create:${node.id}`);
      return node;
    },
    connectInputNode: (from, to) => { context.canvas.connections.push({ from, to }); state.events.push(`connect:${from}->${to}`); },
    savePromptDraftForCurrent: () => {}, mediaItemForStorage: item => item, stripImageGenerationMeta: item => item,
    settingsForStorage: item => item, mergeCanvasMediaCatalog: () => {},
    canvasForStorage: () => ({
      nodes: context.nodes.map(stripTransient),
      connections: (context.canvas.connections || []).slice(), settings: {}, viewport: {},
    }),
    loadCanvasOperationBaseline: async () => {
      state.events.push('loadBaseline');
      if (options.missingBaseline) return null;
      return clone(context.canvasOperationBase || { nodes: [], connections: [], logs: [] });
    },
    saveCanvasOperations: async (storage, revAtStart) => {
      state.saveCalls.push(clone(storage));
      state.events.push('save:start');
      if (options.saveGate) await options.saveGate.promise;
      if (options.afterSaveGate) await options.afterSaveGate(api, storage, revAtStart);
      if (options.saveFailure) { state.events.push('save:throw'); throw new Error('save failed'); }
      if (context.canvasEditRev === revAtStart) {
        context.canvasOperationBase = clone(storage);
        state.events.push('save:confirmed');
      } else {
        state.events.push('save:rolledRev');
      }
    },
    render: () => {}, scheduleSave: () => {
      state.scheduleSaveCount += 1;
      context.canvasDirty = true;
      context.canvasEditRev += 1;
      state.events.push('schedule');
    },
    fetch: async (url, init = {}) => {
      const record = { url: String(url), method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : null };
      state.fetchCalls.push(record);
      state.events.push(`fetch:${record.method}:${record.url}`);
      if (record.url !== '/api/canvas-psd-tasks') throw new Error(`unexpected fetch ${record.url}`);
      if (options.taskGate) await taskGate.promise;
      if (options.taskMode === 'http') {
        return { ok: false, status: options.httpStatus || 409, text: async () => options.httpText || 'rejected', json: async () => ({}) };
      }
      if (options.taskMode === 'reject') throw new TypeError('network timeout');
      const payload = typeof options.taskPayload === 'function' ? await options.taskPayload(api, record) : (options.taskPayload || { ok: true, task_id: 'task-1', canvas_bound: true });
      return { ok: true, status: 200, json: async () => payload };
    },
    liveSmartNode: node => context.nodes.find(item => item.id === node.id) || node,
    startPsdTaskPoll: (nodeId, taskId) => { state.polls.push({ nodeId, taskId }); state.events.push(`poll:${nodeId}:${taskId}`); },
    smartPendingTasks: node => Array.isArray(node.pendingTasks) ? node.pendingTasks.filter(task => task && task.taskId) : [],
  };
  const api = {
    context, state, options, source, canvasA, canvasB, taskGate,
    sourceInfo: { url: options.sourceUrl || '/assets/source.png', name: 'source.png' },
    switchToB() {
      context.canvasId = 'canvas-B';
      context.canvas = canvasB;
      context.nodes = canvasB.nodes;
      state.events.push('switchToB');
    },
  };
  const fns = loadFunctions(FUNCTIONS, context);
  context.saveCanvas = fns.saveCanvas;
  api.submit = () => fns.submitPsdDecompose();
  api.fns = fns;
  return api;
}

test('Q18 生产 psdSourceInfo 统一当前选图、裁切、已有源与空 PSD 上游', () => {
  const context = {
    console, JSON, Date, Math, Promise, Error, String, Number, Object, Array, Boolean,
    canvas: { connections: [] }, nodes: [],
    displayMediaUrl: value => typeof value === 'string' ? value : (value?.url || ''),
    mediaKindForItem: () => 'image',
  };
  const names = ['isSmartPsdNode', 'imageForDisplay', 'imageBaseForDisplay', 'localDisplayUrlForMediaItem', 'smartNodeToolbarImageIndex', 'psdSourceInfo'];
  const f = loadFunctions(names, context);
  context.isSmartPsdNode = f.isSmartPsdNode;
  context.isSmartImageNode = node => Boolean(node && ['smart-image-generation', 'smart-upload'].includes(node.type));
  context.imageForDisplay = f.imageForDisplay;
  const first = { name: 'first.png', url: '/assets/first.png' };
  const cropped = { name: 'second-original.png', url: '/assets/second-original.png', crop: { width: 800, height: 600, result: { url: '/assets/second-cropped.png', natural_w: 800, natural_h: 600 } } };
  const imageNode = { id: 'img', type: 'smart-image-generation', images: [first, cropped], activeImageIndex: 1 };
  context.nodes = [imageNode];
  assert.equal(f.psdSourceInfo(imageNode).url, '/assets/second-cropped.png');
  imageNode.activeImageIndex = 0;
  assert.equal(f.psdSourceInfo(imageNode).url, '/assets/first.png');
  imageNode.activeImageIndex = 1;
  assert.equal(f.psdSourceInfo({ id: 'psd-own', type: 'smart-psd', psd: { source: { url: '/assets/existing.png', name: 'existing.png' } } }).url, '/assets/existing.png');
  const emptyPsd = { id: 'psd-empty', type: 'smart-psd', psd: null };
  context.nodes = [imageNode, emptyPsd];
  context.canvas = { connections: [{ from: 'img', to: 'psd-empty' }] };
  assert.equal(f.psdSourceInfo(emptyPsd).url, '/assets/second-cropped.png');
});

test('Q19 普通图片一次点击：先保存确认再单次请求，一撤销/一节点/一入边', async () => {
  const h = createHarness({});
  await h.submit();
  assert.equal(h.state.undos, 1);
  assert.equal(h.state.fetchCalls.length, 1);
  assert.equal(h.state.polls.length, 1);
  const created = h.context.nodes.filter(node => node.type === 'smart-psd');
  assert.equal(created.length, 1);
  assert.equal(created[0].id, 'psd-1');
  assert.deepEqual(h.canvasA.connections, [{ from: 'src', to: 'psd-1' }]);
  const order = h.state.events;
  assert.ok(order.indexOf('save:confirmed') >= 0 && order.indexOf('save:confirmed') < order.indexOf('fetch:POST:/api/canvas-psd-tasks'));
  assert.ok(order.indexOf('fetch:POST:/api/canvas-psd-tasks') < order.indexOf('poll:psd-1:task-1'));
  const payload = h.state.fetchCalls[0].body;
  assert.equal(payload.canvas_id, 'canvas-A');
  assert.equal(payload.node_id, 'psd-1');
  assert.equal(payload.source_url, '/assets/source.png');
  assert.equal(payload.prompt, '');
  assert.equal(payload.log_run.prompt, '');
  assert.equal(payload.resolution, '1k');
  assert.equal('max_images' in payload, false);
  assert.equal('regions' in payload || 'bbox' in payload || 'mask' in payload || 'mode' in payload, false);
  assert.deepEqual(created[0].pendingTasks.map(task => ({ taskId: task.taskId, kind: task.kind, model: task.model, serverManaged: task.serverManaged })), [{ taskId: 'task-1', kind: 'psd', model: 'seedream-v5.5-layer-decomposition', serverManaged: true }]);
});

test('Q19 空闲空 PSD 复用自身、不连线；保存挂起时再次调用不重复创建或提交', async () => {
  const idle = createHarness({ reuse: true, reusePending: [] });
  await idle.submit();
  assert.equal(idle.context.nodes.length, 1);
  assert.equal(idle.context.nodes[0].id, 'psd-existing');
  assert.equal(idle.canvasA.connections.length, 0);
  assert.equal(idle.state.undos, 1);
  assert.equal(idle.state.fetchCalls.length, 1);
  assert.deepEqual(idle.context.nodes[0].pendingTasks.map(task => task.taskId), ['task-1']);

  const gate = deferred();
  const h = createHarness({ saveGate: gate });
  const first = h.submit();
  await waitFor(() => h.state.saveCalls.length === 1, 'save should start');
  const second = h.submit();
  await second;
  assert.equal(h.state.fetchCalls.length, 0);
  assert.equal(h.state.undos, 1);
  assert.equal(h.context.nodes.filter(node => node.type === 'smart-psd').length, 1);
  gate.resolve();
  await first;
  assert.equal(h.state.fetchCalls.length, 1);
  assert.equal(h.state.polls.length, 1);
  assert.equal(h.context.nodes.filter(node => node.type === 'smart-psd').length, 1);
});

test('Q20 保存内部失败/缺基线/确认基线无目标：零 POST、零轮询、清理占位且不自动生成', async () => {
  for (const sample of [
    { name: 'saveFailure', options: { saveFailure: true }, retry: true },
    { name: 'missingBaseline', options: { missingBaseline: true }, retry: true },
    { name: 'targetRemoved', options: { afterSaveGate: (_api, storage) => { storage.nodes = storage.nodes.filter(node => node.id !== 'psd-1'); } }, retry: false },
  ]) {
    const h = createHarness(sample.options);
    await h.submit();
    assert.equal(h.state.fetchCalls.length, 0, sample.name);
    assert.equal(h.state.polls.length, 0, sample.name);
    assert.equal(h.state.undos, 1, sample.name);
    assert.deepEqual(h.context.nodes.map(node => node.id), ['src'], sample.name);
    assert.equal(h.canvasA.connections.length, 0, sample.name);
    if (sample.retry) assert.ok(h.state.timers.some(timer => timer.ms === 800), sample.name);
  }
});

test('Q21 保存中删除来源/改变来源 URL/切回只读均不发 POST', async () => {
  for (const scenario of ['sourceDeleted', 'sourceChanged', 'viewerAtStart', 'roleRevoked']) {
    const gate = scenario === 'viewerAtStart' ? null : deferred();
    const h = createHarness({ saveGate: gate, role: scenario === 'viewerAtStart' ? 'viewer' : 'editor' });
    const pending = h.submit();
    if (gate) {
      await waitFor(() => h.state.saveCalls.length === 1, 'save should start');
      if (scenario === 'sourceDeleted') h.context.nodes = h.context.nodes.filter(node => node.id !== 'src');
      if (scenario === 'sourceChanged') h.sourceInfo.url = '/assets/other.png';
      if (scenario === 'roleRevoked') h.context.canvasSharing.role = 'viewer';
      gate.resolve();
    }
    await pending;
    assert.equal(h.state.fetchCalls.length, 0, scenario);
    assert.equal(h.state.polls.length, 0, scenario);
    assert.ok(h.state.toasts.includes('smart.psd.submitStateChanged'), scenario);
    assert.equal(h.context.nodes.some(node => node.type === 'smart-psd'), false, scenario);
    assert.equal(h.canvasA.connections.length, 0, scenario);
  }
});

test('Q21 保存中切画布/响应迟到时不 POST、不轮询、不改当前 B 保存状态', async () => {
  const saveGate = deferred();
  const h = createHarness({ saveGate });
  const pending = h.submit();
  await waitFor(() => h.state.saveCalls.length === 1, 'save should start');
  h.switchToB();
  const bBefore = { nodes: clone(h.canvasB.nodes), connections: clone(h.canvasB.connections), rev: h.context.canvasEditRev, dirty: h.context.canvasDirty, events: h.state.events.length };
  saveGate.resolve();
  await pending;
  assert.equal(h.state.fetchCalls.length, 0);
  assert.equal(h.state.polls.length, 0);
  assert.deepEqual(h.canvasB.nodes, bBefore.nodes);
  assert.deepEqual(h.canvasB.connections, bBefore.connections);
  assert.equal(h.context.canvasEditRev, bBefore.rev);
  assert.equal(h.context.canvasDirty, bBefore.dirty);
  assert.equal(h.state.events.slice(bBefore.events).includes('schedule'), false);
  assert.ok(h.state.toasts.includes('smart.psd.submitStateChanged'));

  const taskGate = deferred();
  const late = createHarness({ taskGate });
  const latePromise = late.submit();
  await waitFor(() => late.state.fetchCalls.length === 1, 'generation request should start');
  late.switchToB();
  const lateBefore = { nodes: clone(late.canvasB.nodes), connections: clone(late.canvasB.connections), rev: late.context.canvasEditRev, dirty: late.context.canvasDirty, events: late.state.events.length };
  taskGate.resolve();
  await latePromise;
  assert.equal(late.state.fetchCalls.length, 1);
  assert.equal(late.state.polls.length, 0);
  assert.deepEqual(late.canvasB.nodes, lateBefore.nodes);
  assert.deepEqual(late.canvasB.connections, lateBefore.connections);
  assert.equal(late.context.canvasEditRev, lateBefore.rev);
  assert.equal(late.context.canvasDirty, lateBefore.dirty);
  assert.equal(late.state.events.slice(lateBefore.events).includes('schedule'), false);
});

test('Q22 明确 HTTP 409 拒绝回滚本次占位，旧 pending 保留', async () => {
  for (const status of [400, 403, 409, 422]) {
    const h = createHarness({ taskMode: 'http', httpStatus: status, httpText: 'target missing' });
    await h.submit();
    assert.equal(h.state.fetchCalls.length, 1, String(status));
    assert.equal(h.state.polls.length, 0, String(status));
    assert.deepEqual(h.context.nodes.map(node => node.id), ['src'], String(status));
    assert.equal(h.canvasA.connections.length, 0, String(status));
    assert.ok(h.state.toasts.includes('target missing'), String(status));
  }

  const reused = createHarness({ reuse: true, reusePending: [{ taskId: 'old', kind: 'psd', serverManaged: true }], taskMode: 'http', httpStatus: 409, httpText: 'rejected' });
  await reused.submit();
  assert.equal(reused.state.fetchCalls.length, 1);
  assert.equal(reused.state.polls.length, 0);
  assert.deepEqual(reused.context.nodes[0].pendingTasks.map(task => task.taskId), ['old']);
  assert.equal(reused.context.nodes[0].pending, 1);
});

test('Q22 HTTP 5xx/408 等结果不明确按待确认保留，不误判为明确拒绝', async () => {
  for (const status of [408, 425, 429, 500, 502]) {
    const h = createHarness({ taskMode: 'http', httpStatus: status, httpText: 'upstream did not answer' });
    await h.submit();
    assert.equal(h.state.fetchCalls.length, 1, String(status));
    assert.equal(h.state.polls.length, 0, String(status));
    const node = h.context.nodes.find(item => item.id === 'psd-1');
    assert.ok(node, String(status));
    assert.equal(node.submissionUnknown, true, String(status));
    assert.equal(h.canvasA.connections.length, 1, String(status));
  }
});

test('Q22 网络超时/缺 task_id 保留待确认占位，含 task_id 但 ok:false 保留可核对 ID', async () => {
  for (const sample of [
    { name: 'network', options: { taskMode: 'reject' } },
    { name: 'missingId', options: { taskPayload: { ok: true, canvas_bound: true } } },
  ]) {
    const h = createHarness(sample.options);
    await h.submit();
    assert.equal(h.state.fetchCalls.length, 1, sample.name);
    assert.equal(h.state.polls.length, 0, sample.name);
    const node = h.context.nodes.find(item => item.id === 'psd-1');
    assert.ok(node, sample.name);
    assert.equal(node.running, false, sample.name);
    assert.equal(node.submissionUnknown, true, sample.name);
    assert.equal(node.lastRunError, 'smart.psd.submitUnknown', sample.name);
    assert.equal(h.canvasA.connections.length, 1, sample.name);
    assert.ok(h.state.toasts.includes('smart.psd.submitUnknown'), sample.name);
  }

  const conflict = createHarness({ taskPayload: { ok: false, task_id: 'task-z', error: 'unknown' } });
  await conflict.submit();
  assert.equal(conflict.state.polls.length, 0);
  const node = conflict.context.nodes.find(item => item.id === 'psd-1');
  assert.ok(node);
  assert.deepEqual(node.pendingTasks.map(task => ({ id: task.taskId, bindFailed: task.bindFailed, serverManaged: task.serverManaged })), [{ id: 'task-z', bindFailed: true, serverManaged: false }]);
  assert.equal(node.running, false);
});

test('Q22 绑定失败保留追踪但不轮询，复用节点保留旧任务', async () => {
  const h = createHarness({ reuse: true, reusePending: [{ taskId: 'old', kind: 'psd', serverManaged: true }], taskPayload: { ok: true, task_id: 'task-bind', canvas_bound: false } });
  await h.submit();
  assert.equal(h.state.fetchCalls.length, 1);
  assert.equal(h.state.polls.length, 0);
  const node = h.context.nodes[0];
  assert.deepEqual(node.pendingTasks.map(task => ({ id: task.taskId, serverManaged: task.serverManaged, bindFailed: task.bindFailed })), [
    { id: 'old', serverManaged: true, bindFailed: undefined },
    { id: 'task-bind', serverManaged: false, bindFailed: true },
  ]);
  assert.equal(node.pending, 2);
  assert.equal(node.running, false);
});

test('Q22/Q23 轮询失败只移除本任务；最后一项才标记失败；节点已删不写回', async () => {
  async function pollScenario(pendingIds, nodeExists = true) {
    const calls = { render: 0, save: 0, toast: [], failed: [] };
    const node = { id: 'node-1', type: 'smart-psd', pendingTasks: pendingIds.map(taskId => ({ taskId, serverManaged: true })), pending: pendingIds.length, running: true };
    const context = {
      console, JSON, Date, Math, Promise, Error, String, Number, Object, Array,
      toast: message => calls.toast.push(String(message)), tr: key => key,
      render: () => { calls.render += 1; }, scheduleSave: () => { calls.save += 1; },
      psdTaskUrl: id => `/api/canvas-psd-tasks/${id}`,
      pollSmartCanvasTask: async () => { throw new Error('poll failed'); },
      markSmartNodeFailedIfIdle: n => { calls.failed.push(n.id); n.running = false; return true; },
      smartPendingTasks: n => Array.isArray(n.pendingTasks) ? n.pendingTasks.filter(task => task && task.taskId) : [],
      nodes: nodeExists ? [node] : [],
    };
    const f = loadFunctions(['startPsdTaskPoll'], context);
    await f.startPsdTaskPoll('node-1', 'task-fail');
    return { node, calls };
  }
  const others = await pollScenario(['task-fail', 'other']);
  assert.deepEqual(others.node.pendingTasks.map(task => task.taskId), ['other']);
  assert.equal(others.node.pending, 1);
  assert.equal(others.node.running, true);
  assert.equal(others.calls.failed.length, 0);
  assert.equal(others.calls.toast.length, 1);

  const last = await pollScenario(['task-fail']);
  assert.equal(last.node.pending, 0);
  assert.equal('pendingTasks' in last.node, false);
  assert.deepEqual(last.calls.failed, ['node-1']);
  const missing = await pollScenario(['task-fail', 'other'], false);
  assert.deepEqual(missing.calls, { render: 0, save: 0, toast: [], failed: [] });
});

test('Q23 成功按 taskId 合并；失败不清并行 pending，也不删仍有并行任务的占位', async () => {
  const success = createHarness({ reuse: true, reusePending: [{ taskId: 'old', kind: 'psd', serverManaged: true }] });
  await success.submit();
  assert.deepEqual(success.context.nodes[0].pendingTasks.map(task => task.taskId), ['old', 'task-1']);
  assert.equal(success.context.nodes[0].pending, 2);

  const saveGate = deferred();
  const saveFail = createHarness({ saveGate, saveFailure: true });
  const saveFailPromise = saveFail.submit();
  await waitFor(() => saveFail.state.saveCalls.length === 1, 'save should start');
  const created = saveFail.context.nodes.find(node => node.id === 'psd-1');
  created.pendingTasks = [{ taskId: 'concurrent', kind: 'psd', serverManaged: true }];
  created.pending = 1;
  saveGate.resolve();
  await saveFailPromise;
  assert.equal(saveFail.state.fetchCalls.length, 0);
  assert.equal(saveFail.state.polls.length, 0);
  assert.ok(saveFail.context.nodes.some(node => node.id === 'psd-1'));
  assert.deepEqual(saveFail.context.nodes.find(node => node.id === 'psd-1').pendingTasks.map(task => task.taskId), ['concurrent']);
  assert.equal(saveFail.canvasA.connections.length, 1);

  const timeoutGate = deferred();
  const timeout = createHarness({ saveGate: timeoutGate, taskMode: 'reject' });
  const timeoutPromise = timeout.submit();
  await waitFor(() => timeout.state.saveCalls.length === 1, 'save should start');
  const timeoutNode = timeout.context.nodes.find(node => node.id === 'psd-1');
  timeoutNode.pendingTasks = [{ taskId: 'concurrent', kind: 'psd', serverManaged: true }];
  timeoutNode.pending = 1;
  timeoutGate.resolve();
  await timeoutPromise;
  const kept = timeout.context.nodes.find(node => node.id === 'psd-1');
  assert.deepEqual(kept.pendingTasks.map(task => task.taskId), ['concurrent']);
  assert.equal(kept.pending, 1);
  assert.equal(kept.submissionUnknown, true);
  assert.equal(timeout.canvasA.connections.length, 1);

  const reuseGate = deferred();
  const reused = createHarness({ reuse: true, reusePending: [{ taskId: 'old', kind: 'psd', serverManaged: true }], saveGate: reuseGate, taskMode: 'reject' });
  const reusePromise = reused.submit();
  await waitFor(() => reused.state.saveCalls.length === 1, 'save should start');
  const reusedNode = reused.context.nodes[0];
  reusedNode.pendingTasks.push({ taskId: 'concurrent', kind: 'psd', serverManaged: true });
  reusedNode.pending = 2;
  reuseGate.resolve();
  await reusePromise;
  assert.deepEqual(reusedNode.pendingTasks.map(task => task.taskId), ['old', 'concurrent']);
  assert.equal(reusedNode.pending, 2);
  assert.equal(reusedNode.submissionUnknown, true);
});

test('Q15/P4-05 R1 空描述经生产提交只发一条 A 组位置说明与一次请求', async () => {
  const state = draftRegionState({ rect: [200, 220, 440, 420] });
  const h = createHarness({ regionEnabled: true, regionApi: R, regionController: regionControllerFor(() => state), mode: 'region' });
  await h.submit();
  const expected = R.composePrompt({ state, text: '' }).prompt;
  assert.equal(h.state.fetchCalls.length, 1);
  assert.equal(h.state.polls.length, 1);
  assert.equal(h.state.undos, 1);
  const payload = h.state.fetchCalls[0].body;
  assert.equal(payload.prompt, expected);
  assert.equal(payload.log_run.prompt, expected);
  assert.ok(payload.prompt.includes('横向 12.5%–27.5%、纵向 22%–42%'));
  assert.equal(payload.prompt.includes('鲤鱼'), false);
  assert.equal('regions' in payload || 'bbox' in payload || 'mask' in payload || 'mode' in payload, false);
  assert.equal(h.context.nodes.filter(node => node.type === 'smart-psd').length, 1);
});

test('Q15/P4-05 R4 自由描述保留原文；清单四项合为一条说明，仍只提交一次', async () => {
  const freeState = draftRegionState({ rect: [200, 220, 680, 620], description: '仅提取粉色福娃，保留原位，补全背景；不要解释文字。' });
  const free = createHarness({ regionEnabled: true, regionApi: R, regionController: regionControllerFor(() => freeState), mode: 'region' });
  await free.submit();
  const freePayload = free.state.fetchCalls[0].body;
  assert.equal(freePayload.prompt, '仅选择横向 12.5%–42.5%、纵向 22%–62% 内的对象，排除外侧同类。仅提取粉色福娃，保留原位，补全背景；不要解释文字。');
  assert.equal(freePayload.log_run.prompt, freePayload.prompt);
  assert.equal(free.state.fetchCalls.length, 1);

  const listState = draftRegionState({ rect: [200, 220, 680, 620], description: '鲤鱼\nK\n仙鹤\n福娃', format: 'list' });
  const list = createHarness({ regionEnabled: true, regionApi: R, regionController: regionControllerFor(() => listState), mode: 'region', maxImages: 5 });
  await list.submit();
  assert.equal(list.state.fetchCalls.length, 1);
  const listPayload = list.state.fetchCalls[0].body;
  assert.ok(listPayload.prompt.includes('将鲤鱼、K、仙鹤、福娃分别拆为4个独立透明图层'));
  assert.equal(listPayload.max_images, 5);
  assert.equal(listPayload.log_run.settings.max_images, 5);
  assert.equal(listPayload.log_run.settings.resolution, '1k');
  assert.equal(list.state.polls.length, 1);
});

test('Q16/Q17/P4-05 失效/超长/空框/上限不足不关闭弹窗、不保存、不生成；默认不猜张数', async () => {
  const cases = [
    { name: 'empty', state: draftRegionState({}), expectedKey: 'smart.psd.region.required' },
    { name: 'tooLong', state: draftRegionState({ rect: [200, 220, 440, 420], description: 'x'.repeat(2000) }), expectedKey: 'smart.psd.region.promptTooLong' },
    { name: 'maxShort', state: draftRegionState({ rect: [200, 220, 680, 620], description: '鲤鱼\nK\n仙鹤\n福娃', format: 'list' }), maxImages: 4, expectedKey: 'smart.psd.region.maxImagesShort' },
  ];
  for (const sample of cases) {
    const h = createHarness({ regionEnabled: true, regionApi: R, regionController: regionControllerFor(() => sample.state), mode: 'region', maxImages: sample.maxImages });
    await h.submit();
    assert.equal(h.state.fetchCalls.length, 0, sample.name);
    assert.equal(h.state.saveCalls.length, 0, sample.name);
    assert.equal(h.state.undos, 0, sample.name);
    assert.equal(h.state.closeCount, 0, sample.name);
    assert.deepEqual(h.context.nodes.map(node => node.id), ['src'], sample.name);
    assert.ok(h.state.toasts.some(message => message.includes(sample.expectedKey) || message.startsWith('smart.psd.region.')), `${sample.name}: ${JSON.stringify(h.state.toasts)}`);
  }

  const listState = draftRegionState({ rect: [200, 220, 680, 620], description: '鲤鱼\nK\n仙鹤\n福娃', format: 'list' });
  const defaultMax = createHarness({ regionEnabled: true, regionApi: R, regionController: regionControllerFor(() => listState), mode: 'region' });
  await defaultMax.submit();
  assert.equal(defaultMax.state.fetchCalls.length, 1);
  assert.equal('max_images' in defaultMax.state.fetchCalls[0].body, false);
});

test('P4-05 无控制器时不退回智能模式；保存悬起时区域草稿改动不影响已捕获提交', async () => {
  const missing = createHarness({ regionEnabled: true, regionApi: R, regionController: null, mode: 'region' });
  await missing.submit();
  assert.equal(missing.state.fetchCalls.length, 0);
  assert.equal(missing.state.saveCalls.length, 0);
  assert.equal(missing.state.undos, 0);
  assert.deepEqual(missing.state.toasts, ['smart.psd.region.required']);

  let state = draftRegionState({ rect: [200, 220, 440, 420], description: '提交时的原始描述' });
  const gate = deferred();
  const h = createHarness({ saveGate: gate, regionEnabled: true, regionApi: R, regionController: regionControllerFor(() => state), mode: 'region' });
  const pending = h.submit();
  await waitFor(() => h.state.saveCalls.length === 1, 'save should start');
  state = R.setDescription(state, '保存期间后来改写');
  state = R.armRedraw(state);
  state = R.beginDraw(state, { x: 800, y: 500 });
  state = R.updateGesture(state, { x: 1200, y: 900 });
  state = R.commitGesture(state);
  gate.resolve();
  await pending;
  assert.equal(h.state.fetchCalls.length, 1);
  const prompt = h.state.fetchCalls[0].body.prompt;
  assert.ok(prompt.endsWith('提交时的原始描述'));
  assert.equal(prompt.includes('后来改写'), false);
  assert.ok(prompt.includes('横向 12.5%–27.5%、纵向 22%–42%'));
});

test('Q22/P4-05 框选提交网络结果未知时保留待确认占位且不重发', async () => {
  const state = draftRegionState({ rect: [200, 220, 440, 420], description: '只提取左侧主体' });
  const h = createHarness({ regionEnabled: true, regionApi: R, regionController: regionControllerFor(() => state), mode: 'region', taskMode: 'reject' });
  await h.submit();
  assert.equal(h.state.fetchCalls.length, 1);
  assert.equal(h.state.polls.length, 0);
  const node = h.context.nodes.find(item => item.id === 'psd-1');
  assert.ok(node);
  assert.equal(node.submissionUnknown, true);
  assert.equal(node.running, false);
  assert.equal(node.lastRunError, 'smart.psd.submitUnknown');
  assert.equal(h.canvasA.connections.length, 1);
});

test('Q29 三模式 × 四档分辨率 × 默认/2/5/100 上限：无额外字段、单请求、单撤销、提示与日志一致', async () => {
  const regionState = draftRegionState({ rect: [200, 220, 440, 420], description: '只提取左侧主体' });
  const modes = [
    { mode: 'smart', draft: '未提交的智能草稿', expected: '' },
    { mode: 'describe', draft: '  分开主体与背景  ', expected: '分开主体与背景' },
    { mode: 'region', state: regionState, expected: R.composePrompt({ state: regionState, text: '只提取左侧主体' }).prompt },
  ];
  const resolutions = ['auto', '1k', '1.5k', '2k'];
  const limits = [undefined, 2, 5, 100];
  let count = 0;
  for (const sample of modes) {
    for (const resolution of resolutions) {
      for (const maxImages of limits) {
        const options = { mode: sample.mode, draft: sample.draft || '', resolution, maxImages };
        if (sample.mode === 'region') Object.assign(options, { regionEnabled: true, regionApi: R, regionController: regionControllerFor(() => sample.state) });
        const h = createHarness(options);
        await h.submit();
        assert.equal(h.state.fetchCalls.length, 1, `${sample.mode}/${resolution}/${maxImages}`);
        assert.equal(h.state.undos, 1);
        assert.equal(h.state.polls.length, 1);
        const body = h.state.fetchCalls[0].body;
        assert.equal(body.resolution, resolution);
        assert.equal(body.prompt, sample.expected);
        assert.equal(body.log_run.prompt, sample.expected);
        assert.equal(body.canvas_id, 'canvas-A');
        assert.equal(body.source_url, '/assets/source.png');
        assert.equal(body.log_run.nodeType, 'smart-psd');
        assert.deepEqual(Array.from(body.log_run.refs), []);
        const expectedKeys = ['batch_id', 'batch_index', 'canvas_id', 'log_run', 'log_started_at', 'node_id', 'prompt', 'resolution', 'source_url'];
        if (maxImages !== undefined) expectedKeys.push('max_images');
        assert.deepEqual(Object.keys(body).sort(), expectedKeys.sort());
        if (maxImages === undefined) {
          assert.equal('max_images' in body.log_run.settings, false);
        } else {
          assert.equal(body.max_images, maxImages);
          assert.equal(body.log_run.settings.max_images, maxImages);
        }
        assert.equal(body.log_run.settings.resolution, resolution);
        count += 1;
      }
    }
  }
  assert.equal(count, 48);
});

test('Q29 估价规格仅随分辨率变化，不按框数/目标数/最大张数乘算', () => {
  for (const resolution of ['auto', '1k', '1.5k', '2k']) {
    const context = { console, JSON, Date, Math, Promise, Error, String, Number, Object, Array, psdCreateResolutionSelect: { value: resolution } };
    const f = loadFunctions(['psdCreateNormalizeResolution', 'psdCreatePriceSpec'], context);
    const spec = f.psdCreatePriceSpec();
    assert.deepEqual({ ...spec }, { kind: 'model', id: 'seedream-v5.5/layer-decomposition', quantity: '', res: resolution, multiplier: 1 });
  }
});

test('Q24 输出包围盒换算：1295×810 的 A 图层回到 1600×1000 原图坐标', () => {
  const mapped = R.mapOutputLayerToSource({ x: 163, y: 155, width: 208, height: 207 }, { width: 1295, height: 810 }, { width: 1600, height: 1000 });
  assert.ok(mapped);
  assert.ok(near(mapped.rect[0], 201.39, 0.05));
  assert.ok(near(mapped.rect[1], 191.36, 0.05));
  assert.ok(near(mapped.rect[2], 458.38, 0.05));
  assert.ok(near(mapped.rect[3], 446.91, 0.05));
  assert.ok(near(mapped.center.x, 329.88, 0.05));
  assert.ok(near(mapped.center.y, 319.14, 0.05));
  assert.equal(mapped.fullCanvas, false);
  assert.equal(R.mapOutputLayerToSource({ x: 0, y: 0, width: 1295, height: 810 }, { width: 1295, height: 810 }, { width: 1600, height: 1000 }).fullCanvas, true);
  assert.equal(R.mapOutputLayerToSource({ x: 10, y: 10, width: 0, height: 20 }, { width: 100, height: 100 }, { width: 200, height: 200 }), null);
  assert.equal(R.mapOutputLayerToSource({ x: 10, y: 10, width: 20, height: 20 }, null, { width: 200, height: 200 }), null);
});

function near(actual, expected, tolerance) {
  return Math.abs(Number(actual) - expected) <= tolerance;
}

test('Q24 位置只作非破坏候选：命中/一框多目标/名称误导/框外多余层/整幅兜底/缺尺寸', () => {
  const sourceSize = { width: 1600, height: 1000 };
  const region = { rect: [200, 220, 440, 420], imageWidth: 1600, imageHeight: 1000 };
  const base = { id: 'base', name: '背景', isBase: true, x: 0, y: 0, width: 1600, height: 1000 };
  const aPsd = {
    size: sourceSize,
    layers: [base, { id: 'l1', name: '左侧鲤鱼', x: 201, y: 191, width: 257, height: 255 }],
  };
  const before = JSON.stringify({ psd: aPsd, region });
  const a = R.reviewPsdResult(aPsd, region);
  assert.equal(a.state, 'candidates');
  assert.equal(a.insideCount, 1);
  assert.equal(a.outsideCount, 0);
  assert.equal(a.foregroundCount, 1);
  assert.equal(a.candidates[0].id, 'l1');
  assert.equal(JSON.stringify({ psd: aPsd, region }), before);

  const four = {
    size: sourceSize,
    layers: [base,
      { id: 't1', x: 220, y: 240, width: 200, height: 160 },
      { id: 't2', x: 460, y: 240, width: 200, height: 160 },
      { id: 't3', x: 220, y: 440, width: 200, height: 160 },
      { id: 't4', x: 460, y: 440, width: 200, height: 160 },
    ],
  };
  const multi = R.reviewPsdResult(four, { rect: [200, 220, 680, 620], imageWidth: 1600, imageHeight: 1000 });
  assert.equal(multi.state, 'candidates');
  assert.equal(multi.insideCount, 4);
  assert.equal(multi.foregroundCount, 4);

  const misleadingName = R.reviewPsdResult({
    size: sourceSize,
    layers: [base, { id: 'x', name: '左侧鲤鱼', x: 1100, y: 240, width: 200, height: 160 }],
  }, region);
  assert.equal(misleadingName.state, 'mixed');
  assert.equal(misleadingName.insideCount, 0);
  assert.equal(misleadingName.outsideCount, 1);

  const mixed = R.reviewPsdResult({
    size: sourceSize,
    layers: [base, { id: 'in', x: 220, y: 240, width: 200, height: 160 }, { id: 'out', x: 1100, y: 240, width: 200, height: 160 }],
  }, region);
  assert.equal(mixed.state, 'mixed');
  assert.deepEqual(Array.from(mixed.outsideLayerIds), ['out']);
  assert.equal(mixed.insideCount, 1);

  const fullTransparent = R.reviewPsdResult({
    size: { width: 1295, height: 810 },
    layers: [{ id: 'base', isBase: true, x: 0, y: 0, width: 1295, height: 810 }, { id: 'ghost', x: 0, y: 0, width: 1295, height: 810 }],
  }, region);
  assert.equal(fullTransparent.state, 'unverified');
  assert.equal(fullTransparent.unverifiedCount, 1);

  const missingWidth = R.reviewPsdResult({ size: sourceSize, layers: [base, { id: 'bad', x: 220, y: 240, height: 160 }] }, region);
  assert.equal(missingWidth.state, 'unverified');
  const missingCanvas = R.reviewPsdResult({ layers: [base, { id: 'l1', x: 220, y: 240, width: 200, height: 160 }] }, region);
  assert.equal(missingCanvas.reason, 'missingOutputSize');
  const baseOnly = R.reviewPsdResult({ size: sourceSize, layers: [base] }, region);
  assert.equal(baseOnly.state, 'unverified');
  assert.equal(baseOnly.reason, 'noForeground');
});

test('Q24/Q25 P4-06 提交记录只留几何；首次结果提示只读缓存，旧结果/无上下文/切画布不显示提示', async () => {
  const state = draftRegionState({ rect: [200, 220, 440, 420], description: '只提取左侧主体，不要外传这段描述' });
  const h = createHarness({ regionEnabled: true, regionApi: R, regionController: regionControllerFor(() => state), mode: 'region' });
  await h.submit();
  const records = h.context.psdResultReviewRecords;
  assert.equal(records.size, 1);
  const record = records.get('task-1');
  assert.equal(record.canvasId, 'canvas-A');
  assert.equal(record.nodeId, 'psd-1');
  assert.equal('description' in record.region, false);
  assert.equal(JSON.stringify(record).includes('不要外传这段描述'), false);
  assert.deepEqual(Array.from(record.region.rect), [200, 220, 440, 420]);
  assert.equal(record.region.imageWidth, 1600);
  assert.equal(record.region.imageHeight, 1000);

  const node = h.context.nodes.find(item => item.id === 'psd-1');
  node.psd = {
    taskId: 'task-1', size: { width: 1295, height: 810 },
    layers: [
      { id: 'base', isBase: true, x: 0, y: 0, width: 1295, height: 810, name: '背景' },
      { id: 'l1', x: 163, y: 155, width: 208, height: 207, name: '未命名层' },
    ],
  };
  const html = h.fns.psdRegionReviewHtml(node);
  assert.ok(html.includes('data-psd-review-state="candidates"'));
  assert.ok(html.includes('smart.psd.reviewCandidates'));
  assert.equal(record.region, null);
  assert.ok(record.review);
  node.psd.layers[1].x = 1100;
  assert.equal(h.fns.psdRegionReviewHtml(node), html);
  assert.equal(node.psd.layers.length, 2);

  const old = { id: 'old', psd: { taskId: 'legacy-task', layers: [{ id: 'b', isBase: true }, { id: 'x', x: 200, y: 220, width: 100, height: 100 }], size: { width: 1600, height: 1000 } } };
  assert.equal(h.fns.psdRegionReviewHtml(old), '');
  h.context.canvasId = 'canvas-B';
  assert.equal(h.fns.psdRegionReviewHtml(node), '');
  h.context.canvasId = 'canvas-A';
  assert.match(SOURCE, /\$\{psdNodeToolsHtml\(node\)\}\s*\$\{psdRegionReviewHtml\(node\)\}/);
  assert.match(SOURCE, /psdResultReviewRecords\.clear\(\)/);
});

test('Q24 P4-06 多目标混合/缺尺寸提示文案仍明确请用户在图层面板核对，不宣称提取成功', async () => {
  const h = createHarness({});
  h.fns.rememberPsdRegionReview('task-mixed', 'canvas-A', 'n1', { rect: [200, 220, 440, 420], imageWidth: 1600, imageHeight: 1000 });
  h.context.nodes.push({ id: 'n1', type: 'smart-psd' });
  const node = h.context.nodes.find(item => item.id === 'n1');
  node.psd = { taskId: 'task-mixed', size: { width: 1600, height: 1000 }, layers: [{ id: 'base', isBase: true, x: 0, y: 0, width: 1600, height: 1000 }, { id: 'in', x: 220, y: 240, width: 200, height: 160 }, { id: 'out', x: 1100, y: 240, width: 200, height: 160 }] };
  const mixedHtml = h.fns.psdRegionReviewHtml(node);
  assert.ok(mixedHtml.includes('data-psd-review-state="mixed"'));
  assert.ok(mixedHtml.includes('smart.psd.reviewMixed'));
  h.fns.rememberPsdRegionReview('task-bad', 'canvas-A', 'n1', { rect: [200, 220, 440, 420], imageWidth: 1600, imageHeight: 1000 });
  node.psd = { taskId: 'task-bad', size: { width: 1600, height: 1000 }, layers: [{ id: 'base', isBase: true, x: 0, y: 0, width: 1600, height: 1000 }, { id: 'bad', x: 10 }] };
  const badHtml = h.fns.psdRegionReviewHtml(node);
  assert.ok(badHtml.includes('data-psd-review-state="unverified"'));
  assert.ok(badHtml.includes('smart.psd.reviewUnverified'));
});

test('Q24/Q25 P4-06 节点卡片仅插入提示 DOM，旧结果与用户图层操作保持原结构', () => {
  const context = {
    console, JSON, Date, Math, Promise, Error, String, Number, Object, Array, Boolean, Set, Map, RegExp,
    canvasId: 'canvas-A', psdResultReviewRecords: new Map(), PSD_RESULT_REVIEW_LIMIT: 24,
    PsdRegions: R, psdDrawerNodeId: '', psdMergeTimers: new Map(),
    schedulePsdMergeSync: () => {},
    psdNodeTitleHtml: node => `<title>${node.id}</title>`,
    psdNodeToolsHtml: () => '<tools></tools>',
    psdStackHtml: () => '<stack></stack>',
    psdSelectionHtml: () => '',
    psdSelToolsHtml: () => '',
    psdDrawerHtml: () => '<drawer></drawer>',
    psdCardBarHtml: () => '<bar></bar>',
    escapeHtml: value => String(value ?? ''), escapeAttr: value => String(value ?? ''),
    tr: key => key,
    trf: (key, vars) => Object.entries(vars || {}).reduce((text, [name, value]) => text.split(`{${name}}`).join(String(value)), key),
  };
  const f = loadFunctions(['rememberPsdRegionReview', 'psdRegionReviewForNode', 'psdRegionReviewHtml', 'smartPsdBodyHtml'], context);
  context.rememberPsdRegionReview = f.rememberPsdRegionReview;
  const oldNode = { id: 'old', psd: { taskId: 'old-task', mergedFile: { url: '/assets/merged.png' }, layers: [{ id: 'base', isBase: true }], size: { width: 100, height: 100 } } };
  const oldHtml = f.smartPsdBodyHtml(oldNode, { width: 560, height: 380 });
  assert.ok(oldHtml.includes('<stack></stack>'));
  assert.equal(oldHtml.includes('psd-review-hint'), false);

  f.rememberPsdRegionReview('new-task', 'canvas-A', 'new', { rect: [200, 220, 440, 420], imageWidth: 1600, imageHeight: 1000 });
  const node = {
    id: 'new',
    psd: {
      taskId: 'new-task', mergedFile: { url: '/assets/merged.png' }, size: { width: 1600, height: 1000 },
      layers: [{ id: 'base', isBase: true, x: 0, y: 0, width: 1600, height: 1000 }, { id: 'l1', x: 220, y: 240, width: 200, height: 160 }],
    },
  };
  const before = JSON.stringify(node);
  const html = f.smartPsdBodyHtml(node, { width: 560, height: 380 });
  assert.ok(html.includes('psd-review-hint'));
  assert.ok(html.includes('data-psd-review-state="candidates"'));
  assert.ok(html.indexOf('psd-review-hint') < html.indexOf('<stack></stack>'));
  assert.equal(html.includes('<drawer></drawer>'), false);
  assert.equal(JSON.stringify(node), before);
});
