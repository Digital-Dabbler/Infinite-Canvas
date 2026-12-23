// -*- coding: utf-8 -*-
// P4 第一轮离线测试：直接加载生产选区纯逻辑模块，不启动服务、不联网、不生成。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

let R;
try {
  R = require('../static/js/psd-regions.js');
} catch (error) {
  R = null;
}

function regionApi() {
  assert.ok(R, 'static/js/psd-regions.js must export the production API');
  return R;
}

test('Q02 选区几何支持四向拖动、越界裁剪并拒绝非法输入', () => {
  const api = regionApi();
  const size = { width: 1600, height: 1000 };
  const cases = [
    [{ x: 420, y: 400 }, { x: 220, y: 240 }, [220, 240, 420, 400]],
    [{ x: 220, y: 400 }, { x: 420, y: 240 }, [220, 240, 420, 400]],
    [{ x: 420, y: 240 }, { x: 220, y: 400 }, [220, 240, 420, 400]],
    [{ x: 220, y: 240 }, { x: 420, y: 400 }, [220, 240, 420, 400]],
  ];
  for (const [start, end, expected] of cases) {
    assert.deepEqual(api.createDraftRect(start, end, size), expected);
  }
  assert.deepEqual(
    api.createDraftRect({ x: -100, y: 90 }, { x: 1700, y: 1200 }, size),
    [0, 90, 1600, 1000],
  );
  for (const [start, end] of [
    [{ x: 10, y: 10 }, { x: 10, y: 50 }],
    [{ x: 10, y: 10 }, { x: 50, y: 10 }],
    [{ x: NaN, y: 1 }, { x: 5, y: 5 }],
    [{ x: 0, y: 0 }, { x: Infinity, y: 5 }],
    [{ x: '1', y: 1 }, { x: 5, y: 5 }],
  ]) {
    assert.equal(api.createDraftRect(start, end, size), null);
  }
});

test('Q03 S1 三个选区百分比精确且极小框不会退化', () => {
  const api = regionApi();
  const size = { width: 1600, height: 1000 };
  assert.deepEqual(api.regionPercents([200, 220, 440, 420], size), {
    left: '12.5', right: '27.5', top: '22', bottom: '42',
  });
  assert.deepEqual(api.regionPercents([200, 220, 680, 620], size), {
    left: '12.5', right: '42.5', top: '22', bottom: '62',
  });
  assert.deepEqual(api.regionPercents([1160, 220, 1400, 420], size), {
    left: '72.5', right: '87.5', top: '22', bottom: '42',
  });
  assert.throws(() => api.regionPercents([0, 0, 0.5, 0.5], size), err => err.code === 'REGION_TOO_SMALL');
  assert.throws(() => api.regionPercents([0, 0, 0, 5], size), err => err.code === 'REGION_INVALID');
});

test('Q04 图像缩放、平移与容器偏移下投影往返误差不超过一个原图像素', () => {
  const api = regionApi();
  const size = { width: 1600, height: 1000 };
  const imageRect = { left: 137.5, top: 91.25, width: 640, height: 400 };
  for (const scale of [0.5, 1, 2, 8]) {
    for (const pan of [[0, 0], [37, -19], [-211.25, 442.5]]) {
      const testRect = { left: 2 + pan[0] + 137.5 * scale, top: 1 + pan[1] + 91.25 * scale,
        width: 1600 * scale * 0.4, height: 1000 * scale * 0.4 };
      for (const source of [{ x: 200, y: 220 }, { x: 440, y: 420 }, { x: 1599.5, y: 0.25 }]) {
        const client = api.sourceToClient(source, testRect, size);
        const back = api.clientToSource(client, testRect, size);
        assert.ok(Math.abs(back.x - source.x) <= 1);
        assert.ok(Math.abs(back.y - source.y) <= 1);
      }
      const projected = api.projectRect([200, 220, 440, 420], testRect, size);
      const restored = api.clientToSource({ x: projected.left, y: projected.top }, testRect, size);
      assert.ok(Math.abs(restored.x - 200) <= 1);
      assert.ok(Math.abs(restored.y - 220) <= 1);
    }
  }
  assert.ok(api.sourceToClient({ x: 200, y: 220 }, imageRect, size).x > imageRect.left);
});

