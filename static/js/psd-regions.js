/*
 * P4 第一轮：框选拆分纯逻辑（无 DOM、无网络、无生成入口）。
 * 浏览器暴露 window.PsdRegions；Node 测试可直接 require。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.PsdRegions = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const PROMPT_LIMIT = 2000;
  const MAX_REGIONS = 4;
  // 多框开发期的上限；生产默认仍为 1，是否放开由 createState 传入并受此上限约束。
  const MAX_REGIONS_CEILING = 4;
  const HISTORY_LIMIT = 30;
  const HANDLES = ['nw', 'ne', 'sw', 'se'];
  const EPSILON = 1e-6;

  function validPoint(point) {
    return Boolean(point) &&
      Number.isFinite(point.x) &&
      Number.isFinite(point.y);
  }

  function validSize(size) {
    return Boolean(size) &&
      Number.isFinite(size.width) &&
      Number.isFinite(size.height) &&
      size.width > 0 &&
      size.height > 0;
  }

  function validRect(rect) {
    return Array.isArray(rect) &&
      rect.length === 4 &&
      rect.every(Number.isFinite) &&
      rect[2] > rect[0] &&
      rect[3] > rect[1];
  }

  function ensureSize(size) {
    if (!validSize(size)) throw new RangeError('invalid_image_size');
    return size;
  }

  function assertValidRect(rect) {
    if (!validRect(rect)) {
      const error = new RangeError('invalid_region_rect');
      error.code = 'REGION_INVALID';
      throw error;
    }
    return rect;
  }

  function clampPoint(point, size) {
    if (!validPoint(point) || !validSize(size)) return null;
    return {
      x: Math.min(Math.max(point.x, 0), size.width),
      y: Math.min(Math.max(point.y, 0), size.height),
    };
  }

  function createDraftRect(start, end, size) {
    if (!validPoint(start) || !validPoint(end) || !validSize(size)) return null;
    const a = clampPoint(start, size);
    const b = clampPoint(end, size);
    const x0 = Math.min(a.x, b.x);
    const x1 = Math.max(a.x, b.x);
    const y0 = Math.min(a.y, b.y);
    const y1 = Math.max(a.y, b.y);
    if (x1 - x0 < 1 || y1 - y0 < 1) return null;
    return [x0, y0, x1, y1];
  }

  function rectWidth(rect) {
    return validRect(rect) ? rect[2] - rect[0] : 0;
  }

  function rectHeight(rect) {
    return validRect(rect) ? rect[3] - rect[1] : 0;
  }

  function rectsEqual(a, b) {
    return validRect(a) && validRect(b) &&
      a.every((value, index) => Math.abs(value - b[index]) <= EPSILON);
  }

  function moveRect(rect, dx, dy, size) {
    if (!validRect(rect) || !validSize(size) || !Number.isFinite(dx) || !Number.isFinite(dy)) return null;
    const width = rect[2] - rect[0];
    const height = rect[3] - rect[1];
    if (width > size.width || height > size.height) return null;
    const x0 = Math.min(Math.max(rect[0] + dx, 0), size.width - width);
    const y0 = Math.min(Math.max(rect[1] + dy, 0), size.height - height);
    return [x0, y0, x0 + width, y0 + height];
  }

  function resizeRect(rect, handle, pointer, size) {
    if (!validRect(rect) || !validSize(size) || !HANDLES.includes(handle) || !validPoint(pointer)) return null;
    const p = clampPoint(pointer, size);
    if (!p) return null;
    let anchorX;
    let anchorY;
    if (handle === 'nw') { anchorX = rect[2]; anchorY = rect[3]; }
    else if (handle === 'ne') { anchorX = rect[0]; anchorY = rect[3]; }
    else if (handle === 'sw') { anchorX = rect[2]; anchorY = rect[1]; }
    else { anchorX = rect[0]; anchorY = rect[1]; }
    const x0 = Math.min(anchorX, p.x);
    const x1 = Math.max(anchorX, p.x);
    const y0 = Math.min(anchorY, p.y);
    const y1 = Math.max(anchorY, p.y);
    if (x1 - x0 < 1 || y1 - y0 < 1) return null;
    return [x0, y0, x1, y1];
  }

  function pointInRect(rect, point) {
    if (!validRect(rect) || !validPoint(point)) return false;
    return point.x >= rect[0] && point.x <= rect[2] && point.y >= rect[1] && point.y <= rect[3];
  }

  function sourceToClient(point, imageRect, size) {
    if (!validPoint(point) || !validSize(size) || !imageRect ||
      !Number.isFinite(imageRect.left) || !Number.isFinite(imageRect.top) ||
      !Number.isFinite(imageRect.width) || !Number.isFinite(imageRect.height) ||
      imageRect.width <= 0 || imageRect.height <= 0) return null;
    return {
      x: imageRect.left + (point.x / size.width) * imageRect.width,
      y: imageRect.top + (point.y / size.height) * imageRect.height,
    };
  }

  function clientToSource(point, imageRect, size) {
    if (!validPoint(point) || !validSize(size) || !imageRect ||
      !Number.isFinite(imageRect.left) || !Number.isFinite(imageRect.top) ||
      !Number.isFinite(imageRect.width) || !Number.isFinite(imageRect.height) ||
      imageRect.width <= 0 || imageRect.height <= 0) return null;
    return {
      x: ((point.x - imageRect.left) / imageRect.width) * size.width,
      y: ((point.y - imageRect.top) / imageRect.height) * size.height,
    };
  }

  function projectRect(rect, imageRect, size) {
    if (!validRect(rect) || !validSize(size) || !imageRect) return null;
    const a = sourceToClient({ x: rect[0], y: rect[1] }, imageRect, size);
    const b = sourceToClient({ x: rect[2], y: rect[3] }, imageRect, size);
    if (!a || !b) return null;
    return { left: a.x, top: a.y, right: b.x, bottom: b.y, width: b.x - a.x, height: b.y - a.y };
  }

  function nearestHandle(projected, point, radius) {
    if (!projected || !validPoint(point) || !Number.isFinite(radius) || radius < 0) return null;
    const corners = {
      nw: { x: projected.left, y: projected.top },
      ne: { x: projected.right, y: projected.top },
      sw: { x: projected.left, y: projected.bottom },
      se: { x: projected.right, y: projected.bottom },
    };
    let best = null;
    let bestDistance = Infinity;
    for (const name of HANDLES) {
      const dx = corners[name].x - point.x;
      const dy = corners[name].y - point.y;
      const distance = Math.hypot(dx, dy);
      if (distance <= radius && distance < bestDistance) {
        bestDistance = distance;
        best = name;
      }
    }
    return best;
  }

  function rasterCropRect(rect, size) {
    if (!validRect(rect) || !validSize(size)) return null;
    const x0 = Math.max(0, Math.floor(rect[0]));
    const y0 = Math.max(0, Math.floor(rect[1]));
    const x1 = Math.min(Math.ceil(size.width), Math.ceil(rect[2]));
    const y1 = Math.min(Math.ceil(size.height), Math.ceil(rect[3]));
    if (x1 <= x0 || y1 <= y0) return null;
    return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
  }

  function formatPercent(value) {
    const text = Number(value).toFixed(1);
    return text.replace(/\.0$/, '');
  }

  function regionPercents(rect, size) {
    assertValidRect(rect);
    ensureSize(size);
    const left = formatPercent((rect[0] / size.width) * 100);
    const right = formatPercent((rect[2] / size.width) * 100);
    const top = formatPercent((rect[1] / size.height) * 100);
    const bottom = formatPercent((rect[3] / size.height) * 100);
    if (!(Number(left) < Number(right)) || !(Number(top) < Number(bottom))) {
      const error = new RangeError('region_too_small');
      error.code = 'REGION_TOO_SMALL';
      throw error;
    }
    return { left, right, top, bottom };
  }

  function cloneRegion(region) {
    return {
      id: region.id,
      ordinal: region.ordinal,
      rect: region.rect.slice(),
      description: region.description || '',
      format: region.format === 'list' ? 'list' : 'free',
    };
  }

  function cloneRegions(regions) {
    return regions.map(cloneRegion);
  }

  function snapshot(state) {
    return { regions: cloneRegions(state.regions), activeId: state.activeId };
  }

  function cloneState(state) {
    return {
      imageWidth: state.imageWidth,
      imageHeight: state.imageHeight,
      maxRegions: state.maxRegions,
      regions: cloneRegions(state.regions),
      activeId: state.activeId,
      nextOrdinal: state.nextOrdinal,
      nextRegionId: nextRegionIdOf(state),
      history: state.history.map(item => ({ regions: cloneRegions(item.regions), activeId: item.activeId })),
      gesture: state.gesture ? cloneGesture(state.gesture) : null,
      redrawArmed: Boolean(state.redrawArmed),
      rejection: state.rejection || null,
    };
  }

  function cloneGesture(gesture) {
    return {
      ...gesture,
      start: { ...gesture.start },
      startRect: gesture.startRect ? gesture.startRect.slice() : undefined,
      preview: gesture.preview ? gesture.preview.slice() : null,
    };
  }

  function pushHistory(state) {
    const history = state.history.concat([snapshot(state)]);
    if (history.length > HISTORY_LIMIT) history.splice(0, history.length - HISTORY_LIMIT);
    state.history = history;
  }

  /*
   * 编号＝当前顺序（1..n）：删除、清空、撤销后按现存选区重排，新框永远接续 n+1。
   * 这样界面编号、缩略图编号和「区域N」提示词始终指同一个框。
   * 选区 id 与编号解耦：id 走独立的单调计数器，删除后也不复用，避免重排后撞号。
   */
  function numberRegionsByOrder(regions) {
    regions.forEach((region, index) => { region.ordinal = index + 1; });
    return regions;
  }

  function nextRegionIdOf(state) {
    const marked = Number(state && state.nextRegionId);
    if (Number.isInteger(marked) && marked > 0) return marked;
    // 兼容没有计数器的手工状态：按现有 id 的最大序号 +1，绝不生成重复 id。
    let maxUsed = 0;
    for (const region of (state && state.regions) || []) {
      const match = /^region-(\d+)$/.exec(String((region && region.id) || ''));
      if (match) maxUsed = Math.max(maxUsed, Number(match[1]));
    }
    return maxUsed + 1;
  }

  function syncRegionNumbers(state) {
    numberRegionsByOrder(state.regions);
    state.nextOrdinal = state.regions.length + 1;
    return state;
  }

  function createState(options) {
    const width = Number(options && options.imageWidth);
    const height = Number(options && options.imageHeight);
    if (!Number.isFinite(width) || width <= 0 || !Number.isFinite(height) || height <= 0) {
      throw new RangeError('invalid_image_size');
    }
    const requested = Number(options && options.maxRegions);
    const maxRegions = Number.isInteger(requested) && requested > 0
      ? Math.min(requested, MAX_REGIONS_CEILING)
      : MAX_REGIONS;
    return {
      imageWidth: width,
      imageHeight: height,
      maxRegions,
      regions: [],
      activeId: null,
      nextOrdinal: 1,
      nextRegionId: 1,
      history: [],
      gesture: null,
      redrawArmed: false,
      rejection: null,   // 'limit' | 'overlap' | 'duplicate' | 'contained' | null
    };
  }

  function resetSession(state) {
    return createState({ imageWidth: state.imageWidth, imageHeight: state.imageHeight });
  }

  function activeRegion(state) {
    if (!state || !state.activeId) return null;
    return state.regions.find(region => region.id === state.activeId) || null;
  }

  function selectRegion(state, id) {
    const next = cloneState(state);
    if (id == null) {
      next.activeId = null;
    } else if (next.regions.some(region => region.id === id)) {
      next.activeId = id;
    }
    return next;
  }

  function armRedraw(state) {
    const next = cloneState(state);
    if (!activeRegion(next) || next.gesture) return state;
    next.redrawArmed = true;
    return next;
  }

  function disarmRedraw(state) {
    if (!state.redrawArmed) return state;
    const next = cloneState(state);
    next.redrawArmed = false;
    return next;
  }

  function beginDraw(state, point) {
    const size = { width: state.imageWidth, height: state.imageHeight };
    const clamped = clampPoint(point, size);
    if (!clamped) return state;
    const next = cloneState(state);
    const redraw = Boolean(state.redrawArmed);
    next.redrawArmed = false;
    next.rejection = null;
    next.gesture = {
      kind: 'draw',
      start: clamped,
      preview: null,
      redraw,
      targetId: redraw ? (state.activeId || null) : null,
    };
    return next;
  }

  function beginMove(state, point) {
    const region = activeRegion(state);
    if (!region || !validPoint(point)) return state;
    const next = cloneState(state);
    next.redrawArmed = false;
    next.gesture = {
      kind: 'move',
      start: { x: point.x, y: point.y },
      startRect: region.rect.slice(),
      preview: region.rect.slice(),
    };
    return next;
  }

  function beginResize(state, handle, point) {
    const region = activeRegion(state);
    if (!region || !HANDLES.includes(handle) || !validPoint(point)) return state;
    const next = cloneState(state);
    next.redrawArmed = false;
    next.gesture = {
      kind: 'resize',
      handle,
      start: { x: point.x, y: point.y },
      startRect: region.rect.slice(),
      preview: region.rect.slice(),
    };
    return next;
  }

  function updateGesture(state, point) {
    if (!state.gesture || !validPoint(point)) return state;
    const size = { width: state.imageWidth, height: state.imageHeight };
    const next = cloneState(state);
    const gesture = next.gesture;
    if (gesture.kind === 'draw') {
      gesture.preview = createDraftRect(gesture.start, point, size);
    } else if (gesture.kind === 'move') {
      const candidate = moveRect(gesture.startRect, point.x - gesture.start.x, point.y - gesture.start.y, size);
      if (candidate) gesture.preview = candidate;
    } else if (gesture.kind === 'resize') {
      const candidate = resizeRect(gesture.startRect, gesture.handle, point, size);
      if (candidate) gesture.preview = candidate;
    }
    return next;
  }

  function cancelGesture(state) {
    if (!state.gesture && !state.redrawArmed) return state;
    const next = cloneState(state);
    next.gesture = null;
    next.redrawArmed = false;
    return next;
  }

  function rectArea(rect) {
    return Math.max(0, rect[2] - rect[0]) * Math.max(0, rect[3] - rect[1]);
  }

  function rectOverlapArea(a, b) {
    const width = Math.min(a[2], b[2]) - Math.max(a[0], b[0]);
    const height = Math.min(a[3], b[3]) - Math.max(a[1], b[1]);
    return width > 0 && height > 0 ? width * height : 0;
  }

  function rectContains(outer, inner) {
    return outer[0] <= inner[0] && outer[1] <= inner[1] && outer[2] >= inner[2] && outer[3] >= inner[3];
  }

  // 与已有框的冲突：完全相同 → duplicate；包含 → contained；相交 → overlap。
  // 仅边缘接触不算冲突。ignoreId 用于"重画/移动自己"时跳过自身。
  function regionConflict(rect, regions, ignoreId) {
    for (const region of regions || []) {
      if (ignoreId && region.id === ignoreId) continue;
      if (rectsEqual(region.rect, rect)) return 'duplicate';
      if (rectContains(region.rect, rect) || rectContains(rect, region.rect)) return 'contained';
      if (rectOverlapArea(region.rect, rect) > 0) return 'overlap';
    }
    return null;
  }

  function canAddRegion(state) {
    if (!state) return false;
    if (state.maxRegions <= 1) return !state.regions.length;
    return state.regions.length < state.maxRegions;
  }

  function clearRejection(state) {
    if (!state.rejection) return state;
    const next = cloneState(state);
    next.rejection = null;
    return next;
  }

  function addDrawnRegion(state, preview) {
    pushHistory(state);
    const idNumber = nextRegionIdOf(state);
    const region = {
      id: `region-${idNumber}`,
      ordinal: state.regions.length + 1,
      rect: preview.slice(),
      description: '',
      format: 'free',
    };
    state.regions = state.regions.concat([region]);
    state.activeId = region.id;
    state.nextRegionId = idNumber + 1;
    state.rejection = null;
    return syncRegionNumbers(state);
  }

  function commitGesture(state) {
    if (!state.gesture) return state;
    const next = cloneState(state);
    const gesture = next.gesture;
    const preview = gesture.preview;
    next.gesture = null;
    next.redrawArmed = false;
    if (!validRect(preview)) return next;

    if (gesture.kind === 'draw') {
      // 重画模式：只替换当前框，保留编号与描述。
      if (gesture.redraw === true) {
        const target = next.regions.find(region => region.id === gesture.targetId) || activeRegion(next);
        if (!target) return next;
        const conflict = regionConflict(preview, next.regions, target.id);
        if (conflict) {
          next.rejection = conflict;
          return next;
        }
        if (!rectsEqual(target.rect, preview)) {
          pushHistory(next);
          target.rect = preview.slice();
        }
        next.activeId = target.id;
        next.rejection = null;
        return next;
      }
      // 单框模式保持历史行为：再画一次＝重画当前框，只换位置不换编号。
      if (next.maxRegions <= 1) {
        if (next.regions.length === 0) {
          return addDrawnRegion(next, preview);
        }
        const existing = next.regions.find(region => region.id === next.activeId) || next.regions[0];
        if (!existing) return next;
        if (!rectsEqual(existing.rect, preview)) {
          pushHistory(next);
          existing.rect = preview.slice();
        }
        next.activeId = existing.id;
        next.rejection = null;
        return next;
      }
      // 多框模式：空白处拖动＝新增；到上限或几何冲突时拒绝并保留原框。
      const conflict = regionConflict(preview, next.regions, null);
      if (conflict) {
        next.rejection = conflict;
        return next;
      }
      if (!canAddRegion(next)) {
        next.rejection = 'limit';
        return next;
      }
      return addDrawnRegion(next, preview);
    }

    const existing = activeRegion(next);
    if (!existing) return next;
    if (next.maxRegions > 1) {
      const conflict = regionConflict(preview, next.regions, existing.id);
      if (conflict) {
        next.rejection = conflict;
        return next;
      }
    }
    if (!rectsEqual(existing.rect, preview)) {
      pushHistory(next);
      existing.rect = preview.slice();
    }
    next.rejection = null;
    return next;
  }

  function setDescription(state, text) {
    const region = activeRegion(state);
    if (!region) return state;
    const next = cloneState(state);
    const target = next.regions.find(item => item.id === region.id);
    target.description = String(text == null ? '' : text);
    return next;
  }

  function setFormat(state, format) {
    const region = activeRegion(state);
    if (!region) return state;
    const next = cloneState(state);
    const target = next.regions.find(item => item.id === region.id);
    target.format = format === 'list' ? 'list' : 'free';
    return next;
  }

  function deleteActive(state) {
    const region = activeRegion(state);
    if (!region) return cancelGesture(state);
    const next = cloneState(state);
    pushHistory(next);
    next.regions = next.regions.filter(item => item.id !== region.id);
    syncRegionNumbers(next);
    next.activeId = next.regions.length ? next.regions[0].id : null;
    next.gesture = null;
    next.redrawArmed = false;
    return next;
  }

  function clearRegions(state) {
    if (!state.regions.length && !state.gesture && !state.redrawArmed) return state;
    const next = cloneState(state);
    if (next.regions.length) pushHistory(next);
    next.regions = [];
    syncRegionNumbers(next);
    next.activeId = null;
    next.gesture = null;
    next.redrawArmed = false;
    return next;
  }

  function undo(state) {
    if (!state.history.length) return state;
    const next = cloneState(state);
    const previous = next.history.pop();
    const currentById = new Map(next.regions.map(region => [region.id, region]));
    next.regions = previous.regions.map(region => {
      const clone = cloneRegion(region);
      const current = currentById.get(clone.id);
      if (current) {
        clone.description = current.description;
        clone.format = current.format;
      }
      return clone;
    });
    // 历史里记的是当时顺序产生的旧编号；恢复后按现存选区重新编号，界面与提示词才不会跳号。
    syncRegionNumbers(next);
    next.activeId = previous.activeId && next.regions.some(region => region.id === previous.activeId)
      ? previous.activeId
      : (next.regions[0]?.id || null);
    next.gesture = null;
    next.redrawArmed = false;
    return next;
  }

  function nudgeActive(state, dx, dy) {
    const region = activeRegion(state);
    if (!region || state.gesture) return state;
    const size = { width: state.imageWidth, height: state.imageHeight };
    const candidate = moveRect(region.rect, dx, dy, size);
    if (!candidate || rectsEqual(candidate, region.rect)) return state;
    const next = cloneState(state);
    pushHistory(next);
    const target = next.regions.find(item => item.id === region.id);
    target.rect = candidate;
    return next;
  }

  function composePrompt(options) {
    const state = options && options.state;
    const region = activeRegion(state);
    if (!region) return { ok: false, errorKey: 'smart.psd.region.required', prompt: '', length: 0, overflow: 0 };
    const size = { width: state.imageWidth, height: state.imageHeight };
    let pct;
    try {
      pct = regionPercents(region.rect, size);
    } catch (error) {
      return {
        ok: false,
        errorKey: error.code === 'REGION_TOO_SMALL' ? 'smart.psd.region.tooSmall' : 'smart.psd.region.invalidRect',
        prompt: '', length: 0, overflow: 0,
      };
    }
    const format = options.format === 'list' || options.format === 'free' ? options.format : region.format;
    const rawText = options.text === undefined ? region.description : options.text;
    const text = String(rawText == null ? '' : rawText).trim();
    const prefix = `仅选择横向 ${pct.left}%–${pct.right}%、纵向 ${pct.top}%–${pct.bottom}% 内的对象，排除外侧同类。`;
    let prompt;
    let requiredTargets;
    let countKnown;

    if (format === 'list') {
      const items = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
      if (!items.length) {
        return {
          ok: false,
          errorKey: 'smart.psd.region.listRequired',
          prompt: '', length: 0, overflow: 0,
          requiredTargets: 0, countKnown: true, format,
        };
      }
      const joined = items.length === 1 ? items[0] : items.join('、');
      prompt = `${prefix}将${joined}${items.length > 1 ? '分别' : ''}拆为${items.length}个独立透明图层，保留原位和边缘，补全移除处背景，其他元素留在底图。`;
      requiredTargets = items.length;
      countKnown = true;
    } else if (!text) {
      prompt = `以图片左上角为原点，仅提取横向 ${pct.left}%–${pct.right}%、纵向 ${pct.top}%–${pct.bottom}% 区域中心的完整主体为一个透明图层。保留原位和边缘，补全移除处背景，其他元素留在底图。`;
      requiredTargets = 1;
      countKnown = true;
    } else {
      prompt = `${prefix}${text}`;
      requiredTargets = 1;
      countKnown = false;
    }
    const length = prompt.length;
    if (length > PROMPT_LIMIT) {
      return {
        ok: false,
        errorKey: 'smart.psd.region.promptTooLong',
        prompt,
        length,
        overflow: length - PROMPT_LIMIT,
        requiredTargets,
        countKnown,
        format,
        regionPercents: pct,
      };
    }
    return {
      ok: true,
      prompt,
      length,
      overflow: 0,
      requiredTargets,
      countKnown,
      format,
      regionPercents: pct,
    };
  }

  function validateMaxImages(meta, maxImages) {
    if (!meta || !meta.ok) {
      return { ok: false, errorKey: meta && meta.errorKey || 'smart.psd.region.required' };
    }
    if (maxImages === undefined) {
      return {
        ok: true,
        warningKey: meta.countKnown ? 'smart.psd.region.maxImagesUnknown' : 'smart.psd.region.freeCountHint',
        requiredMax: meta.countKnown ? meta.requiredTargets + 1 : null,
      };
    }
    if (!Number.isInteger(maxImages) || maxImages < 2 || maxImages > 100) {
      return { ok: false, errorKey: 'smart.psd.region.maxImagesInvalid' };
    }
    if (!meta.countKnown) {
      return { ok: true, warningKey: 'smart.psd.region.freeCountHint', requiredMax: null };
    }
    const requiredMax = meta.requiredTargets + 1;
    if (maxImages < requiredMax) {
      return {
        ok: false,
        errorKey: 'smart.psd.region.maxImagesShort',
        requiredMax,
        maxImages,
        requiredTargets: meta.requiredTargets,
      };
    }
    return { ok: true, warningKey: null, requiredMax, maxImages };
  }

  function validateSubmission(state, options) {
    const meta = composePrompt({ state });
    if (!meta.ok) return meta;
    const limit = validateMaxImages(meta, options && options.maxImages);
    if (!limit.ok) {
      return { ...meta, ...limit, ok: false, prompt: meta.prompt };
    }
    return { ...meta, ...limit, ok: true };
  }

  /*
   * P4-06：把输出画布上的图层包围盒换回原图坐标并粗判是否落在框内。
   * 只做位置候选提示，不读取图层名称/图片像素，不修改 psd/layers，也不代表前景或背景质量。
   */
  function mapOutputLayerToSource(layer, outputSize, sourceSize) {
    if (!layer || typeof layer !== 'object' || !validSize(outputSize) || !validSize(sourceSize)) return null;
    const x = Number(layer.x);
    const y = Number(layer.y);
    const width = Number(layer.width);
    const height = Number(layer.height);
    if (layer.x == null || layer.y == null || layer.width == null || layer.height == null) return null;
    if (![x, y, width, height].every(Number.isFinite) || width <= 0 || height <= 0) return null;
    const scaleX = sourceSize.width / outputSize.width;
    const scaleY = sourceSize.height / outputSize.height;
    const x0 = x * scaleX;
    const y0 = y * scaleY;
    const x1 = (x + width) * scaleX;
    const y1 = (y + height) * scaleY;
    const tolerance = 0.5;
    return {
      rect: [x0, y0, x1, y1],
      center: { x: (x0 + x1) / 2, y: (y0 + y1) / 2 },
      fullCanvas: Math.abs(x) <= tolerance && Math.abs(y) <= tolerance &&
        Math.abs((x + width) - outputSize.width) <= tolerance &&
        Math.abs((y + height) - outputSize.height) <= tolerance,
    };
  }

  function reviewPsdResult(psd, region) {
    const empty = {
      state: 'unverified', reason: '', foregroundCount: 0, insideCount: 0,
      outsideCount: 0, unverifiedCount: 0, candidates: [], outsideLayerIds: [],
    };
    const rect = Array.isArray(region?.rect) ? region.rect : null;
    const sourceSize = region ? { width: Number(region.imageWidth), height: Number(region.imageHeight) } : null;
    const layers = Array.isArray(psd?.layers) ? psd.layers : [];
    if (!validRect(rect) || !validSize(sourceSize)) return { ...empty, reason: 'invalidRegion' };
    if (!validSize(psd?.size)) return { ...empty, reason: 'missingOutputSize' };
    if (!layers.length) return { ...empty, reason: 'noLayers' };
    const hasBaseMarker = layers.some(layer => layer?.isBase === true);
    const foreground = layers.filter((layer, index) => hasBaseMarker ? layer?.isBase !== true : index !== 0);
    if (!foreground.length) return { ...empty, reason: 'noForeground' };
    let insideCount = 0;
    let outsideCount = 0;
    let unverifiedCount = 0;
    const candidates = [];
    const outsideLayerIds = [];
    foreground.forEach(layer => {
      const mapped = mapOutputLayerToSource(layer, psd.size, sourceSize);
      if (!mapped || mapped.fullCanvas) {
        unverifiedCount += 1;
        return;
      }
      if (pointInRect(rect, mapped.center)) {
        insideCount += 1;
        candidates.push({ id: String(layer?.id || ''), center: mapped.center, rect: mapped.rect });
      } else {
        outsideCount += 1;
        outsideLayerIds.push(String(layer?.id || ''));
      }
    });
    const result = {
      ...empty,
      foregroundCount: foreground.length,
      insideCount,
      outsideCount,
      unverifiedCount,
      candidates,
      outsideLayerIds,
    };
    if (unverifiedCount > 0) return { ...result, state: 'unverified', reason: 'unverifiedGeometry' };
    if (insideCount === 0) return { ...result, state: outsideCount > 0 ? 'mixed' : 'unverified', reason: 'noInsideCenter' };
    if (outsideCount > 0) return { ...result, state: 'mixed', reason: 'outsideLayersPresent' };
    return { ...result, state: 'candidates', reason: 'centersInside' };
  }

  // 多框合成：每个框一段，写明编号 + 百分比位置 + 该框说明，最后统一要求一次拆分。
  function composeMultiPrompt(state) {
    const size = { width: state.imageWidth, height: state.imageHeight };
    const regions = (state.regions || []).slice().sort((a, b) => a.ordinal - b.ordinal);
    const invalid = { ok: false, prompt: '', length: 0, overflow: 0, requiredTargets: 0, countKnown: false };
    if (!regions.length) return { ...invalid, errorKey: 'smart.psd.region.required' };
    const blocks = [];
    let required = 0;
    let countKnown = true;
    for (const region of regions) {
      let pct;
      try {
        pct = regionPercents(region.rect, size);
      } catch (error) {
        return {
          ...invalid,
          errorKey: error.code === 'REGION_TOO_SMALL' ? 'smart.psd.region.tooSmall' : 'smart.psd.region.invalidRect',
          failedRegionId: region.id,
        };
      }
      const text = String(region.description || '').trim();
      if (region.format === 'list') {
        const items = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
        if (!items.length) return { ...invalid, errorKey: 'smart.psd.region.listRequired', failedRegionId: region.id };
        required += items.length;
      } else if (!text) {
        // 空描述＝中心主体 1 个，数量可知（与单框同口径）
        required += 1;
      } else {
        required += 1;
        countKnown = false;  // 自由描述不按标点猜数量
      }
      const headline = `区域${region.ordinal}：横向 ${pct.left}%–${pct.right}%，纵向 ${pct.top}%–${pct.bottom}%。`;
      blocks.push(headline + (text ? text : '提取该区域中心的完整主体。'));
    }
    const prompt = [
      '按照下列编号区域分别提取指定元素：',
      ...blocks,
      '各区域目标分别拆为独立透明图层，保留原位和边缘，补全移除处背景，其他未指定内容留在同一底图。',
    ].join('\n');
    const length = prompt.length;
    if (length > PROMPT_LIMIT) {
      return {
        ok: false,
        errorKey: 'smart.psd.region.promptTooLong',
        prompt, length, overflow: length - PROMPT_LIMIT,
        requiredTargets: required, countKnown,
      };
    }
    return {
      ok: true,
      errorKey: '',
      prompt, length, overflow: 0,
      requiredTargets: required,
      countKnown,
      regionCount: regions.length,
    };
  }

  // 多框提交校验：合成提示词 + 张数下限（含底图）。与单框 validateSubmission 同口径。
  function validateMultiSubmission(state, options) {
    const meta = composeMultiPrompt(state);
    if (!meta.ok) return meta;
    const limit = validateMaxImages(meta, options && options.maxImages);
    if (!limit.ok) {
      return { ...meta, ...limit, ok: false, prompt: meta.prompt };
    }
    return { ...meta, ...limit, ok: true };
  }

  // 多框位置初核：每个选区各自判一次，聚合后交给界面。不改图层、不猜归属。
  function reviewMultiResult(psd, regions) {
    const list = (regions || []).filter(region => region && Array.isArray(region.rect));
    if (!list.length) return null;
    const items = list.map(region => {
      const review = reviewPsdResult(psd, region);
      return {
        ordinal: Number(region.ordinal) || 1,
        state: review.state,
        insideCount: review.insideCount,
        foregroundCount: review.foregroundCount,
      };
    });
    const withCandidates = items.filter(item => item.insideCount > 0).length;
    return {
      multi: true,
      total: items.length,
      withCandidates,
      items,
      state: withCandidates === items.length ? 'candidates' : (withCandidates > 0 ? 'mixed' : 'unverified'),
    };
  }

  return {
    PROMPT_LIMIT,
    MAX_REGIONS,
    HISTORY_LIMIT,
    HANDLES,
    validPoint,
    validSize,
    validRect,
    clampPoint,
    createDraftRect,
    rectWidth,
    rectHeight,
    rectsEqual,
    moveRect,
    resizeRect,
    pointInRect,
    sourceToClient,
    clientToSource,
    projectRect,
    nearestHandle,
    rasterCropRect,
    formatPercent,
    regionPercents,
    createState,
    resetSession,
    activeRegion,
    selectRegion,
    armRedraw,
    disarmRedraw,
    beginDraw,
    beginMove,
    beginResize,
    updateGesture,
    cancelGesture,
    commitGesture,
    setDescription,
    setFormat,
    deleteActive,
    clearRegions,
    undo,
    nudgeActive,
    composePrompt,
    composeMultiPrompt,
    validateMultiSubmission,
    reviewMultiResult,
    regionConflict,
    canAddRegion,
    clearRejection,
    MAX_REGIONS_CEILING,
    validateMaxImages,
    validateSubmission,
    mapOutputLayerToSource,
    reviewPsdResult,
  };
});
