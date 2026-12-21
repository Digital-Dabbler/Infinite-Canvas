/* P4 第一轮隔离测试壳：只加载生产模板、样式、纯逻辑和视图，不加载画布主脚本。 */
(async function () {
  'use strict';
  const params = new URLSearchParams(window.location.search);
  const lang = params.get('lang') === 'en' ? 'en' : 'zh';
  const theme = params.get('theme') === 'light' ? 'light' : 'dark';
  const status = document.getElementById('protoStatus');
  const launch = document.getElementById('protoLaunch');
  const host = document.getElementById('fixtureModalHost');
  function setTheme(next) {
    const dark = next !== 'light';
    for (const el of [document.documentElement, document.body]) {
      el.classList.toggle('theme-dark', dark);
      el.classList.toggle('studio-theme-dark', dark);
    }
  }
  function setLanguage(next) {
    if (window.StudioI18n) window.StudioI18n.set(next);
  }
  setTheme(theme);
  setLanguage(lang);
  document.getElementById('protoTheme').value = theme;
  document.getElementById('protoLang').value = lang;
  document.getElementById('protoTheme').addEventListener('change', event => {
    const next = new URLSearchParams(window.location.search);
    next.set('theme', event.target.value);
    window.location.search = next.toString();
  });
  document.getElementById('protoLang').addEventListener('change', event => {
    const next = new URLSearchParams(window.location.search);
    next.set('lang', event.target.value);
    window.location.search = next.toString();
  });
  function tr(key, fallback) {
    let text = window.StudioI18n ? window.StudioI18n.t(key) : key;
    if (!text || text === key) text = fallback === undefined ? key : fallback;
    return text;
  }
  function sampleSvg() {
    return [
      '<svg xmlns="http://www.w3.org/2000/svg" width="1600" height="1000" viewBox="0 0 1600 1000">',
      '<defs>',
      '<linearGradient id="bg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#111b38"/><stop offset="1" stop-color="#201747"/></linearGradient>',
      '<radialGradient id="blue" cx="45%" cy="35%" r="75%"><stop offset="0" stop-color="#8fdcff"/><stop offset="1" stop-color="#3d9be8"/></radialGradient>',
      '<radialGradient id="pink" cx="50%" cy="35%" r="70%"><stop offset="0" stop-color="#ffd6df"/><stop offset="1" stop-color="#ff6a92"/></radialGradient>',
      '<filter id="glow"><feGaussianBlur stdDeviation="15" result="blur"/><feMerge><feMergeNode in="blur"/><feMergeNode in="SourceGraphic"/></feMerge></filter>',
      '</defs>',
      '<rect width="1600" height="1000" fill="url(#bg)"/>',
      '<rect x="580" y="20" width="440" height="190" rx="4" fill="#0d4548" stroke="#e0be4c" stroke-width="5"/>',
      '<text x="800" y="72" text-anchor="middle" font-family="Arial, sans-serif" font-weight="700" font-size="32" fill="#ffe06a">16,347,963</text>',
      '<text x="800" y="160" text-anchor="middle" font-family="Arial, sans-serif" font-weight="800" font-size="44" fill="#ffffff">JACKPOT</text>',
      '<g><circle cx="310" cy="320" r="96" fill="#f2782e" stroke="#ffe4a2" stroke-width="6"/><polygon points="366,320 445,250 445,390" fill="#f2782e"/><circle cx="265" cy="285" r="15" fill="#ffffff"/><text x="238" y="262" font-family="Arial, sans-serif" font-size="16" font-weight="700" fill="#ffffff">FISH-L</text></g>',
      '<g><circle cx="1270" cy="320" r="96" fill="#f2782e" stroke="#ffe4a2" stroke-width="6"/><polygon points="1326,320 1405,250 1405,390" fill="#f2782e"/><circle cx="1225" cy="285" r="15" fill="#ffffff"/><text x="1194" y="262" font-family="Arial, sans-serif" font-size="16" font-weight="700" fill="#ffffff">FISH-R</text></g>',
      '<text x="512" y="354" font-family="Arial, sans-serif" font-size="116" font-weight="800" fill="#ffd35c">K</text>',
      '<g filter="url(#glow)"><ellipse cx="320" cy="520" rx="100" ry="80" fill="url(#blue)" stroke="#bfeaff" stroke-width="3"/><polygon points="220,480 296,440 302,482" fill="#7cdfff" opacity="0.8"/></g>',
      '<text x="282" y="452" font-family="Arial, sans-serif" font-size="16" font-weight="700" fill="#ffffff">CRANE</text>',
      '<g filter="url(#glow)"><ellipse cx="1040" cy="520" rx="100" ry="80" fill="url(#blue)" stroke="#bfeaff" stroke-width="3"/></g>',
      '<text x="990" y="466" font-family="Arial, sans-serif" font-size="16" font-weight="700" fill="#ffffff">CRANE-R</text>',
      '<g filter="url(#glow)"><circle cx="560" cy="530" r="92" fill="#ff4f87" opacity="0.75"/><ellipse cx="560" cy="498" rx="72" ry="46" fill="url(#pink)" stroke="#ffd5de" stroke-width="3"/><rect x="485" y="535" width="150" height="82" rx="4" fill="#d63369"/></g>',
      '<text x="516" y="470" font-family="Arial, sans-serif" font-size="16" font-weight="700" fill="#ffffff">DOLL</text>',
      '<rect x="20" y="20" width="1560" height="960" fill="none" stroke="#526889" stroke-width="2" stroke-dasharray="18 12" opacity="0.45"/>',
      '</svg>',
    ].join('');
  }
  const sampleUrl = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(sampleSvg());
  let templateText;
  try {
    const response = await fetch('/static/smart-canvas.html');
    if (!response.ok) throw new Error('template_fetch_failed');
    templateText = await response.text();
  } catch (error) {
    status.textContent = '无法读取生产模板：' + error.message;
    return;
  }
  const parsed = new DOMParser().parseFromString(templateText, 'text/html');
  const sourceModal = parsed.getElementById('psdCreateModal');
  if (!sourceModal) {
    status.textContent = '生产模板缺少 #psdCreateModal';
    return;
  }
  const modal = sourceModal.cloneNode(true);
  modal.classList.add('open');
  modal.setAttribute('aria-hidden', 'false');
  host.appendChild(modal);
  window.StudioI18n.apply(modal);
  modal.querySelectorAll('[data-i18n-label]').forEach(el => el.setAttribute('aria-label', tr(el.dataset.i18nLabel, el.getAttribute('aria-label') || '')));
  if (window.lucide?.createIcons) window.lucide.createIcons();

  const $ = id => modal.querySelector('#' + id) || document.getElementById(id);
  const regionModeButton = $('psdCreateModeRegion');
  if (regionModeButton) {
    regionModeButton.hidden = false;
    regionModeButton.disabled = false;
  }
  const settingsToggle = $('psdCreateSettingsToggle');
  const settingsPopover = $('psdCreateSettingsPopover');
  const maxMode = $('psdCreateMaxImagesMode');
  const maxInput = $('psdCreateMaxImagesInput');
  const maxField = $('psdCreateMaxImagesField');
  const promptField = $('psdCreatePromptField');
  const promptInput = $('psdCreatePrompt');
  const runButton = $('psdCreateRun');
  const runLabel = runButton.querySelector('[data-i18n]');
  let settingsOpen = false;
  let currentMode = 'region';

  function setSettingsOpen(open) {
    settingsOpen = Boolean(open);
    settingsPopover.hidden = !settingsOpen;
    settingsToggle.setAttribute('aria-expanded', settingsOpen ? 'true' : 'false');
  }
  function getMaxImages() {
    if (maxMode.value !== 'custom') return undefined;
    const raw = String(maxInput.value || '').trim();
    if (!/^\d+$/.test(raw)) return null;
    return Number(raw);
  }
  function updateRunLabel(mode) {
    if (!runLabel) return;
    runLabel.textContent = mode === 'region'
      ? tr('smart.psd.region.previewRun', '预览发送内容')
      : tr('smart.psd.start', '开始拆分');
  }
  const regionView = window.PsdRegionView.mount({
    modal,
    stage: $('psdCreateStage'),
    image: $('psdCreateImage'),
    overlay: $('psdCreateRegionLayer'),
    panel: $('psdCreateRegionPanel'),
    thumbnails: $('psdCreateRegionThumbnails'),
    emptyHint: $('psdCreateRegionEmpty'),
    inputWrap: $('psdCreateRegionInputWrap'),
    textarea: $('psdCreateRegionPrompt'),
    controls: $('psdCreateRegionControls'),
    listMode: $('psdCreateRegionListMode'),
    counter: $('psdCreateRegionCounter'),
    warning: $('psdCreateRegionWarning'),
    note: $('psdCreateRegionNote'),
    previewDetails: $('psdCreateRegionPreviewDetails'),
    previewText: $('psdCreateRegionPreviewText'),
    redrawButton: $('psdCreateRegionRedraw'),
    undoButton: $('psdCreateRegionUndo'),
    clearButton: $('psdCreateRegionClear'),
    runButton,
    regionModeButton,
    previewLabelKey: 'smart.psd.region.previewRun',
    previewOnly: true,
    maxRegions: (() => {
      const raw = Number(new URLSearchParams(window.location.search).get('maxRegions'));
      return Number.isInteger(raw) && raw > 0 ? raw : undefined;
    })(),
    translate: key => tr(key, key),
    getMaxImages,
    onPreview(result) {
      status.textContent = lang === 'en'
        ? `Local preview only · ${result.length} characters · no request sent`
        : `仅本地预览 · 共 ${result.length} 字 · 未发送任何请求`;
    },
  });

  const smartButton = $('psdCreateModeSmart');
  const describeButton = $('psdCreateModeDescribe');
  function setMode(mode) {
    currentMode = mode;
    const active = { smart: mode === 'smart', describe: mode === 'describe', region: mode === 'region' };
    smartButton.classList.toggle('active', active.smart);
    describeButton.classList.toggle('active', active.describe);
    smartButton.setAttribute('aria-pressed', active.smart ? 'true' : 'false');
    describeButton.setAttribute('aria-pressed', active.describe ? 'true' : 'false');
    promptField.hidden = mode !== 'describe';
    promptInput.disabled = mode !== 'describe';
    regionView.setActive(mode === 'region');
    if (mode !== 'region') runButton.disabled = true;
    updateRunLabel(mode);
  }
  smartButton.addEventListener('click', () => setMode('smart'));
  describeButton.addEventListener('click', () => setMode('describe'));
  if (regionModeButton) regionModeButton.addEventListener('click', () => setMode('region'));
  settingsToggle.addEventListener('click', event => {
    event.stopPropagation();
    setSettingsOpen(!settingsOpen);
  });
  settingsPopover.addEventListener('pointerdown', event => event.stopPropagation());
  settingsPopover.addEventListener('click', event => event.stopPropagation());
  maxMode.addEventListener('change', () => {
    const custom = maxMode.value === 'custom';
    maxField.hidden = !custom;
    regionView.refresh();
  });
  maxInput.addEventListener('input', () => regionView.refresh());
  $('psdCreateClose').addEventListener('click', () => closeModal());
  modal.addEventListener('click', event => {
    if (event.target === modal) closeModal();
  });

  function openModal() {
    modal.classList.add('open');
    modal.setAttribute('aria-hidden', 'false');
    document.getElementById('protoShell').classList.add('proto-open');
    launch.hidden = true;
    setSettingsOpen(false);
    regionView.loadSource(sampleUrl);
    setMode('region');
  }
  function closeModal() {
    setSettingsOpen(false);
    regionView.reset();
    modal.classList.remove('open');
    modal.setAttribute('aria-hidden', 'true');
    document.getElementById('protoShell').classList.remove('proto-open');
    launch.hidden = false;
    status.textContent = lang === 'en' ? 'Prototype closed · all local drafts cleared' : '原型已关闭 · 本地草稿已清空';
    launch.focus({ preventScroll: true });
  }
  launch.addEventListener('click', openModal);
  document.addEventListener('keydown', event => {
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
    if (event.key !== 'Escape') return;
    if (!modal.classList.contains('open')) return;
    if (settingsOpen) {
      event.preventDefault();
      event.stopPropagation();
      setSettingsOpen(false);
      return;
    }
    event.preventDefault();
    closeModal();
  });
  window.addEventListener('studio-lang-change', () => {
    updateRunLabel(currentMode);
    regionView.refresh();
  });

  window.__p4NetworkCalls = [];
  window.__p4NetworkTracking = false;
  const rawFetch = window.fetch.bind(window);
  window.fetch = function (...args) {
    if (window.__p4NetworkTracking) window.__p4NetworkCalls.push(String(args[0]));
    return rawFetch(...args);
  };
  window.__P4Prototype = {
    controller: regionView,
    setMode,
    getMode: () => currentMode,
    openModal,
    closeModal,
    sampleUrl,
    startTracking() {
      window.__p4NetworkCalls = [];
      window.__p4NetworkTracking = true;
    },
    networkCalls: () => window.__p4NetworkCalls.slice(),
  };
  openModal();
  requestAnimationFrame(() => { status.textContent = tr('smart.psd.region.offlineOnly', '仅本地预览'); });
}());
