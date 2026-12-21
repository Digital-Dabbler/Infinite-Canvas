/*
 * 识别文字面板的渲染逻辑测试。
 * 直接从 static/js/smart-canvas.js 抽取真实函数体，在 vm 沙箱里跑，不复制实现。
 * 覆盖：空态隐藏、条数文案、文本转义、位置未确认标记、复制按钮索引。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const SOURCE = fs.readFileSync(path.join(ROOT, 'static', 'js', 'smart-canvas.js'), 'utf8');

function extractPanelSource() {
    const start = SOURCE.indexOf('function psdTextEntries(node){');
    const end = SOURCE.indexOf('function renderPsdEditor(){');
    assert.ok(start > 0, 'psdTextEntries 未找到');
    assert.ok(end > start, 'renderPsdEditor 未找到');
    return SOURCE.slice(start, end);
}

function makeSandbox() {
    const elements = {
        panel: { hidden: false },
        list: { innerHTML: '' },
        count: { textContent: '' },
    };
    const sandbox = {
        elements,
        psdTextPanelEl: elements.panel,
        psdTextListEl: elements.list,
        psdTextCountEl: elements.count,
        escapeHtml: value => String(value ?? '')
            .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;').replace(/'/g, '&#39;'),
        escapeAttr: value => String(value ?? '')
            .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;'),
        tr: key => ({ 'smart.psd.textCopy': '复制文字', 'smart.psd.textNoPosition': '位置未确认' }[key] || key),
        trf: (key, params) => `${params.n} 条`,
    };
    vm.createContext(sandbox);
    vm.runInContext(extractPanelSource(), sandbox, { filename: 'smart-canvas-panel.js' });
    return sandbox;
}

function nodeWith(entries) {
    return { psd: entries === null ? {} : { textRecognition: { version: 1, entries } } };
}

test('没有识别结果时整块面板隐藏且列表清空', () => {
    const box = makeSandbox();
    box.renderPsdTextPanel(nodeWith([]));
    assert.equal(box.elements.panel.hidden, true);
    assert.equal(box.elements.list.innerHTML, '');
    assert.equal(box.elements.count.textContent, '');
});

test('旧节点缺少 textRecognition 字段时同样隐藏', () => {
    const box = makeSandbox();
    box.renderPsdTextPanel(nodeWith(null));
    assert.equal(box.elements.panel.hidden, true);
    assert.equal(box.elements.list.innerHTML, '');
});

test('有结果时展开并显示条数', () => {
    const box = makeSandbox();
    box.renderPsdTextPanel(nodeWith([
        { id: 'text-1', text: 'JACKPOT', box: [1, 2, 3, 4], space: 'output_pixels' },
        { id: 'text-2', text: 'SECOND', box: null, space: 'unknown' },
    ]));
    assert.equal(box.elements.panel.hidden, false);
    assert.equal(box.elements.count.textContent, '2 条');
    assert.equal((box.elements.list.innerHTML.match(/psd-text-row/g) || []).length, 2);
    assert.ok(box.elements.list.innerHTML.includes('JACKPOT'));
});

test('文本按 HTML 转义，注入标签不会变成节点', () => {
    const box = makeSandbox();
    box.renderPsdTextPanel(nodeWith([{ id: 'text-1', text: '<img src=x onerror=alert(1)>', box: null }]));
    assert.ok(!box.elements.list.innerHTML.includes('<img src=x'));
    assert.ok(box.elements.list.innerHTML.includes('&lt;img'));
});

test('只有位置缺失的条目才带标记', () => {
    const box = makeSandbox();
    box.renderPsdTextPanel(nodeWith([
        { id: 'text-1', text: '已定位', box: [0, 0, 10, 10] },
        { id: 'text-2', text: '未定位', box: null },
    ]));
    const badges = box.elements.list.innerHTML.match(/psd-text-badge/g) || [];
    assert.equal(badges.length, 1);
});

test('空文本或非对象条目被过滤，不产生空行', () => {
    const box = makeSandbox();
    box.renderPsdTextPanel(nodeWith([
        { id: 'text-1', text: '' },
        null,
        { id: 'text-3', text: 'KEEP', box: null },
    ]));
    assert.equal(box.elements.count.textContent, '1 条');
    assert.equal((box.elements.list.innerHTML.match(/psd-text-row/g) || []).length, 1);
});

test('复制按钮带递增索引，便于回查条目', () => {
    const box = makeSandbox();
    box.renderPsdTextPanel(nodeWith([
        { id: 'text-1', text: 'A', box: null },
        { id: 'text-2', text: 'B', box: null },
    ]));
    assert.ok(box.elements.list.innerHTML.includes('data-psd-text-copy="0"'));
    assert.ok(box.elements.list.innerHTML.includes('data-psd-text-copy="1"'));
});

test('编辑器渲染入口调用了面板渲染', () => {
    const start = SOURCE.indexOf('function renderPsdEditor(){');
    const body = SOURCE.slice(start, start + 4000);
    assert.match(body, /renderPsdTextPanel\(node\);/);
});

test('多行文本按 pre-wrap 展示（样式存在）', () => {
    const css = fs.readFileSync(path.join(ROOT, 'static', 'css', 'smart-canvas.css'), 'utf8');
    assert.match(css, /\.psd-text-value\{[^}]*white-space:pre-wrap/);
    assert.match(css, /\.psd-text-panel\[hidden\]\{display:none\}/);
});

test('创建面板提供识别文字开关，默认关闭', () => {
    const html = fs.readFileSync(path.join(ROOT, 'static', 'smart-canvas.html'), 'utf8');
    const match = html.match(/<input id="psdCreateTextRecognition"[^>]*>/);
    assert.ok(match, '识别文字开关未找到');
    assert.ok(!/\schecked(\s|>|\/)/.test(match[0]), '开关默认必须是关闭');
    assert.match(html, /data-i18n="smart\.psd\.textRecognitionHint"/, '缺少说明文案');
});

test('提交请求按勾选状态携带 text_recognition', () => {
    const start = SOURCE.indexOf("document.getElementById?.('psdCreateTextRecognition')?.checked === true");
    assert.ok(start > 0, '未读取开关状态');
    const body = SOURCE.slice(start, start + 900);
    assert.match(body, /text_recognition:true/, '勾选时应发送 text_recognition');
    assert.match(body, /created\.textRecognitionRequested = textRecognition/, '应把选择记到节点上');
});

test('未勾选时不发送 text_recognition（服务端保持默认关闭）', () => {
    const start = SOURCE.indexOf('...(textRecognition ? {text_recognition:true} : {}),');
    assert.ok(start > 0, '开关未接入 payload');
    // 只有真值才展开该字段，说明关闭时请求体与历史一致。
    const idx = SOURCE.indexOf('text_recognition', start);
    assert.ok(idx > 0);
});

test('勾选过识别但没结果时显示原因，而不是静默消失', () => {
    const box = makeSandbox();
    box.renderPsdTextPanel({ textRecognitionRequested: true, psd: {} });
    assert.equal(box.elements.panel.hidden, false);
    assert.ok(box.elements.list.innerHTML.includes('psd-text-empty'));
    assert.equal(box.elements.count.textContent, '');
});

test('没勾选过的节点仍然整块隐藏', () => {
    const box = makeSandbox();
    box.renderPsdTextPanel({ psd: {} });
    assert.equal(box.elements.panel.hidden, true);
    assert.equal(box.elements.list.innerHTML, '');
});

test('勾选且有结果时显示列表而不是提示', () => {
    const box = makeSandbox();
    box.renderPsdTextPanel({ textRecognitionRequested: true, psd: { textRecognition: { entries: [
        { id: 'text-1', text: 'A', box: [0, 0, 1, 1] },
    ] } } });
    assert.equal(box.elements.panel.hidden, false);
    assert.ok(!box.elements.list.innerHTML.includes('psd-text-empty'));
    assert.ok(box.elements.list.innerHTML.includes('psd-text-row'));
});