test('Q05 移动钳制不改变宽高，四角缩放可越界翻转且拒绝过小', () => {
  const api = regionApi();
  const size = { width: 1600, height: 1000 };
  const rect = [100, 100, 300, 250];
  assert.deepEqual(api.moveRect(rect, -1000, 0, size), [0, 100, 200, 250]);
  assert.deepEqual(api.moveRect(rect, 5000, 5000, size), [1400, 850, 1600, 1000]);
  assert.equal(api.rectWidth(api.moveRect(rect, 777, 444, size)), 200);
  assert.equal(api.rectHeight(api.moveRect(rect, 777, 444, size)), 150);

  assert.deepEqual(api.resizeRect(rect, 'se', { x: 500, y: 500 }, size), [100, 100, 500, 500]);
  assert.deepEqual(api.resizeRect(rect, 'nw', { x: 50, y: 60 }, size), [50, 60, 300, 250]);
  assert.deepEqual(api.resizeRect(rect, 'ne', { x: 500, y: 50 }, size), [100, 50, 500, 250]);
  assert.deepEqual(api.resizeRect(rect, 'sw', { x: 50, y: 500 }, size), [50, 100, 300, 500]);
  assert.deepEqual(api.resizeRect(rect, 'se', { x: 50, y: 50 }, size), [50, 50, 100, 100]);
  assert.deepEqual(api.resizeRect(rect, 'se', { x: 5000, y: 5000 }, size), [100, 100, 1600, 1000]);
  assert.equal(api.resizeRect(rect, 'se', { x: 100, y: 100 }, size), null);
  assert.equal(api.resizeRect(rect, 'xx', { x: 200, y: 200 }, size), null);
});

test('Q06 空状态拒绝提交，有效选区通过基础校验', () => {
  const api = regionApi();
  const empty = api.createState({ imageWidth: 1600, imageHeight: 1000, maxRegions: 1 });
  assert.equal(api.validateSubmission(empty).ok, false);
  assert.equal(api.validateSubmission(empty).errorKey, 'smart.psd.region.required');
  assert.throws(() => api.createState({ imageWidth: 0, imageHeight: 1000 }));
  let state = api.beginDraw(empty, { x: 200, y: 220 });
  state = api.updateGesture(state, { x: 440, y: 420 });
  state = api.commitGesture(state);
  assert.equal(state.regions.length, 1);
  assert.equal(api.validateSubmission(state).ok, true);
});

test('Q07 重画成功前保留旧框，取消不改几何和草稿', () => {
  const api = regionApi();
  let state = api.createState({ imageWidth: 1600, imageHeight: 1000, maxRegions: 1 });
  state = api.beginDraw(state, { x: 200, y: 220 });
  state = api.updateGesture(state, { x: 440, y: 420 });
  state = api.commitGesture(state);
  const id = state.activeId;
  state = api.setDescription(state, '只提取左侧主体');
  const historyBefore = state.history.length;
  state = api.armRedraw(state);
  assert.equal(state.redrawArmed, true);
  state = api.beginDraw(state, { x: 300, y: 300 });
  state = api.updateGesture(state, { x: 500, y: 500 });
  state = api.cancelGesture(state);
  assert.deepEqual(state.regions[0].rect, [200, 220, 440, 420]);
  assert.equal(state.regions[0].description, '只提取左侧主体');
  assert.equal(state.regions[0].id, id);
  assert.equal(state.history.length, historyBefore);
  assert.equal(state.redrawArmed, false);

  state = api.armRedraw(state);
  state = api.beginDraw(state, { x: 300, y: 300 });
  state = api.updateGesture(state, { x: 520, y: 520 });
  state = api.commitGesture(state);
  assert.deepEqual(state.regions[0].rect, [300, 300, 520, 520]);
  assert.equal(state.regions[0].description, '只提取左侧主体');
  assert.equal(state.regions[0].id, id);
  assert.equal(state.regions[0].ordinal, 1);
  assert.equal(state.regions.length, 1);
  assert.equal(state.history.length, historyBefore + 1);
  const historyAfterRedraw = state.history.length;
  state = api.armRedraw(state);
  state = api.beginDraw(state, { x: 300, y: 300 });
  state = api.updateGesture(state, { x: 520, y: 520 });
  state = api.commitGesture(state);
  assert.equal(state.history.length, historyAfterRedraw);
  assert.deepEqual(state.regions[0].rect, [300, 300, 520, 520]);
});

