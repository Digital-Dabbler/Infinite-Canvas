/*
 * P4 第一轮隔离交互视图：真实预览容器、选区、缩略图、键盘与本地文本校验。
 * 本文件不包含网络、上传、任务或生成入口；只供离线测试壳实例化。
 */
(function (root) {
  'use strict';

  const R = root.PsdRegions;
  function circled(value) {
    const n = Number(value);
    if (Number.isInteger(n) && n >= 1 && n <= 20) return String.fromCodePoint(0x2460 + n - 1);
    return String(n);
  }

  function mount(options) {
    if (!R) throw new Error('PsdRegions must load before PsdRegionView.mount');
    const opts = options || {};
    const doc = opts.document || root.document;
    if (!doc) throw new Error('A document is required to mount the region prototype');
    const modal = opts.modal;
    const stage = opts.stage;
    const image = opts.image;
    const overlay = opts.overlay;
    const panel = opts.panel;
    const thumbnails = opts.thumbnails;
    const emptyHint = opts.emptyHint;
    const inputWrap = opts.inputWrap;
    const textarea = opts.textarea;
    const controls = opts.controls;
    const listMode = opts.listMode;
    const counter = opts.counter;
    const warning = opts.warning;
    const note = opts.note;
    const details = opts.previewDetails;
    const previewText = opts.previewText;
    const redrawButton = opts.redrawButton;
    const undoButton = opts.undoButton;
    const clearButton = opts.clearButton;
    const runButton = opts.runButton;
    const regionModeButton = opts.regionModeButton;
    const previewOnly = opts.previewOnly === true;
    if (!modal || !stage || !image || !overlay || !panel || !thumbnails || !inputWrap || !textarea || !runButton) {
      throw new Error('Missing required prototype DOM elements');
    }
    const MODE_CLASSES = ['is-region-mode', 'is-region-moving', 'is-region-resizing', 'is-region-resizing-ne', 'is-region-resizing-sw', 'is-panning'];

    let state = null;
    let isActive = false;
    let destroyed = false;
    let sourceUrl = '';
    let loadSession = 0;
    let completedLoadSession = 0;
    let loadFailed = false;
    let lastPreview = null;
    let gesturePointerId = null;
    let pan = null;
    let view = { scale: 1, x: 0, y: 0, fit: 1, zoomRatio: 1 };
    let viewHasTransform = false;
    let resizeObserver = null;
    let previousBox = { width: 0, height: 0 };

    function tr(key, fallback) {
      let value = key;
      if (typeof opts.translate === 'function') value = opts.translate(key);
      else if (root.StudioI18n && typeof root.StudioI18n.t === 'function') value = root.StudioI18n.t(key);
      if (!value || value === key) return fallback === undefined ? key : fallback;
      return value;
    }

    function fail(key, vars) {
      let text = tr(key, key);
      if (vars) {
        for (const [name, value] of Object.entries(vars)) text = text.split(`{${name}}`).join(String(value));
      }
      return text;
    }

    function isEditableTarget(target) {
      if (!target || target.nodeType !== 1) return false;
      if (target.isContentEditable) return true;
      const tag = target.tagName ? target.tagName.toUpperCase() : '';
      return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
    }

    function stageBox() {
      return {
        width: Math.max(40, stage.clientWidth - 2),
        height: Math.max(40, stage.clientHeight - 2),
      };
    }

    function applyTransform() {
      image.style.transform = `translate(${view.x}px, ${view.y}px) scale(${view.scale})`;
    }

    function fitPreview() {
      const naturalW = Number(image.naturalWidth) || 0;
      const naturalH = Number(image.naturalHeight) || 0;
      if (naturalW <= 0 || naturalH <= 0) return;
      const box = stageBox();
      const fit = Math.min(box.width / naturalW, box.height / naturalH);
      view.fit = fit;
      view.scale = fit;
      view.zoomRatio = 1;
      view.x = (box.width - naturalW * fit) / 2;
      view.y = (box.height - naturalH * fit) / 2;
      previousBox = box;
      applyTransform();
      viewHasTransform = true;
    }

    function syncViewFromRenderedImage() {
      if (!state || destroyed) return;
      const naturalW = Number(image.naturalWidth) || 0;
      const naturalH = Number(image.naturalHeight) || 0;
      if (!(naturalW > 0) || !(naturalH > 0)) return;
      const imageBox = image.getBoundingClientRect();
      const stageRect = stage.getBoundingClientRect();
      if (!(imageBox.width > 0) || !(imageBox.height > 0)) return;
      const box = stageBox();
      const fit = Math.min(box.width / naturalW, box.height / naturalH);
      const scale = imageBox.width / naturalW;
      if (!Number.isFinite(scale) || scale <= 0) return;
      view.fit = fit;
      view.scale = scale;
      view.zoomRatio = scale / fit;
      view.x = imageBox.left - stageRect.left - (Number(stage.clientLeft) || 0);
      view.y = imageBox.top - stageRect.top - (Number(stage.clientTop) || 0);
      previousBox = box;
      viewHasTransform = true;
    }

    function zoomAt(clientX, clientY, factor) {
      const naturalW = Number(image.naturalWidth) || 0;
      const naturalH = Number(image.naturalHeight) || 0;
      if (naturalW <= 0 || naturalH <= 0) return;
      const rect = stage.getBoundingClientRect();
      const px = clientX - rect.left;
      const py = clientY - rect.top;
      const minScale = view.fit * 0.5;
      const maxScale = view.fit * 8;
      const next = Math.max(minScale, Math.min(maxScale, view.scale * factor));
      if (next === view.scale) return;
      const contentX = (px - view.x) / view.scale;
      const contentY = (py - view.y) / view.scale;
      view.scale = next;
      view.zoomRatio = view.scale / view.fit;
      view.x = px - contentX * next;
      view.y = py - contentY * next;
      applyTransform();
      renderOverlay();
    }

    function handleStageResize() {
      if (!isActive || !state || destroyed) return;
      const box = stageBox();
      if (box.width === previousBox.width && box.height === previousBox.height) return;
      const interrupted = Boolean(state.gesture);
      if (interrupted || pan) {
        if (state.gesture) state = R.cancelGesture(state);
        const pointerIds = [gesturePointerId, pan && pan.pointerId].filter(id => id != null);
        gesturePointerId = null;
        pan = null;
        stage.classList.remove('is-panning');
        clearModeClasses();
        for (const pointerId of pointerIds) releasePointer(pointerId);
      }
      if (!Number.isFinite(view.fit) || view.fit <= 0) {
        fitPreview();
        if (interrupted) refreshAll({ syncText: true });
        else renderOverlay();
        return;
      }
      if (Math.abs(view.zoomRatio - 1) < 1e-6) {
        fitPreview();
        if (interrupted) refreshAll({ syncText: true });
        else renderOverlay();
        return;
      }
      const centerX = (previousBox.width / 2 - view.x) / view.scale;
      const centerY = (previousBox.height / 2 - view.y) / view.scale;
      const naturalW = image.naturalWidth;
      const naturalH = image.naturalHeight;
      const fit = Math.min(box.width / naturalW, box.height / naturalH);
      const scale = fit * view.zoomRatio;
      view.fit = fit;
      view.scale = scale;
      view.x = box.width / 2 - centerX * scale;
      view.y = box.height / 2 - centerY * scale;
      previousBox = box;
      applyTransform();
      if (interrupted) refreshAll({ syncText: true });
      else renderOverlay();
    }

    function imageRectClient() {
      if (!image || image.naturalWidth <= 0 || image.naturalHeight <= 0) return null;
      const rect = image.getBoundingClientRect();
      if (!(rect.width > 0) || !(rect.height > 0)) return null;
      return { left: rect.left, top: rect.top, width: rect.width, height: rect.height };
    }

    function overlayImageRect() {
      const imgRect = imageRectClient();
      if (!imgRect) return null;
      const overlayRect = overlay.getBoundingClientRect();
      return {
        left: imgRect.left - overlayRect.left,
        top: imgRect.top - overlayRect.top,
        width: imgRect.width,
        height: imgRect.height,
      };
    }

    function size() {
      return state ? { width: state.imageWidth, height: state.imageHeight } : { width: 0, height: 0 };
    }

    function sourcePointFromClient(clientX, clientY, clampToImage) {
      const imgRect = imageRectClient();
      if (!state || !imgRect) return null;
      const point = R.clientToSource({ x: clientX, y: clientY }, imgRect, size());
      if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) return null;
      if (!clampToImage && (point.x < 0 || point.y < 0 || point.x > state.imageWidth || point.y > state.imageHeight)) return null;
      return point;
    }

    function projectActiveToOverlay(regionOrRect) {
      const rect = Array.isArray(regionOrRect) ? regionOrRect : (regionOrRect && regionOrRect.rect);
      if (!rect) return null;
      const imageBox = overlayImageRect();
      if (!imageBox) return null;
      return R.projectRect(rect, imageBox, size());
    }

    function clearChildren(element) {
      if (!element) return;
      while (element.firstChild) element.removeChild(element.firstChild);
    }

    function clearModeClasses() {
      stage.classList.remove('is-region-moving', 'is-region-resizing', 'is-region-resizing-ne', 'is-region-resizing-sw');
    }

    function handleHitRadius(projected) {
      const minSide = Math.min(projected.width, projected.height);
      return Math.max(4, Math.min(12, minSide * 0.25));
    }

    function setGestureCursor() {
      clearModeClasses();
      if (!state || !state.gesture) return;
      if (state.gesture.kind === 'move') stage.classList.add('is-region-moving');
      if (state.gesture.kind === 'resize') {
        stage.classList.add('is-region-resizing');
        if (state.gesture.handle === 'ne' || state.gesture.handle === 'sw') stage.classList.add('is-region-resizing-ne');
        if (state.gesture.handle === 'sw') stage.classList.add('is-region-resizing-sw');
      }
    }

    function hoverCursor(clientX, clientY) {
      if (!isActive || !state || state.gesture || pan) return;
      const active = R.activeRegion(state);
      if (!active) return;
      const overlayRect = overlay.getBoundingClientRect();
      const projected = projectActiveToOverlay(active);
      if (!projected) return;
      const local = { x: clientX - overlayRect.left, y: clientY - overlayRect.top };
      const handle = R.nearestHandle(projected, local, handleHitRadius(projected));
      clearModeClasses();
      if (handle) {
        stage.classList.add('is-region-resizing');
        if (handle === 'ne' || handle === 'sw') stage.classList.add('is-region-resizing-ne');
        if (handle === 'sw') stage.classList.add('is-region-resizing-sw');
        return;
      }
      const source = sourcePointFromClient(clientX, clientY, false);
      if (source && R.pointInRect(active.rect, source)) stage.classList.add('is-region-moving');
    }

    function releasePointer(pointerId) {
      if (pointerId == null) return;
      try {
        if (stage.hasPointerCapture && stage.hasPointerCapture(pointerId)) stage.releasePointerCapture(pointerId);
      } catch (_) { /* pointer capture may already be gone */ }
    }

    function cancelInteraction() {
      const activePointer = gesturePointerId;
      gesturePointerId = null;
      if (state && (state.gesture || state.redrawArmed)) state = R.cancelGesture(state);
      pan = null;
      stage.classList.remove('is-panning');
      clearModeClasses();
      releasePointer(activePointer);
    }

    function resetTransform() {
      view = { scale: 1, x: 0, y: 0, fit: 1, zoomRatio: 1 };
      previousBox = { width: 0, height: 0 };
      viewHasTransform = false;
      image.style.transform = '';
    }

    function resetViewOnly() {
      view = { scale: 1, x: 0, y: 0, fit: 1, zoomRatio: 1 };
      previousBox = { width: 0, height: 0 };
      viewHasTransform = false;
    }

    function clearState() {
      loadSession += 1;
      sourceUrl = '';
      loadFailed = false;
      lastPreview = null;
      state = null;
      gesturePointerId = null;
      pan = null;
      clearChildren(thumbnails);
      clearChildren(overlay);
      textarea.value = '';
      if (details) details.open = false;
      if (previewText) previewText.textContent = '';
      stage.classList.remove('is-panning', ...MODE_CLASSES);
      resetTransform();
      refreshAll({ syncText: true });
    }

    function reset() {
      cancelInteraction();
      image.removeAttribute('src');
      clearState();
    }

    function loadSource(url) {
      if (destroyed) return;
      if (!url) {
        reset();
        return;
      }
      cancelInteraction();
      const session = ++loadSession;
      sourceUrl = String(url);
      loadFailed = false;
      lastPreview = null;
      state = null;
      clearChildren(thumbnails);
      clearChildren(overlay);
      textarea.value = '';
      if (details) details.open = false;
      if (previewText) previewText.textContent = '';
      if (isActive) resetTransform();
      else resetViewOnly();
      image.src = sourceUrl;
      if (image.complete) {
        if (Number(image.naturalWidth) > 0) finishLoad(session);
        else if (image.getAttribute('src')) loadFailed = true;
      }
      refreshAll({ syncText: true });
    }

    function finishLoad(session) {
      if (session !== loadSession || session === completedLoadSession || destroyed) return;
      completedLoadSession = session;
      if (!(image.naturalWidth > 0) || !(image.naturalHeight > 0)) {
        loadFailed = true;
        state = null;
        refreshAll({ syncText: true });
        return;
      }
      loadFailed = false;
      state = R.createState({
        imageWidth: image.naturalWidth,
        imageHeight: image.naturalHeight,
        maxRegions: options && options.maxRegions ? options.maxRegions : R.MAX_REGIONS,
      });
      if (isActive) fitPreview();
      else viewHasTransform = false;
      refreshAll({ syncText: true });
      if (state && state.rejection) fail(`smart.psd.region.rejected.${state.rejection}`);
      if (isActive) stage.focus({ preventScroll: true });
    }

    function onImageLoad() {
      if (destroyed) return;
      finishLoad(loadSession);
    }

    function onImageError() {
      if (destroyed) return;
      loadFailed = true;
      state = null;
      clearChildren(overlay);
      clearChildren(thumbnails);
      refreshAll({ syncText: true });
    }

    function active() {
      return R.activeRegion(state);
    }

    function setActive(flag) {
      const next = Boolean(flag);
      if (!next) cancelInteraction();
      isActive = next;
      stage.classList.toggle('is-region-mode', isActive);
      overlay.hidden = !isActive;
      panel.hidden = !isActive;
      if (regionModeButton) {
        regionModeButton.classList.toggle('active', isActive);
        regionModeButton.setAttribute('aria-pressed', isActive ? 'true' : 'false');
      }
      if (isActive) {
        if (state && !viewHasTransform) fitPreview();
        refreshAll({ syncText: true });
      } else {
        clearModeClasses();
        stage.classList.remove('is-panning');
        runButton.removeAttribute('aria-disabled');
      }
    }

    function ordinalText(region) {
      const value = region ? region.ordinal : (state ? state.nextOrdinal : 1);
      return circled(value);
    }

    function renderOverlay() {
      clearChildren(overlay);
      if (!isActive || !state || destroyed) return;
      const activeRegion = active();
      // 新增草稿（区别于「重画」）：新框还没有身份，原活动框此刻只是普通框。
      // 否则画第二个框时第一个框会临时消失、草稿还顶着旧编号。
      const pendingDraw = Boolean(state.gesture && state.gesture.kind === 'draw'
        && state.gesture.redraw !== true && state.maxRegions > 1);
      // 多框：先画所有非活动框（只显示编号与轮廓，可点击切换），再画当前框（带手柄）。
      if (state.maxRegions > 1) {
        for (const region of state.regions) {
          if (!pendingDraw && activeRegion && region.id === activeRegion.id) continue;
          const outline = projectActiveToOverlay(region.rect);
          if (!outline) continue;
          const box = doc.createElement('div');
          box.className = 'psd-region-box is-inactive';
          box.dataset.regionId = region.id;
          box.style.left = `${outline.left}px`;
          box.style.top = `${outline.top}px`;
          box.style.width = `${Math.max(1, outline.right - outline.left)}px`;
          box.style.height = `${Math.max(1, outline.bottom - outline.top)}px`;
          const outlineBadge = doc.createElement('span');
          outlineBadge.className = 'psd-region-badge';
          outlineBadge.textContent = ordinalText(region);
          if (outline.top < 24) {
            outlineBadge.classList.add('is-inside-top');
            outlineBadge.style.left = '4px';
            outlineBadge.style.top = '4px';
          } else {
            outlineBadge.style.left = '0px';
            outlineBadge.style.top = '-24px';
          }
          box.appendChild(outlineBadge);
          box.addEventListener('pointerdown', event => {
            // 中键留给平移：不拦截，继续冒泡到 stage。
            if (event.button !== 0) return;
            event.preventDefault();
            event.stopPropagation();
            state = R.selectRegion(state, region.id);
            refreshAll({ syncText: true });
          });
          overlay.appendChild(box);
        }
      }
      const region = activeRegion;
      let rect = null;
      let showHandles = false;
      if (state.gesture) {
        if (state.gesture.kind === 'draw') {
          if (state.gesture.preview) rect = state.gesture.preview;
          // 新增草稿还没框住任何东西时不回退画旧框，避免旧框"闪一下又回来"；
          // 单框模式仍是"再画即重画当前框"，保留原来的回落。
          else if (!pendingDraw && region) { rect = region.rect; showHandles = true; }
        } else {
          rect = state.gesture.preview || (region && region.rect);
          showHandles = Boolean(rect);
        }
      } else if (region) {
        rect = region.rect;
        showHandles = true;
      }
      if (!rect) return;
      const projected = projectActiveToOverlay(rect);
      if (!projected) return;
      const box = doc.createElement('div');
      box.className = 'psd-region-box';
      if (state.gesture && state.gesture.kind !== 'draw') box.classList.add('is-dragging');
      if (state.redrawArmed) box.classList.add('is-redrawing');
      box.dataset.regionId = (!pendingDraw && region) ? region.id : '';
      box.style.left = `${projected.left}px`;
      box.style.top = `${projected.top}px`;
      box.style.width = `${Math.max(1, projected.right - projected.left)}px`;
      box.style.height = `${Math.max(1, projected.bottom - projected.top)}px`;

      const badge = doc.createElement('span');
      badge.className = 'psd-region-badge';
      // 草稿用下一个编号（ordinalText(null) 取 state.nextOrdinal），别借用旧活动框的号。
      badge.textContent = ordinalText(pendingDraw ? null : region);
      if (projected.top < 24) {
        badge.classList.add('is-inside-top');
        badge.style.left = '4px';
        badge.style.top = '4px';
      } else {
        badge.style.left = '0px';
        badge.style.top = '-24px';
      }
      box.appendChild(badge);
      if (showHandles) {
        for (const handle of R.HANDLES) {
          const grip = doc.createElement('span');
          grip.className = `psd-region-handle handle-${handle}`;
          grip.dataset.handle = handle;
          box.appendChild(grip);
        }
      }
      overlay.appendChild(box);
    }

    function drawThumbnail(canvas, region) {
      const crop = R.rasterCropRect(region.rect, size());
      if (!crop || !(image.naturalWidth > 0)) return false;
      const ctx = canvas.getContext && canvas.getContext('2d');
      if (!ctx) return false;
      try {
        const maxSide = canvas.width;
        const ratio = Math.min(maxSide / crop.width, maxSide / crop.height);
        const drawW = Math.max(1, crop.width * ratio);
        const drawH = Math.max(1, crop.height * ratio);
        const dx = (maxSide - drawW) / 2;
        const dy = (maxSide - drawH) / 2;
        ctx.clearRect(0, 0, maxSide, maxSide);
        ctx.drawImage(image, crop.x, crop.y, crop.width, crop.height, dx, dy, drawW, drawH);
        return true;
      } catch (_) {
        return false;
      }
    }

    function bindThumbnailButton(button, region) {
      button.addEventListener('click', event => {
        event.preventDefault();
        event.stopPropagation();
        if (!state) return;
        state = R.selectRegion(state, region.id);
        refreshAll({ syncText: true });
        if (isActive) stage.focus({ preventScroll: true });
      });
    }

    function renderThumbnails() {
      clearChildren(thumbnails);
      if (!state) return;
      for (const region of state.regions) {
        const item = doc.createElement('div');
        item.className = 'psd-region-thumb' + (region.id === state.activeId ? ' is-active' : '');
        item.dataset.regionId = region.id;
        item.setAttribute('role', 'listitem');
        const select = doc.createElement('button');
        select.type = 'button';
        select.className = 'psd-region-thumb-select';
        const label = ordinalText(region);
        select.setAttribute('aria-label', `${tr('smart.psd.region.selectRegion', '选择选区')} ${label}`);
        select.title = region.description.trim() ? `${label} · ${tr('smart.psd.region.hasDescription', '已填写描述')}` : label;
        const canvas = doc.createElement('canvas');
        canvas.width = 64;
        canvas.height = 64;
        canvas.className = 'psd-region-thumb-canvas';
        canvas.setAttribute('aria-hidden', 'true');
        const drew = drawThumbnail(canvas, region);
        select.appendChild(canvas);
        const fallback = doc.createElement('span');
        fallback.className = 'psd-region-thumb-fallback';
        fallback.textContent = label;
        fallback.hidden = drew;
        select.appendChild(fallback);
        const index = doc.createElement('span');
        index.className = 'psd-region-thumb-index';
        index.textContent = label;
        select.appendChild(index);
        if (region.description.trim()) {
          const dot = doc.createElement('span');
          dot.className = 'psd-region-thumb-dot';
          dot.setAttribute('aria-hidden', 'true');
          select.appendChild(dot);
        }
        bindThumbnailButton(select, region);
        const remove = doc.createElement('button');
        remove.type = 'button';
        remove.className = 'psd-region-thumb-remove';
        remove.textContent = '×';
        remove.setAttribute('aria-label', `${tr('smart.psd.region.remove', '删除选区')} ${label}`);
        remove.title = tr('smart.psd.region.remove', '删除选区');
        remove.addEventListener('click', event => {
          event.preventDefault();
          event.stopPropagation();
          if (!state) return;
          state = R.selectRegion(state, region.id);
          state = R.deleteActive(state);
          refreshAll({ syncText: true });
          if (isActive) stage.focus({ preventScroll: true });
        });
        item.appendChild(select);
        item.appendChild(remove);
        thumbnails.appendChild(item);
      }
    }

    function currentMaxImages() {
      if (typeof opts.getMaxImages !== 'function') return undefined;
      try { return opts.getMaxImages(); } catch (_) { return undefined; }
    }

    function validationResult() {
      if (!state) {
        return {
          ok: false,
          errorKey: loadFailed ? 'smart.psd.region.imageUnavailable' : 'smart.psd.region.required',
          prompt: '', length: 0, overflow: 0,
        };
      }
      const region = active();
      if (!region) {
        return {
          ok: false,
          errorKey: loadFailed ? 'smart.psd.region.imageUnavailable' : 'smart.psd.region.required',
          prompt: '', length: 0, overflow: 0,
        };
      }
      if (state.gesture) {
        return {
          ok: false,
          errorKey: 'smart.psd.region.dragging',
          prompt: '', length: 0, overflow: 0,
        };
      }
      if (state.redrawArmed) {
        return {
          ok: false,
          errorKey: 'smart.psd.region.redrawArmed',
          prompt: '', length: 0, overflow: 0,
        };
      }
      // 多框时按全部选区校验：张数下限要把每个框的目标都算进来，
      // 否则界面上按钮可用、提交时才被拦住。
      if (state.maxRegions > 1 && state.regions.length > 1
          && typeof R.validateMultiSubmission === 'function') {
        return R.validateMultiSubmission(state, { maxImages: currentMaxImages() });
      }
      const meta = R.composePrompt({ state, text: region.description, format: region.format });
      const limit = R.validateMaxImages(meta, currentMaxImages());
      if (!limit.ok) return { ...meta, ...limit, ok: false };
      return { ...meta, ...limit, ok: true };
    }

    function setText(el, text) {
      if (!el) return;
      el.textContent = text;
    }

    function refreshValidation() {
      const region = active();
      const result = validationResult();
      if (region && details) details.hidden = false;
      if (!region && details) {
        details.hidden = true;
        details.open = false;
      }
      if (counter) {
        const length = (region && result.length) || 0;
        counter.textContent = `${length} / ${R.PROMPT_LIMIT}`;
        counter.classList.toggle('is-over', Boolean(result.overflow > 0));
      }
      let message = '';
      let tone = 'hint';
      if (result.errorKey) {
        tone = 'error';
        if (result.errorKey === 'smart.psd.region.promptTooLong') {
          message = fail('smart.psd.region.promptTooLong', { n: result.overflow });
        } else if (result.errorKey === 'smart.psd.region.maxImagesShort') {
          message = fail('smart.psd.region.maxImagesShort', { n: result.requiredMax, current: result.maxImages });
        } else {
          message = tr(result.errorKey, result.errorKey);
        }
      } else if (result.warningKey) {
        message = tr(result.warningKey, result.warningKey);
      }
      if (warning) {
        warning.textContent = message;
        warning.dataset.tone = message ? tone : '';
        warning.setAttribute('role', tone === 'error' ? 'alert' : 'status');
      }
      if (isActive) {
        runButton.disabled = !result.ok;
        runButton.setAttribute('aria-disabled', result.ok ? 'false' : 'true');
      } else {
        runButton.removeAttribute('aria-disabled');
      }
      if (previewText) previewText.textContent = region ? (result.prompt || '') : '';
      if (note) note.hidden = !isActive;
    }

    function refreshAll(refreshOptions) {
      if (destroyed) return;
      const syncText = Boolean(refreshOptions && refreshOptions.syncText);
      const region = active();
      if (inputWrap) inputWrap.hidden = !region;
      if (controls) controls.hidden = !region;
      if (emptyHint) emptyHint.hidden = Boolean(region);
      if (textarea) {
        textarea.disabled = !region;
        const isList = Boolean(region && region.format === 'list');
        textarea.placeholder = isList
          ? tr('smart.psd.region.listPlaceholder', '每行填一个对象，例如：\n鲤鱼\nK\n仙鹤\n福娃')
          : tr('smart.psd.region.promptPlaceholder', '可选填框内要拆出的对象；留空时优先提取框中心主体。');
        if (syncText) textarea.value = region ? region.description : '';
      }
      if (listMode) {
        listMode.checked = Boolean(region && region.format === 'list');
        listMode.disabled = !region;
      }
      const busy = Boolean(state && (state.gesture || state.redrawArmed));
      if (redrawButton) redrawButton.disabled = !region || !state || Boolean(state.gesture) || !isActive;
      if (undoButton) undoButton.disabled = !state || !state.history.length || busy || !isActive;
      if (clearButton) clearButton.disabled = !state || !state.regions.length || busy || !isActive;
      stage.setAttribute('aria-label', region
        ? fail('smart.psd.region.activeStageLabel', { n: ordinalText(region) })
        : tr('smart.psd.region.stageLabel', '待拆分图片预览，框选模式'));
      renderOverlay();
      renderThumbnails();
      refreshValidation();
    }

    function refreshLiveGesture() {
      renderOverlay();
      refreshValidation();
    }

    function startPan(event) {
      if (!isActive || !state || state.gesture || pan) return;
      event.preventDefault();
      event.stopPropagation();
      pan = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        originX: view.x,
        originY: view.y,
      };
      stage.classList.add('is-panning');
      try { stage.setPointerCapture(event.pointerId); } catch (_) {}
    }

    function finishPan(event) {
      if (!pan || (event && event.pointerId !== pan.pointerId)) return;
      const pointerId = pan.pointerId;
      pan = null;
      stage.classList.remove('is-panning');
      releasePointer(pointerId);
    }

    function onPointerDown(event) {
      if (!isActive || destroyed) return;
      if (event.button === 1) { startPan(event); return; }
      if (event.button !== 0 || !state || pan) return;
      if (gesturePointerId != null) return;
      const source = sourcePointFromClient(event.clientX, event.clientY, false);
      if (!source) return;
      event.preventDefault();
      event.stopPropagation();
      let next = state;
      if (state.redrawArmed) {
        next = R.beginDraw(state, source);
      } else {
        const region = active();
        if (region) {
          const overlayRect = overlay.getBoundingClientRect();
          const projected = projectActiveToOverlay(region);
          const localPoint = { x: event.clientX - overlayRect.left, y: event.clientY - overlayRect.top };
          const handle = projected ? R.nearestHandle(projected, localPoint, handleHitRadius(projected)) : null;
          if (handle) next = R.beginResize(state, handle, source);
          else if (R.pointInRect(region.rect, source)) next = R.beginMove(state, source);
          else next = R.beginDraw(state, source);
        } else {
          next = R.beginDraw(state, source);
        }
      }
      if (!next || !next.gesture) return;
      state = next;
      gesturePointerId = event.pointerId;
      try { stage.setPointerCapture(event.pointerId); } catch (_) {}
      stage.focus({ preventScroll: true });
      setGestureCursor();
      refreshAll({ syncText: false });
    }

    function onPointerMove(event) {
      if (!isActive || destroyed) return;
      if (pan && event.pointerId === pan.pointerId) {
        event.preventDefault();
        view.x = pan.originX + (event.clientX - pan.startX);
        view.y = pan.originY + (event.clientY - pan.startY);
        applyTransform();
        renderOverlay();
        return;
      }
      if (state && state.gesture && event.pointerId === gesturePointerId) {
        event.preventDefault();
        const source = sourcePointFromClient(event.clientX, event.clientY, true);
        if (!source) return;
        const updated = R.updateGesture(state, source);
        if (updated !== state) {
          state = updated;
          refreshLiveGesture();
        }
        return;
      }
      hoverCursor(event.clientX, event.clientY);
    }

    function finishGesture(event, allowCommit) {
      if (gesturePointerId == null || !event || event.pointerId !== gesturePointerId) return;
      const pointerId = gesturePointerId;
      gesturePointerId = null;
      releasePointer(pointerId);
      if (!state || !state.gesture) return;
      if (allowCommit) {
        const source = sourcePointFromClient(event.clientX, event.clientY, true);
        if (source) state = R.updateGesture(state, source);
        state = R.commitGesture(state);
      } else {
        state = R.cancelGesture(state);
      }
      clearModeClasses();
      refreshAll({ syncText: true });
    }

    function onPointerUp(event) {
      if (pan && event.pointerId === pan.pointerId) { finishPan(event); return; }
      finishGesture(event, true);
    }

    function onPointerCancel(event) {
      if (pan && event.pointerId === pan.pointerId) { finishPan(event); return; }
      finishGesture(event, false);
    }

    function onLostCapture(event) {
      if (pan && event.pointerId === pan.pointerId) finishPan(event);
      else if (gesturePointerId === event.pointerId) finishGesture(event, false);
    }

    function onWheel(event) {
      if (!isActive || !state) return;
      event.preventDefault();
      event.stopPropagation();
      if (state.gesture || pan) return;
      zoomAt(event.clientX, event.clientY, event.deltaY < 0 ? 1.15 : 1 / 1.15);
    }

    function onDoubleClick(event) {
      if (!isActive) return;
      event.preventDefault();
      event.stopPropagation();
      if (!state || state.gesture) return;
      fitPreview();
      renderOverlay();
    }

    function onAuxClick(event) {
      if (isActive && event.button === 1) event.preventDefault();
    }

    function onWindowBlur() {
      if (isActive) {
        cancelInteraction();
        refreshAll({ syncText: true });
      }
    }

    function onModalKeyDown(event) {
      if (destroyed || event.isComposing || event.keyCode === 229) return;
      const key = event.key;
      const editable = isEditableTarget(event.target);
      if (key === 'Escape') {
        if (state && state.gesture) {
          event.preventDefault();
          event.stopImmediatePropagation();
          cancelInteraction();
          refreshAll({ syncText: true });
          return;
        }
        if (state && state.redrawArmed) {
          event.preventDefault();
          event.stopImmediatePropagation();
          state = R.disarmRedraw(state);
          refreshAll({ syncText: true });
        }
        return;
      }
      if (!isActive || !state) return;
      const withMod = event.ctrlKey || event.metaKey;
      if (withMod && !event.altKey && !event.shiftKey && String(key).toLowerCase() === 'z') {
        if (editable) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        if (!state.gesture && state.history.length) {
          state = R.undo(state);
          refreshAll({ syncText: true });
        }
        return;
      }
      if (!editable && (key === 'Delete' || key === 'Backspace')) {
        if (!state.activeId || state.gesture) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        state = R.deleteActive(state);
        refreshAll({ syncText: true });
        return;
      }
      if (!editable && event.target === stage && /^Arrow(Left|Right|Up|Down)$/.test(key)) {
        const step = event.shiftKey ? 10 : 1;
        const dx = key === 'ArrowLeft' ? -step : (key === 'ArrowRight' ? step : 0);
        const dy = key === 'ArrowUp' ? -step : (key === 'ArrowDown' ? step : 0);
        event.preventDefault();
        event.stopImmediatePropagation();
        const moved = R.nudgeActive(state, dx, dy);
        if (moved !== state) {
          state = moved;
          refreshAll({ syncText: false });
        }
      }
    }

    function onTextInput() {
      if (!state || !active()) return;
      state = R.setDescription(state, textarea.value);
      refreshAll({ syncText: false });
    }

    function onListModeChange() {
      if (!state || !active()) return;
      state = R.setFormat(state, listMode.checked ? 'list' : 'free');
      refreshAll({ syncText: false });
    }

    function onRedrawClick() {
      if (!state || !active() || state.gesture) return;
      state = R.armRedraw(state);
      refreshAll({ syncText: true });
      if (isActive) stage.focus({ preventScroll: true });
    }

    function onUndoClick() {
      if (!state || state.gesture) return;
      if (!state.history.length) { refreshAll({ syncText: false }); return; }
      state = R.undo(state);
      refreshAll({ syncText: true });
      if (isActive) stage.focus({ preventScroll: true });
    }

    function onClearClick() {
      if (!state || state.gesture) return;
      state = R.clearRegions(state);
      refreshAll({ syncText: true });
      if (isActive) stage.focus({ preventScroll: true });
    }

    function onRunClick(event) {
      event.preventDefault();
      if (!isActive) return;
      const result = validationResult();
      if (!result.ok) return;
      lastPreview = { ...result };
      if (previewText) previewText.textContent = result.prompt;
      if (details) details.open = true;
      if (typeof opts.onPreview === 'function') opts.onPreview(lastPreview);
    }

    let resizeFrame = 0;
    function queueResize() {
      if (resizeFrame) return;
      resizeFrame = root.requestAnimationFrame(() => {
        resizeFrame = 0;
        if (destroyed) return;
        handleStageResize();
      });
    }

    image.addEventListener('load', onImageLoad);
    image.addEventListener('error', onImageError);
    stage.addEventListener('wheel', onWheel, { passive: false });
    stage.addEventListener('pointerdown', onPointerDown);
    stage.addEventListener('pointermove', onPointerMove);
    stage.addEventListener('pointerup', onPointerUp);
    stage.addEventListener('pointercancel', onPointerCancel);
    stage.addEventListener('lostpointercapture', onLostCapture);
    stage.addEventListener('dblclick', onDoubleClick);
    stage.addEventListener('auxclick', onAuxClick);
    root.addEventListener('blur', onWindowBlur);
    modal.addEventListener('keydown', onModalKeyDown, true);
    textarea.addEventListener('input', onTextInput);
    if (listMode) listMode.addEventListener('change', onListModeChange);
    if (redrawButton) redrawButton.addEventListener('click', onRedrawClick);
    if (undoButton) undoButton.addEventListener('click', onUndoClick);
    if (clearButton) clearButton.addEventListener('click', onClearClick);
    if (previewOnly) runButton.addEventListener('click', onRunClick);
    if (typeof root.ResizeObserver === 'function') {
      resizeObserver = new root.ResizeObserver(queueResize);
      resizeObserver.observe(stage);
    } else {
      root.addEventListener('resize', queueResize);
    }

    stage.tabIndex = 0;
    stage.setAttribute('aria-label', tr('smart.psd.region.stageLabel', '待拆分图片预览，框选模式'));
    overlay.hidden = true;
    panel.hidden = true;
    if (opts.previewLabelKey) {
      const label = runButton.querySelector('[data-i18n]');
      if (label) label.textContent = tr(opts.previewLabelKey, label.textContent);
    }
    refreshAll({ syncText: true });

    return {
      loadSource,
      reset,
      setActive,
      refresh() { refreshAll({ syncText: false }); },
      getState() { return state; },
      getActiveRegion() { return state ? active() : null; },
      getLastPreview() { return lastPreview ? { ...lastPreview } : null; },
      getViewState() { return { ...view }; },
      syncViewFromRenderedImage,
      destroy() {
        if (destroyed) return;
        destroyed = true;
        cancelInteraction();
        image.removeEventListener('load', onImageLoad);
        image.removeEventListener('error', onImageError);
        stage.removeEventListener('wheel', onWheel);
        stage.removeEventListener('pointerdown', onPointerDown);
        stage.removeEventListener('pointermove', onPointerMove);
        stage.removeEventListener('pointerup', onPointerUp);
        stage.removeEventListener('pointercancel', onPointerCancel);
        stage.removeEventListener('lostpointercapture', onLostCapture);
        stage.removeEventListener('dblclick', onDoubleClick);
        stage.removeEventListener('auxclick', onAuxClick);
        root.removeEventListener('blur', onWindowBlur);
        modal.removeEventListener('keydown', onModalKeyDown, true);
        textarea.removeEventListener('input', onTextInput);
        if (listMode) listMode.removeEventListener('change', onListModeChange);
        if (redrawButton) redrawButton.removeEventListener('click', onRedrawClick);
        if (undoButton) undoButton.removeEventListener('click', onUndoClick);
        if (clearButton) clearButton.removeEventListener('click', onClearClick);
        if (previewOnly) runButton.removeEventListener('click', onRunClick);
        if (resizeObserver) resizeObserver.disconnect();
        else root.removeEventListener('resize', queueResize);
        if (resizeFrame) root.cancelAnimationFrame(resizeFrame);
        clearChildren(thumbnails);
        clearChildren(overlay);
        image.removeAttribute('src');
        stage.classList.remove('is-region-mode', 'is-panning', ...MODE_CLASSES);
      },
    };
  }

  root.PsdRegionView = { mount };
})(typeof window !== 'undefined' ? window : globalThis);
