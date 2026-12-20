(function (root, factory) {
  const api = factory(root);
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
    return;
  }
  root.PsdTextPrototype = api;
  if (!root.document) return;
  const start = () => api.mountDefault();
  if (root.document.readyState === 'loading') root.document.addEventListener('DOMContentLoaded', start, { once: true });
  else start();
})(typeof globalThis !== 'undefined' ? globalThis : this, function (root) {
  'use strict';

  const SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/;
  const SYNTHETIC_ENTRIES = Object.freeze([
    Object.freeze({ id: 'synthetic-1', text: 'JACKPOT' }),
    Object.freeze({ id: 'synthetic-2', text: '16,347,963' }),
    Object.freeze({ id: 'synthetic-3', text: '第一行：金色描边的横幅标题\n第二行：换行、中文与数字 0007\n第三行：标点 。，！？ —— “引号”' }),
    Object.freeze({ id: 'synthetic-4', text: '原样显示的类 HTML 文本：\n<img src=x onerror="window.__psdTextPrototypeXss=1">\n<script>window.__psdTextPrototypeXss=2</script>\n0007 前后空格保留：  末尾两空格  ' }),
    Object.freeze({ id: 'synthetic-5', text: 'JACKPOT' }),
  ]);

  const MESSAGES = Object.freeze({
    zh: Object.freeze({
      docTitle: '文字校样台 · P5-B 隔离原型',
      eyebrow: 'P5-B · 隔离交互原型',
      badge: '合成样例 · 不接服务',
      title: '文字校样台',
      subtitle: '合成识别条目的纯文本展示、逐条复制与失败回退',
      disclaimer: '隔离交互原型：本页为合成文字样例，仅用于验证展示、复制与回退，不代表真实识别结果；未接入生产弹窗或服务，位置均未确认。',
      datasetLabel: '样例状态',
      datasetPresent: '有文字（5 条合成）',
      datasetEmpty: '无可用文字（空态）',
      localeButton: 'EN',
      localeAria: '切换界面语言为英文',
      themeToLight: '浅色',
      themeToDark: '深色',
      themeAriaLight: '切换到浅色主题',
      themeAriaDark: '切换到深色主题',
      reset: '清除复制状态',
      resetAria: '清除全部复制状态与反馈',
      summary: '共 {n} 条合成文字 · 编号稳定，原文未改写',
      summaryEmpty: '无可用文字 · 空白状态',
      emptyTitle: '没有可展示的文字',
      emptyBody: '本次合成样例没有返回文字条目；原图片图层不受影响。',
      rowMeta: '合成条目 {n} · 位置未确认',
      textAria: '合成文字 {n} 原文',
      copy: '复制',
      copyAria: '复制第 {n} 条文字',
      copied: '已复制',
      copiedBadge: '已复制',
      failedBadge: '自动复制失败',
      copyFailed: '自动复制未成功。原文已选中，请按 Ctrl+C；也可手动选择。',
      liveCopied: '已复制第 {n} 条文字，共 {chars} 个字符。',
      liveFailed: '第 {n} 条自动复制未成功。原文已选中，请按 Ctrl+C；也可用鼠标手动选择。',
      liveCleared: '已清除复制状态。',
      footer: '隔离原型说明：仅验证合成文字的纯文本展示、复制失败回退、键盘和窄屏布局；未接入真实识别字段，不开放生产入口，不代表真实正文、字体样式或可编辑 PSD。',
    }),
    en: Object.freeze({
      docTitle: 'Text proofing desk · P5-B isolated prototype',
      eyebrow: 'P5-B · ISOLATED INTERACTION PROTOTYPE',
      badge: 'SYNTHETIC DATA · NO SERVICE',
      title: 'Text proofing desk',
      subtitle: 'Plain-text display, per-item copy and failure fallback for synthetic recognition entries',
      disclaimer: 'Isolated interaction prototype: this page contains synthetic text samples for checking display, copy and fallback only. They do not represent real recognition results or a production entry, and their positions are unconfirmed.',
      datasetLabel: 'Sample state',
      datasetPresent: 'With text (5 synthetic)',
      datasetEmpty: 'No usable text (empty)',
      localeButton: '中文',
      localeAria: 'Switch interface language to Chinese',
      themeToLight: 'Light',
      themeToDark: 'Dark',
      themeAriaLight: 'Switch to light theme',
      themeAriaDark: 'Switch to dark theme',
      reset: 'Clear copy states',
      resetAria: 'Clear all copy states and feedback',
      summary: '{n} synthetic text entries · stable IDs, original text unchanged',
      summaryEmpty: 'No usable text · empty state',
      emptyTitle: 'No text to display',
      emptyBody: 'This synthetic sample returned no text entries; the image layers are unaffected.',
      rowMeta: 'Synthetic entry {n} · position unconfirmed',
      textAria: 'Original text of synthetic entry {n}',
      copy: 'Copy',
      copyAria: 'Copy text of entry {n}',
      copied: 'Copied',
      copiedBadge: 'Copied',
      failedBadge: 'Auto-copy failed',
      copyFailed: 'Automatic copy failed. The original text is selected — press Ctrl+C, or select it manually.',
      liveCopied: 'Copied entry {n}, {chars} characters.',
      liveFailed: 'Automatic copy failed for entry {n}. The original text is selected — press Ctrl+C, or select it with the mouse.',
      liveCleared: 'Copy states cleared.',
      footer: 'Isolated prototype: validates plain-text display, copy fallback, keyboard and narrow-screen layout only. It is not wired to real recognition fields or a production entry, and does not represent actual text, typography or an editable PSD.',
    }),
  });

  function normalizeEntries(raw) {
    if (!Array.isArray(raw)) return [];
    const seen = new Set();
    const entries = [];
    for (const item of raw) {
      if (!item || typeof item !== 'object') continue;
      if (typeof item.id !== 'string' || !SAFE_ID.test(item.id) || seen.has(item.id)) continue;
      if (typeof item.text !== 'string' || item.text.length === 0) continue;
      seen.add(item.id);
      entries.push({ id: item.id, text: item.text });
    }
    return entries;
  }

  async function copyTextWithFallback(text, deps) {
    const options = deps || {};
    const nav = options.navigator;
    const doc = options.document;
    const attempts = [];
    const clipboard = nav && nav.clipboard;
    if (options.isSecureContext !== false && clipboard && typeof clipboard.writeText === 'function') {
      try {
        await clipboard.writeText(String(text));
        return { ok: true, method: 'clipboard' };
      } catch (_) {
        attempts.push('clipboard');
      }
    } else {
      attempts.push('clipboard_unavailable');
    }
    if (doc && doc.body && typeof doc.createElement === 'function') {
      let area = null;
      let copied = false;
      try {
        area = doc.createElement('textarea');
        area.value = String(text);
        area.tabIndex = -1;
        area.setAttribute('readonly', '');
        area.setAttribute('aria-hidden', 'true');
        area.style.position = 'fixed';
        area.style.left = '-9999px';
        area.style.top = '0';
        area.style.opacity = '0';
        doc.body.appendChild(area);
        area.focus({ preventScroll: true });
        area.select();
        if (typeof area.setSelectionRange === 'function') area.setSelectionRange(0, String(text).length);
        const execute = typeof options.execCommand === 'function'
          ? options.execCommand
          : (typeof doc.execCommand === 'function' ? doc.execCommand.bind(doc) : null);
        copied = execute ? Boolean(execute('copy')) : false;
      } catch (_) {
        copied = false;
      } finally {
        if (area) {
          try { area.remove(); } catch (_) { /* cleanup continues */ }
        }
      }
      if (copied) return { ok: true, method: 'execCommand' };
      attempts.push('execCommand');
    } else {
      attempts.push('document_unavailable');
    }
    return { ok: false, method: null, attempts };
  }

  function mountPrototype(options) {
    const opts = options || {};
    const doc = opts.document;
    if (!doc) throw new Error('document_required');
    const app = doc.getElementById('textPrototypeApp');
    if (!app) return null;
    const dom = {
      list: doc.getElementById('proofList'),
      empty: doc.getElementById('proofEmpty'),
      live: doc.getElementById('copyLive'),
      summary: doc.getElementById('prototypeSummary'),
      datasetSelect: doc.getElementById('prototypeDataset'),
      localeButton: doc.getElementById('prototypeLocale'),
      themeButton: doc.getElementById('prototypeTheme'),
      resetButton: doc.getElementById('prototypeReset'),
    };
    const initialTheme = opts.theme || app.dataset.theme || 'dark';
    const state = {
      entries: normalizeEntries(opts.entries === undefined ? SYNTHETIC_ENTRIES : opts.entries),
      locale: opts.locale === 'en' ? 'en' : 'zh',
      theme: initialTheme === 'light' ? 'light' : 'dark',
      mode: opts.mode === 'empty' ? 'empty' : 'recognized',
      copyStates: new Map(),
      navigator: opts.navigator,
      isSecureContext: opts.isSecureContext,
    };

    function t(key, vars) {
      let value = MESSAGES[state.locale][key];
      if (vars) {
        for (const name of Object.keys(vars)) value = value.split('{' + name + '}').join(String(vars[name]));
      }
      return value;
    }

    function updateTheme() {
      app.dataset.theme = state.theme;
      doc.documentElement.dataset.theme = state.theme;
      dom.themeButton.textContent = t(state.theme === 'dark' ? 'themeToLight' : 'themeToDark');
      dom.themeButton.setAttribute('aria-label', t(state.theme === 'dark' ? 'themeAriaLight' : 'themeAriaDark'));
    }

    function updateChrome() {
      app.dataset.locale = state.locale;
      doc.documentElement.lang = state.locale === 'zh' ? 'zh-CN' : 'en';
      doc.title = t('docTitle');
      for (const el of app.querySelectorAll('[data-i18n]')) el.textContent = t(el.dataset.i18n);
      dom.localeButton.textContent = t('localeButton');
      dom.localeButton.setAttribute('aria-label', t('localeAria'));
      dom.resetButton.setAttribute('aria-label', t('resetAria'));
      updateTheme();
      dom.datasetSelect.value = state.mode;
    }

    function selectOriginal(pre) {
      try {
        const range = doc.createRange();
        range.selectNodeContents(pre);
        const selection = doc.defaultView && typeof doc.defaultView.getSelection === 'function' ? doc.defaultView.getSelection() : null;
        if (selection) {
          selection.removeAllRanges();
          selection.addRange(range);
        }
      } catch (_) { /* original stays manually selectable */ }
      try { pre.focus({ preventScroll: true }); } catch (_) { try { pre.focus(); } catch (_) { /* ignore */ } }
    }

    async function handleCopy(index, button, row, pre, feedback, badge) {
      const entry = state.entries[index];
      if (!entry || button.disabled) return;
      button.disabled = true;
      button.setAttribute('aria-busy', 'true');
      row.dataset.busy = 'true';
      let result;
      try {
        result = await copyTextWithFallback(entry.text, {
          navigator: state.navigator,
          document: doc,
          isSecureContext: state.isSecureContext,
        });
      } catch (_) {
        result = { ok: false, method: null };
      }
      button.disabled = false;
      button.removeAttribute('aria-busy');
      row.dataset.busy = 'false';
      row.dataset.copyMethod = result.method || '';
      dom.resetButton.disabled = false;
      if (result.ok) {
        state.copyStates.set(entry.id, { state: 'copied', method: result.method });
        row.dataset.copyState = 'copied';
        feedback.textContent = t('copied');
        badge.textContent = t('copiedBadge');
        pre.tabIndex = -1;
        dom.live.textContent = t('liveCopied', { n: index + 1, chars: entry.text.length });
      } else {
        state.copyStates.set(entry.id, { state: 'failed', method: '' });
        row.dataset.copyState = 'failed';
        feedback.textContent = t('copyFailed');
        badge.textContent = t('failedBadge');
        pre.tabIndex = 0;
        selectOriginal(pre);
        dom.live.textContent = t('liveFailed', { n: index + 1 });
      }
    }

    function renderRows() {
      dom.list.replaceChildren();
      const visible = state.mode === 'empty' ? [] : state.entries;
      dom.list.hidden = visible.length === 0;
      dom.empty.hidden = visible.length !== 0;
      dom.summary.textContent = visible.length ? t('summary', { n: visible.length }) : t('summaryEmpty');
      dom.resetButton.disabled = state.copyStates.size === 0;
      for (let index = 0; index < visible.length; index += 1) {
        const entry = visible[index];
        const saved = state.copyStates.get(entry.id) || { state: 'idle', method: '' };
        const row = doc.createElement('article');
        row.className = 'proof-row';
        row.setAttribute('role', 'listitem');
        row.dataset.entryId = entry.id;
        row.dataset.copyState = saved.state;
        if (saved.method) row.dataset.copyMethod = saved.method;

        const rail = doc.createElement('div');
        rail.className = 'proof-row__rail';
        rail.setAttribute('aria-hidden', 'true');
        const number = doc.createElement('span');
        number.className = 'proof-row__number';
        number.textContent = String(index + 1).padStart(2, '0');
        rail.append(number);

        const content = doc.createElement('div');
        content.className = 'proof-row__content';
        const meta = doc.createElement('p');
        meta.className = 'proof-row__meta';
        const metaText = doc.createElement('span');
        metaText.textContent = t('rowMeta', { n: index + 1 });
        const badge = doc.createElement('span');
        badge.className = 'proof-row__badge';
        badge.textContent = saved.state === 'copied' ? t('copiedBadge') : saved.state === 'failed' ? t('failedBadge') : '';
        meta.append(metaText, badge);

        const pre = doc.createElement('pre');
        pre.className = 'proof-text';
        pre.id = 'proof-text-' + (index + 1);
        pre.textContent = entry.text;
        pre.tabIndex = saved.state === 'failed' ? 0 : -1;
        pre.setAttribute('aria-label', t('textAria', { n: index + 1 }));

        const feedback = doc.createElement('p');
        feedback.className = 'proof-row__feedback';
        feedback.id = 'proof-feedback-' + (index + 1);
        feedback.textContent = saved.state === 'copied' ? t('copied') : saved.state === 'failed' ? t('copyFailed') : '';

        content.append(meta, pre, feedback);
        const actions = doc.createElement('div');
        actions.className = 'proof-row__actions';
        const button = doc.createElement('button');
        button.type = 'button';
        button.className = 'copy-button';
        button.dataset.copyFor = entry.id;
        button.textContent = t('copy');
        button.setAttribute('aria-label', t('copyAria', { n: index + 1 }));
        button.setAttribute('aria-describedby', pre.id + ' ' + feedback.id);
        button.addEventListener('click', () => { void handleCopy(index, button, row, pre, feedback, badge); });
        actions.append(button);
        row.append(rail, content, actions);
        dom.list.append(row);
      }
    }

    function clearStates(announce) {
      state.copyStates.clear();
      dom.live.textContent = announce ? t('liveCleared') : '';
      renderRows();
    }

    dom.datasetSelect.addEventListener('change', () => {
      state.mode = dom.datasetSelect.value === 'empty' ? 'empty' : 'recognized';
      state.copyStates.clear();
      dom.live.textContent = '';
      renderRows();
    });
    dom.localeButton.addEventListener('click', () => {
      state.locale = state.locale === 'zh' ? 'en' : 'zh';
      dom.live.textContent = '';
      updateChrome();
      renderRows();
    });
    dom.themeButton.addEventListener('click', () => {
      state.theme = state.theme === 'dark' ? 'light' : 'dark';
      updateTheme();
    });
    dom.resetButton.addEventListener('click', () => clearStates(true));
    updateChrome();
    renderRows();
    return {
      setLocale(locale) { state.locale = locale === 'en' ? 'en' : 'zh'; updateChrome(); renderRows(); },
      setTheme(theme) { state.theme = theme === 'light' ? 'light' : 'dark'; updateTheme(); },
      setMode(mode) { state.mode = mode === 'empty' ? 'empty' : 'recognized'; dom.datasetSelect.value = state.mode; state.copyStates.clear(); dom.live.textContent = ''; renderRows(); },
      reset() { clearStates(false); },
      getState() {
        return {
          locale: state.locale,
          theme: state.theme,
          mode: state.mode,
          entryCount: state.entries.length,
          visibleEntryCount: state.mode === 'empty' ? 0 : state.entries.length,
          copyStates: Object.fromEntries(Array.from(state.copyStates, ([id, value]) => [id, value.state])),
        };
      },
    };
  }

  function mountDefault() {
    return mountPrototype({
      document: root.document,
      navigator: root.navigator,
      isSecureContext: root.isSecureContext,
    });
  }

  return { SYNTHETIC_ENTRIES, MESSAGES, normalizeEntries, copyTextWithFallback, mountPrototype, mountDefault };
});