test('Q08 移动只入栈一次，撤销保留后写描述，删除/清空后编号按现存重排', () => {
  const api = regionApi();
  let state = api.createState({ imageWidth: 1600, imageHeight: 1000, maxRegions: 1 });
  state = api.beginDraw(state, { x: 200, y: 220 });
  state = api.updateGesture(state, { x: 440, y: 420 });
  state = api.commitGesture(state);
  statesEqual(state.regions[0].ordinal, 1);
  state = api.beginMove(state, { x: 320, y: 320 });
  state = api.updateGesture(state, { x: 400, y: 370 });
  state = api.updateGesture(state, { x: 440, y: 410 });
  assert.equal(state.history.length, 1);
  state = api.commitGesture(state);
  assert.equal(state.history.length, 2);
  assert.deepEqual(state.regions[0].rect, [320, 310, 560, 510]);
  state = api.setDescription(state, '移动后新写的描述');
  state = api.undo(state);
  assert.deepEqual(state.regions[0].rect, [200, 220, 440, 420]);
  assert.equal(state.regions[0].description, '移动后新写的描述');

  const oldId = state.regions[0].id;
  state = api.deleteActive(state);
  assert.equal(state.regions.length, 0);
  // 编号＝现存顺序：空列表的下一号回到 ①。
  assert.equal(state.nextOrdinal, 1);
  assert.equal(state.activeId, null);
  state = api.beginDraw(state, { x: 900, y: 100 });
  state = api.updateGesture(state, { x: 1200, y: 300 });
  state = api.commitGesture(state);
  assert.equal(state.regions[0].ordinal, 1);
  // 编号重排，但 id 永不复用：新框拿到的是新 id。
  assert.notEqual(state.regions[0].id, oldId);
  assert.equal(state.nextOrdinal, 2);

  state = api.clearRegions(state);
  assert.equal(state.regions.length, 0);
  assert.equal(state.nextOrdinal, 1);
  state = api.undo(state);
  assert.equal(state.regions.length, 1);
  assert.equal(state.regions[0].ordinal, 1);
  state = api.undo(state);
  assert.equal(state.regions.length, 0);
  state = api.undo(state);
  assert.equal(state.regions.length, 1);
  assert.equal(state.regions[0].id, oldId);
  assert.equal(state.regions[0].ordinal, 1);
  assert.equal(state.regions[0].description, '移动后新写的描述');
  assert.equal(state.nextOrdinal, 2);
});

test('Q08b 历史栈最多 30 步', () => {
  const api = regionApi();
  let state = api.createState({ imageWidth: 1000, imageHeight: 1000, maxRegions: 1 });
  state = api.beginDraw(state, { x: 100, y: 100 });
  state = api.updateGesture(state, { x: 200, y: 200 });
  state = api.commitGesture(state);
  for (let i = 0; i < 40; i += 1) {
    state = api.beginMove(state, { x: 150, y: 150 });
    state = api.updateGesture(state, { x: 151 + i, y: 150 });
    state = api.commitGesture(state);
  }
  assert.equal(state.history.length, 30);
});

