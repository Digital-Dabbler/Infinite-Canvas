// -*- coding: utf-8 -*-
// 图层拆分发起面板的离线测试：直接执行生产函数段，不启动画布、不联网、不生成。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const SOURCE = fs.readFileSync('static/js/smart-canvas.js', 'utf8');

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

function submitContext() {
  const state = { calls: [], timers: [], toasts: [], nodes: [], connections: [], polls: [] };
  const source = { id: 'src', images: [{ url: '/assets/source.png' }] };
  state.nodes.push(source);
  state.canvas = { nodes: state.nodes, connections: state.connections, settings: {} };
  const context = {
    console, JSON, Date, Math, Promise, Error, String, Number, Object, Array, encodeURIComponent,
    setTimeout: (fn, ms) => { state.timers.push({ fn, ms }); return 1; }, clearTimeout: () => {},
    canvasId: 'canvas-A', canvas: state.canvas, nodes: state.nodes,
    canvasEditRev: 7, canvasOperationBase: { nodes: [] }, canvasDirty: false, canvasSyncInFlight: false,
    saveTimer: null, initialSmartSettings: {}, canvasDefaultSmartSettings: null,
    viewport: { x: 0, y: 0, zoom: 1 }, canvasGenerationSettingsMemorySnapshot: () => ({}),
    canvasSharing: { role: 'editor' },
    psdCreateSourceNodeId: 'src', psdCreatePromptInput: { value: '' }, psdCreateResolutionSelect: { value: 'auto' },
    psdSourceInfo: () => ({ url: '/assets/source.png' }),
    toast: message => state.toasts.push(message), tr: key => key, closePsdCreateModal: () => {}, pushUndo: () => {},
    isSmartPsdNode: node => node.type === 'smart-psd', nodeRect: () => ({ x: 0, y: 0, width: 100, height: 100 }),
    nowMs: () => 1000,
    createSmartPsdNodeAt: point => {
      const node = { id: 'psd-new', type: 'smart-psd', x: point.x, y: point.y, images: [], psd: null };
      state.nodes.push(node); state.canvas.nodes.push(node); return node;
    },
    connectInputNode: (a, b) => state.connections.push({ a, b }),
    savePromptDraftForCurrent: () => {}, mediaItemForStorage: x => x, stripImageGenerationMeta: x => x,
    settingsForStorage: x => x, mergeCanvasMediaCatalog: () => {},
    canvasForStorage: () => ({ nodes: state.nodes, connections: state.connections, settings: {}, viewport: {} }),
    loadCanvasOperationBaseline: async () => ({ nodes: [] }),
    saveCanvasOperations: async () => { throw new Error('internal operation save failed'); },
    uid: prefix => `${prefix}-1`, render: () => {}, scheduleSave: () => {},
    fetch: async (url, options) => {
      state.calls.push({ url, body: options?.body ? JSON.parse(options.body) : null });
      return { ok: true, json: async () => ({ ok: true, task_id: 'task-1', canvas_bound: true }) };
    },
    liveSmartNode: node => state.nodes.find(item => item.id === node.id) || node,
    startPsdTaskPoll: (nodeId, taskId) => state.polls.push({ nodeId, taskId }),
    smartPendingTasks: node => Array.isArray(node.pendingTasks) ? node.pendingTasks : [],
  };
  return { state, context };
}

test('saveCanvas 内部失败后 submitPsdDecompose 不发起生成 POST', async () => {
  const { state, context } = submitContext();
  const fns = loadFunctions(['saveCanvas', 'submitPsdDecompose'], context);
  context.saveCanvas = fns.saveCanvas;
  await fns.submitPsdDecompose();
  const generation = state.calls.filter(call => call.url === '/api/canvas-psd-tasks');
  assert.equal(generation.length, 0);
  assert.equal(state.polls.length, 0);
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