test('Q05/Q08 方向键微移 1 像素、Shift 微移 10 像素且每次一步历史', () => {
  const api = regionApi();
  let state = api.createState({ imageWidth: 1600, imageHeight: 1000, maxRegions: 1 });
  state = api.beginDraw(state, { x: 200, y: 220 });
  state = api.updateGesture(state, { x: 440, y: 420 });
  state = api.commitGesture(state);
  const before = state.history.length;
  state = api.nudgeActive(state, 1, 0);
  assert.deepEqual(state.regions[0].rect, [201, 220, 441, 420]);
  state = api.nudgeActive(state, 0, 10);
  assert.deepEqual(state.regions[0].rect, [201, 230, 441, 430]);
  assert.equal(state.history.length, before + 2);
  state = api.undo(state);
  assert.deepEqual(state.regions[0].rect, [201, 220, 441, 420]);
  state = api.undo(state);
  assert.deepEqual(state.regions[0].rect, [200, 220, 440, 420]);
});

function statesEqual(actual, expected) {
  assert.equal(actual, expected);
}

test('Q09 查看模式隔离：区域输出不污染普通描述，独立状态可复位', () => {
  const api = regionApi();
  const state = api.createState({ imageWidth: 1600, imageHeight: 1000, maxRegions: 1 });
  assert.equal(api.composePrompt({ state, text: '草稿只在普通描述' }).ok, false);
  let active = api.beginDraw(state, { x: 200, y: 220 });
  active = api.updateGesture(active, { x: 440, y: 420 });
  active = api.commitGesture(active);
  active = api.setDescription(active, '只提取左侧主体');
  assert.equal(api.composePrompt({ state: active, text: '' }).prompt.includes('只提取左侧主体'), false);
  const fresh = api.resetSession(active);
  assert.deepEqual(fresh.regions, []);
  assert.equal(fresh.nextOrdinal, 1);
  assert.equal(fresh.activeId, null);
});

test('Q15 空描述使用位置引导，有描述保留原文并只生成一条文本', () => {
  const api = regionApi();
  let state = api.createState({ imageWidth: 1600, imageHeight: 1000, maxRegions: 1 });
  state = api.beginDraw(state, { x: 200, y: 220 });
  state = api.updateGesture(state, { x: 440, y: 420 });
  state = api.commitGesture(state);
  const empty = api.composePrompt({ state, text: '   ' });
  assert.equal(empty.ok, true);
  assert.equal(empty.length, empty.prompt.length);
  assert.equal(empty.prompt,
    '以图片左上角为原点，仅提取横向 12.5%–27.5%、纵向 22%–42% 区域中心的完整主体为一个透明图层。保留原位和边缘，补全移除处背景，其他元素留在底图。');
  assert.equal(empty.prompt.includes('鲤鱼'), false);
  const custom = '仅提取粉色福娃，不带背景文字。';
  state = api.setDescription(state, custom);
  const free = api.composePrompt({ state, text: custom });
  assert.equal(free.ok, true);
  assert.equal(free.prompt, '仅选择横向 12.5%–27.5%、纵向 22%–42% 内的对象，排除外侧同类。' + custom);
  assert.equal(free.countKnown, false);
  assert.equal(free.requiredTargets, 1);
});

test('Q16 最终长度按 UTF-16 计，1999/2000 可用，2001 拒绝且不截断', () => {
  const api = regionApi();
  let state = api.createState({ imageWidth: 1600, imageHeight: 1000, maxRegions: 1 });
  state = api.beginDraw(state, { x: 200, y: 220 });
  state = api.updateGesture(state, { x: 440, y: 420 });
  state = api.commitGesture(state);
  const prefix = api.composePrompt({ state, text: 'x' }).prompt.slice(0, -1);
  for (const [target, expectedOk, overflow] of [[1999, true, 0], [2000, true, 0], [2001, false, 1]]) {
    const text = 'x'.repeat(target - prefix.length);
    const result = api.composePrompt({ state, text });
    assert.equal(result.length, target);
    assert.equal(result.ok, expectedOk);
    assert.equal(result.overflow, overflow);
    assert.equal(result.prompt, prefix + text);
  }
  const html = '只提取 <b>左侧主体</b>，不要 <script>alert(1)</script> & 保留换行\n第二行';
  assert.equal(api.composePrompt({ state, text: html }).prompt, prefix + html);
  const emojiCount = Math.floor((2000 - prefix.length) / 2);
  const emoji = api.composePrompt({ state, text: '🙂'.repeat(emojiCount) });
  assert.equal(emoji.length, prefix.length + emojiCount * 2);
  assert.equal(emoji.ok, true);
  const tooManyEmoji = api.composePrompt({ state, text: '🙂'.repeat(emojiCount + 1) });
  assert.equal(tooManyEmoji.ok, false);
  assert.equal(tooManyEmoji.overflow, 1);
  let listState = api.setDescription(state, '鲤鱼\r\nK\n  仙鹤  \n福娃');
  listState = api.setFormat(listState, 'list');
  const listed = api.composePrompt({ state: listState });
  assert.equal(listed.ok, true);
  assert.equal(listed.requiredTargets, 4);
  assert.equal(listed.countKnown, true);
  assert.match(listed.prompt, /将鲤鱼、K、仙鹤、福娃分别拆为4个独立透明图层/);
  assert.equal(api.composePrompt({ state: api.setDescription(state, '\n \r\n'), format: 'list' }).errorKey, 'smart.psd.region.listRequired');
});

test('Q17 最大输出张数含底图：清单强校验，自由文本与默认不猜测数量', () => {
  const api = regionApi();
  let state = api.createState({ imageWidth: 1600, imageHeight: 1000, maxRegions: 1 });
  state = api.beginDraw(state, { x: 200, y: 220 });
  state = api.updateGesture(state, { x: 680, y: 620 });
  state = api.commitGesture(state);
  state = api.setDescription(state, '鲤鱼\nK\n仙鹤\n福娃');
  state = api.setFormat(state, 'list');
  const at4 = api.validateSubmission(state, { maxImages: 4 });
  assert.equal(at4.ok, false);
  assert.equal(at4.errorKey, 'smart.psd.region.maxImagesShort');
  assert.equal(at4.requiredMax, 5);
  assert.equal(at4.maxImages, 4);
  const at5 = api.validateSubmission(state, { maxImages: 5 });
  assert.equal(at5.ok, true);
  assert.equal(at5.requiredMax, 5);
  const defaulted = api.validateSubmission(state);
  assert.equal(defaulted.ok, true);
  assert.equal(defaulted.warningKey, 'smart.psd.region.maxImagesUnknown');
  state = api.setDescription(state, '鲤鱼，K，仙鹤，福娃');
  state = api.setFormat(state, 'free');
  const free = api.validateSubmission(state, { maxImages: 4 });
  assert.equal(free.ok, true);
  assert.equal(free.countKnown, false);
  assert.equal(free.warningKey, 'smart.psd.region.freeCountHint');
  assert.equal(api.validateSubmission(state, { maxImages: null }).errorKey, 'smart.psd.region.maxImagesInvalid');
});

test('Q31 生产上限为 4；显式传 1 时仍是单框替换语义', () => {
  const api = regionApi();
  assert.equal(api.MAX_REGIONS, 4);
  assert.equal(typeof api.addRegion, 'undefined');
  let state = api.createState({ imageWidth: 1600, imageHeight: 1000, maxRegions: 1 });
  state = api.beginDraw(state, { x: 200, y: 220 });
  state = api.updateGesture(state, { x: 440, y: 420 });
  state = api.commitGesture(state);
  state = api.beginDraw(state, { x: 900, y: 100 });
  state = api.updateGesture(state, { x: 1200, y: 300 });
  state = api.commitGesture(state);
  assert.equal(state.regions.length, 1);
  assert.equal(state.regions[0].ordinal, 1);
});

test('离线视图不包含网络或生成入口', () => {
  const viewPath = path.join(__dirname, '..', 'static', 'js', 'psd-region-view.js');
  const source = fs.readFileSync(viewPath, 'utf8');
  assert.doesNotMatch(source, /\bfetch\s*\(|XMLHttpRequest|WebSocket\s*\(|EventSource\s*\(/);
});

test('M3 多框：可达上限内可并存，超限拒绝且不丢原框', () => {
  const api = regionApi();
  let state = api.createState({ imageWidth: 1600, imageHeight: 1000, maxRegions: 4 });
  assert.equal(state.maxRegions, 4);
  const draw = (x0, y0, x1, y1) => {
    state = api.beginDraw(state, { x: x0, y: y0 });
    state = api.updateGesture(state, { x: x1, y: y1 });
    state = api.commitGesture(state);
  };
  draw(100, 100, 300, 300);
  draw(1000, 100, 1300, 300);
  draw(100, 600, 300, 800);
  assert.equal(state.regions.length, 3);
  assert.deepEqual(state.regions.map(r => r.ordinal), [1, 2, 3]);
  draw(1000, 600, 1300, 800);
  assert.equal(state.regions.length, 4);
  draw(700, 400, 800, 500);
  assert.equal(state.regions.length, 4, '超过上限不得新增');
  assert.equal(state.rejection, 'limit');
  assert.deepEqual(state.regions.map(r => r.ordinal), [1, 2, 3, 4]);
});

test('M3 多框：删除后编号按现存顺序重排，新框接续且 id 不复用', () => {
  const api = regionApi();
  let state = api.createState({ imageWidth: 1600, imageHeight: 1000, maxRegions: 4 });
  const draw = (x0, x1) => {
    state = api.beginDraw(state, { x: x0, y: 100 });
    state = api.updateGesture(state, { x: x1, y: 300 });
    state = api.commitGesture(state);
  };
  draw(100, 300);
  draw(500, 700);
  draw(900, 1200);
  assert.deepEqual(state.regions.map(r => r.id), ['region-1', 'region-2', 'region-3']);
  state = api.selectRegion(state, 'region-2');
  state = api.deleteActive(state);
  // 删掉②后，剩下的两个框就是①②，不再留下 1、3 这样的空洞。
  assert.deepEqual(state.regions.map(r => r.ordinal), [1, 2]);
  assert.deepEqual(state.regions.map(r => r.id), ['region-1', 'region-3']);
  assert.equal(state.nextOrdinal, 3);
  draw(1300, 1500);
  assert.deepEqual(state.regions.map(r => r.ordinal), [1, 2, 3]);
  // 重排后 id 不会撞到旧的 region-3：新框是 region-4。
  assert.deepEqual(state.regions.map(r => r.id), ['region-1', 'region-3', 'region-4']);
  assert.equal(new Set(state.regions.map(r => r.id)).size, 3);
  // 提示词里的「区域N」跟界面编号一致。
  const composed = api.composeMultiPrompt(state);
  assert.equal(composed.ok, true);
  assert.match(composed.prompt, /区域3/);
  assert.doesNotMatch(composed.prompt, /区域4/);
});

test('M3 多框：清空后从①重新开始，撤销后按现存顺序重排', () => {
  const api = regionApi();
  let state = api.createState({ imageWidth: 1600, imageHeight: 1000, maxRegions: 4 });
  const draw = (x0, x1) => {
    state = api.beginDraw(state, { x: x0, y: 100 });
    state = api.updateGesture(state, { x: x1, y: 300 });
    state = api.commitGesture(state);
  };
  draw(100, 300);
  draw(500, 700);
  assert.deepEqual(state.regions.map(r => r.ordinal), [1, 2]);
  state = api.clearRegions(state);
  assert.equal(state.nextOrdinal, 1);
  draw(900, 1200);
  assert.deepEqual(state.regions.map(r => r.ordinal), [1]);
  assert.equal(state.regions[0].id, 'region-3');
  state = api.undo(state);
  assert.equal(state.regions.length, 0);
  state = api.undo(state);
  assert.deepEqual(state.regions.map(r => r.ordinal), [1, 2]);
  assert.deepEqual(state.regions.map(r => r.id), ['region-1', 'region-2']);
  assert.equal(state.nextOrdinal, 3);
});

test('M3 多框：重叠 / 包含 / 重复被拒绝并保留原框', () => {
  const api = regionApi();
  let state = api.createState({ imageWidth: 1600, imageHeight: 1000, maxRegions: 4 });
  state = api.beginDraw(state, { x: 200, y: 200 });
  state = api.updateGesture(state, { x: 600, y: 600 });
  state = api.commitGesture(state);
  const before = state.regions[0].rect.slice();

  state = api.beginDraw(state, { x: 400, y: 400 });
  state = api.updateGesture(state, { x: 800, y: 800 });
  state = api.commitGesture(state);
  assert.equal(state.regions.length, 1);
  assert.equal(state.rejection, 'overlap');
  assert.deepEqual(state.regions[0].rect, before);

  state = api.beginDraw(state, { x: 250, y: 250 });
  state = api.updateGesture(state, { x: 350, y: 350 });
  state = api.commitGesture(state);
  assert.equal(state.rejection, 'contained');

  state = api.beginDraw(state, { x: 200, y: 200 });
  state = api.updateGesture(state, { x: 600, y: 600 });
  state = api.commitGesture(state);
  assert.equal(state.rejection, 'duplicate');
  assert.equal(state.regions.length, 1);
});

test('M3 多框：边缘接触不算冲突，可并存', () => {
  const api = regionApi();
  let state = api.createState({ imageWidth: 1600, imageHeight: 1000, maxRegions: 4 });
  state = api.beginDraw(state, { x: 100, y: 100 });
  state = api.updateGesture(state, { x: 400, y: 400 });
  state = api.commitGesture(state);
  state = api.beginDraw(state, { x: 400, y: 100 });
  state = api.updateGesture(state, { x: 700, y: 400 });
  state = api.commitGesture(state);
  assert.equal(state.regions.length, 2);
  assert.equal(state.rejection, null);
});

test('M3 多框：重画只替换当前框，保留编号与描述', () => {
  const api = regionApi();
  let state = api.createState({ imageWidth: 1600, imageHeight: 1000, maxRegions: 4 });
  const draw = (x0, x1) => {
    state = api.beginDraw(state, { x: x0, y: 100 });
    state = api.updateGesture(state, { x: x1, y: 300 });
    state = api.commitGesture(state);
  };
  draw(100, 300);
  draw(500, 700);
  state = api.selectRegion(state, 'region-2');
  state = api.setDescription(state, '只拆数字');
  state = api.armRedraw(state);
  state = api.beginDraw(state, { x: 900, y: 500 });
  state = api.updateGesture(state, { x: 1200, y: 800 });
  state = api.commitGesture(state);
  assert.equal(state.regions.length, 2);
  const target = state.regions.find(r => r.id === 'region-2');
  assert.equal(target.ordinal, 2);
  assert.equal(target.description, '只拆数字');
  assert.deepEqual(target.rect, [900, 500, 1200, 800]);
});

test('M3 多框：单框模式保持"再画即重画"的旧行为', () => {
  const api = regionApi();
  let state = api.createState({ imageWidth: 1600, imageHeight: 1000, maxRegions: 1 });
  state = api.beginDraw(state, { x: 100, y: 100 });
  state = api.updateGesture(state, { x: 300, y: 300 });
  state = api.commitGesture(state);
  state = api.beginDraw(state, { x: 900, y: 100 });
  state = api.updateGesture(state, { x: 1200, y: 400 });
  state = api.commitGesture(state);
  assert.equal(state.regions.length, 1);
  assert.equal(state.regions[0].ordinal, 1);
  assert.deepEqual(state.regions[0].rect, [900, 100, 1200, 400]);
});

test('M3 多框：合成提示词含编号位置且一次提交', () => {
  const api = regionApi();
  let state = api.createState({ imageWidth: 1600, imageHeight: 1000, maxRegions: 4 });
  const draw = (x0, x1) => {
    state = api.beginDraw(state, { x: x0, y: 100 });
    state = api.updateGesture(state, { x: x1, y: 300 });
    state = api.commitGesture(state);
  };
  draw(100, 300);
  state = api.setDescription(state, '提取木质标牌');
  draw(900, 1200);
  state = api.setDescription(state, '提取数字');
  const composed = api.composeMultiPrompt(state);
  assert.equal(composed.ok, true);
  assert.equal(composed.regionCount, 2);
  assert.match(composed.prompt, /区域1/);
  assert.match(composed.prompt, /区域2/);
  assert.match(composed.prompt, /提取木质标牌/);
  assert.match(composed.prompt, /提取数字/);
  assert.equal(composed.requiredTargets, 2);
  assert.equal(api.composeMultiPrompt(state).prompt.split('按照下列编号区域').length, 2);
});

test('M3 多框：任一框说明超长时不截断并报长度', () => {
  const api = regionApi();
  let state = api.createState({ imageWidth: 1600, imageHeight: 1000, maxRegions: 4 });
  state = api.beginDraw(state, { x: 100, y: 100 });
  state = api.updateGesture(state, { x: 300, y: 300 });
  state = api.commitGesture(state);
  state = api.setDescription(state, '甲'.repeat(api.PROMPT_LIMIT));
  const composed = api.composeMultiPrompt(state);
  assert.equal(composed.ok, false);
  assert.equal(composed.errorKey, 'smart.psd.region.promptTooLong');
  assert.ok(composed.overflow > 0);
});

test('M5 多框：提交校验要求张数覆盖每框目标', () => {
  const api = regionApi();
  let state = api.createState({ imageWidth: 1600, imageHeight: 1000, maxRegions: 4 });
  const draw = (x0, x1) => {
    state = api.beginDraw(state, { x: x0, y: 100 });
    state = api.updateGesture(state, { x: x1, y: 300 });
    state = api.commitGesture(state);
  };
  draw(100, 300);
  draw(900, 1200);
  // 两框各 1 个目标 + 底图 = 至少 3 张
  const tight = api.validateMultiSubmission(state, { maxImages: 2 });
  assert.equal(tight.ok, false);
  assert.ok(tight.requiredMax >= 3);
  const ok = api.validateMultiSubmission(state, { maxImages: 3 });
  assert.equal(ok.ok, true);
  assert.equal(ok.requiredTargets, 2);
});

test('M6 多框位置初核：逐框统计且不合并同名层', () => {
  const api = regionApi();
  const regions = [
    { id: 'region-1', ordinal: 1, rect: [100, 100, 300, 300], description: '', format: 'free',
      imageWidth: 1600, imageHeight: 1000 },
    { id: 'region-2', ordinal: 2, rect: [900, 100, 1200, 400], description: '', format: 'free',
      imageWidth: 1600, imageHeight: 1000 },
  ];
  const sourceSize = { width: 1600, height: 1000 };
  const psd = {
    size: sourceSize,
    layers: [
      { id: 'base', isBase: true, x: 0, y: 0, width: 1600, height: 1000 },
      { id: 'a', x: 150, y: 150, width: 100, height: 100 },
      { id: 'b', x: 950, y: 150, width: 100, height: 100 },
      { id: 'c', x: 1000, y: 150, width: 100, height: 100 },
    ],
  };
  const review = api.reviewMultiResult(psd, regions);
  assert.equal(review.multi, true);
  assert.equal(review.total, 2);
  assert.equal(review.withCandidates, 2);
  assert.equal(review.items[0].insideCount, 1);
  assert.equal(review.items[1].insideCount, 2);
  assert.equal(review.state, 'candidates');
});

test('M6 多框位置初核：只有一框命中时标混合', () => {
  const api = regionApi();
  const regions = [
    { id: 'region-1', ordinal: 1, rect: [100, 100, 300, 300], imageWidth: 1600, imageHeight: 1000 },
    { id: 'region-2', ordinal: 2, rect: [900, 100, 1200, 400], imageWidth: 1600, imageHeight: 1000 },
  ];
  const psd = {
    size: { width: 1600, height: 1000 },
    layers: [
      { id: 'base', isBase: true, x: 0, y: 0, width: 1600, height: 1000 },
      { id: 'a', x: 150, y: 150, width: 100, height: 100 },
    ],
  };
  const review = api.reviewMultiResult(psd, regions);
  assert.equal(review.withCandidates, 1);
  assert.equal(review.state, 'mixed');
  assert.equal(review.items[1].insideCount, 0);
});
