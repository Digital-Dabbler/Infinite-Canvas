/* 画布助手 · 前端
 *
 * 职责边界（重要）：
 *   这个文件只负责"说话"和"传递"——显示对话、把 pi 决定的工具调用交给画布执行。
 *   画布动作本身在主画布已有的函数里（createNode / runGeneration / addConnection ...），
 *   由 canvas-bridge 段统一暴露成 window.CanvasAgentBridge，避免把两套画布逻辑并存。
 *
 * 数据流：
 *   输入框 → POST /session/{id}/chat → pi 思考
 *              ↓ 每 300ms 拉 GET /session/{id}/events
 *              文本增量渲染 / 工具卡片
 *              ↓ 每 500ms 拉 GET /session/{id}/pending
 *              有审批就弹「请求批准」，批准后执行并回填结果
 */
(function () {
    'use strict';

    const API = '/api/canvas-agent';
    const EVENTS_INTERVAL = 300;
    const PENDING_INTERVAL = 500;

    const state = {
        canvasId: '',
        session: null,
        cursor: 0,
        sending: false,
        talking: false,
        refs: [],
        models: null,
        popover: null,
        timers: { events: 0, pending: 0 },
        streaming: null,   // 当前正在追加文本的助手气泡
        toolCards: new Map(),
    };

    const el = {};
    const byId = (id) => document.getElementById(id);

    // ------------------------------------------------------------------
    // 小工具
    // ------------------------------------------------------------------
    function toast(message) {
        if (typeof window.toast === 'function') {
            try { window.toast(message); return; } catch (_) { /* 画布没准备好 */ }
        }
        console.warn('[画布助手]', message);
    }

    async function api(path, options = {}) {
        const response = await fetch(`${API}${path}`, {
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
            ...options,
        });
        const text = await response.text();
        let data = null;
        try { data = text ? JSON.parse(text) : null; } catch (_) { data = { raw: text }; }
        if (!response.ok) {
            const detail = (data && (data.detail || data.error)) || `请求失败（${response.status}）`;
            throw new Error(String(detail));
        }
        return data;
    }

    function currentCanvasId() {
        if (typeof canvasId !== 'undefined' && canvasId) return String(canvasId);
        const params = new URLSearchParams(location.search);
        return params.get('id') || '';
    }

    function canvasNodeList() {
        return (typeof nodes !== 'undefined' && Array.isArray(nodes)) ? nodes : [];
    }

    function selectionList() {
        const ids = [];
        try {
            if (typeof selectedIds !== 'undefined' && Array.isArray(selectedIds)) ids.push(...selectedIds);
            if (typeof selectedId !== 'undefined' && selectedId) ids.push(selectedId);
        } catch (_) { /* 变量还没声明 */ }
        return [...new Set(ids.filter(Boolean))];
    }

    function nodeTitle(node) {
        if (!node) return '节点';
        if (node.title) return String(node.title);
        const map = {
            'smart-image-generation': '图片生成',
            'smart-video-generation': '视频生成',
            'smart-prompt': '提示词',
            'smart-loop': '循环',
            'smart-note': '便签',
            upload: '素材',
        };
        return map[node.type] || String(node.type || '节点');
    }

    function refreshIcons() {
        if (window.lucide && typeof window.lucide.createIcons === 'function') {
            try { window.lucide.createIcons(); } catch (_) { /* 无图标库也能用 */ }
        }
    }

    function autoGrow(textarea) {
        textarea.style.height = 'auto';
        textarea.style.height = `${Math.min(textarea.scrollHeight, 160)}px`;
    }

    function scrollToBottom() {
        if (el.messages) el.messages.scrollTop = el.messages.scrollHeight;
    }

    // ------------------------------------------------------------------
    // 渲染
    // ------------------------------------------------------------------
    function clearEmpty() {
        if (el.empty && el.empty.parentNode) el.empty.remove();
    }

    function appendMessage(role, text = '') {
        clearEmpty();
        const wrap = document.createElement('div');
        wrap.className = `ca-msg ca-msg-${role}`;
        const bubble = document.createElement('div');
        bubble.className = 'ca-bubble';
        bubble.textContent = text;
        wrap.appendChild(bubble);
        el.messages.appendChild(wrap);
        scrollToBottom();
        return { wrap, bubble };
    }

    function appendTyping() {
        clearEmpty();
        const wrap = document.createElement('div');
        wrap.className = 'ca-msg ca-msg-assistant';
        const bubble = document.createElement('div');
        bubble.className = 'ca-bubble';
        const dots = document.createElement('span');
        dots.className = 'ca-typing';
        dots.innerHTML = '<i></i><i></i><i></i>';
        bubble.appendChild(dots);
        wrap.appendChild(bubble);
        el.messages.appendChild(wrap);
        scrollToBottom();
        return wrap;
    }

    function stopTyping(wrap) {
        if (wrap && wrap.parentNode) wrap.remove();
    }

    function toolLabel(name) {
        const map = {
            canvas_get_state: '查看画布',
            canvas_get_selection: '查看选中',
            canvas_get_node: '查看节点',
            canvas_list_assets: '查资产库',
            canvas_focus_node: '定位节点',
            canvas_create_node: '新建节点',
            canvas_update_node: '修改节点',
            canvas_connect: '连接节点',
            canvas_disconnect: '断开连线',
            canvas_delete_node: '删除节点',
            canvas_run_node: '运行节点',
        };
        return map[name] || name;
    }

    function summarizeInput(input) {
        if (!input || typeof input !== 'object') return '';
        const bits = [];
        if (input.node_ids) bits.push(`节点：${[].concat(input.node_ids).join('、')}`);
        if (input.node_id) bits.push(`节点：${input.node_id}`);
        const kind = input.type || input.kind;
        if (kind) bits.push(`类型：${kind}`);
        if (input.title) bits.push(`标题：${input.title}`);
        if (input.from_node_id && input.to_node_id) bits.push(`${input.from_node_id} → ${input.to_node_id}`);
        if (input.prompt) bits.push(`提示词：${String(input.prompt).slice(0, 60)}`);
        return bits.join('　');
    }

    function findUnboundToolCard(toolName, requireAttr, forbidAttr) {
        if (!el.messages || !toolName) return null;
        const cards = el.messages.querySelectorAll('.ca-tool-card');
        for (const card of cards) {
            if (card.dataset.tool !== toolName) continue;
            if (requireAttr && !card.dataset[requireAttr]) continue;
            if (forbidAttr && card.dataset[forbidAttr]) continue;
            return card;
        }
        return null;
    }

    function keepTypingAtBottom() {
        if (state.typing && el.messages && state.typing.parentNode === el.messages) {
            el.messages.appendChild(state.typing);
        }
    }

    function upsertToolCard(call) {
        let card = state.toolCards.get(call.id);
        if (!card && call.tool) {
            card = findUnboundToolCard(call.tool, '', 'callId');
            if (card) {
                card.dataset.callId = call.id;
                state.toolCards.set(call.id, card);
            }
        }
        if (!card) {
            card = document.createElement('div');
            card.className = 'ca-tool-card';
            card.dataset.tool = call.tool || '';
            card.dataset.callId = call.id || '';
            card.innerHTML = `
                <div class="ca-tool-head"><i data-lucide="wrench"></i><span class="ca-tool-name"></span></div>
                <div class="ca-tool-body"></div>`;
            el.messages.appendChild(card);
            keepTypingAtBottom();
            refreshIcons();
            state.toolCards.set(call.id, card);
        }
        if (call.evtSeen) card.dataset.evtSeen = '1';
        card.querySelector('.ca-tool-name').textContent = call.label || toolLabel(call.tool);
        card.querySelector('.ca-tool-body').textContent = summarizeInput(call.input);
        if (call.status === 'done') card.classList.add('is-done');
        scrollToBottom();
        return card;
    }

    function setToolResult(callId, ok, text) {
        const card = state.toolCards.get(callId);
        if (!card) return;
        card.classList.add(ok ? 'is-done' : 'is-error');
        const body = card.querySelector('.ca-tool-body');
        if (text) body.textContent = String(text).slice(0, 400);
        scrollToBottom();
    }

    // ------------------------------------------------------------------
    // 审批卡
    // ------------------------------------------------------------------
    function renderApprovals(calls) {
        const box = el.approvals;
        if (!box) return;
        const waiting = calls.filter((call) => call.status === 'pending_approval');
        if (!waiting.length) {
            box.hidden = true;
            box.textContent = '';
            return;
        }
        box.hidden = false;
        box.textContent = '';
        waiting.forEach((call) => {
            const card = document.createElement('div');
            card.className = 'ca-approval';
            const title = document.createElement('div');
            title.className = 'ca-approval-title';
            title.textContent = `助手想「${call.label || toolLabel(call.tool)}」`;
            const detail = document.createElement('div');
            detail.className = 'ca-approval-detail';
            detail.textContent = summarizeInput(call.input) || '（没有额外参数）';
            const actions = document.createElement('div');
            actions.className = 'ca-approval-actions';
            const reject = document.createElement('button');
            reject.type = 'button';
            reject.className = 'ca-reject';
            reject.textContent = '拒绝';
            const approve = document.createElement('button');
            approve.type = 'button';
            approve.className = 'ca-approve';
            approve.textContent = '批准';
            reject.addEventListener('click', () => decideApproval(call, false, card));
            approve.addEventListener('click', () => decideApproval(call, true, card));
            actions.append(reject, approve);
            card.append(title, detail, actions);
            box.appendChild(card);
        });
    }

    async function decideApproval(call, approved, card) {
        card.querySelectorAll('button').forEach((btn) => { btn.disabled = true; });
        try {
            await api(`/pi/tool/${encodeURIComponent(call.id)}/approve`, {
                method: 'POST',
                body: JSON.stringify({ approved }),
            });
            if (!approved) {
                upsertToolCard(call);
                setToolResult(call.id, false, '你拒绝了这次操作。');
                await api(`/pi/tool/${encodeURIComponent(call.id)}/result`, {
                    method: 'POST',
                    body: JSON.stringify({ ok: false, text: '用户拒绝了这次操作。' }),
                }).catch(() => {});
            }
            card.remove();
            if (!el.approvals.children.length) el.approvals.hidden = true;
        } catch (err) {
            toast(`处理审批失败：${err.message}`);
            card.querySelectorAll('button').forEach((btn) => { btn.disabled = false; });
        }
    }

    // ------------------------------------------------------------------
    // 工具执行：交给画布桥
    // ------------------------------------------------------------------
    async function executeToolCall(call) {
        const bridge = window.CanvasAgentBridge;
        if (!bridge || typeof bridge[call.action] !== 'function') {
            const message = `画布还没准备好执行「${call.label || call.tool}」，请刷新页面再试。`;
            setToolResult(call.id, false, message);
            await api(`/pi/tool/${encodeURIComponent(call.id)}/result`, {
                method: 'POST',
                body: JSON.stringify({ ok: false, text: message }),
            }).catch(() => {});
            return;
        }
        try {
            const result = await bridge[call.action](call.input || {});
            const text = typeof result === 'string' ? result : (result && result.text) || '完成';
            const ok = !(result && result.ok === false);
            setToolResult(call.id, ok, text);
            await api(`/pi/tool/${encodeURIComponent(call.id)}/result`, {
                method: 'POST',
                body: JSON.stringify({ ok, text, error: ok ? '' : text }),
            });
        } catch (err) {
            const message = `执行失败：${err.message}`;
            setToolResult(call.id, false, message);
            await api(`/pi/tool/${encodeURIComponent(call.id)}/result`, {
                method: 'POST',
                body: JSON.stringify({ ok: false, text: message, error: message }),
            }).catch(() => {});
        }
    }

    // ------------------------------------------------------------------
    // 事件轮询
    // ------------------------------------------------------------------
    function extractMessageText(message) {
        if (!message || typeof message !== 'object') return '';
        const content = message.content;
        if (typeof content === 'string') return content;
        if (Array.isArray(content)) {
            return content
                .filter((part) => part && part.type === 'text' && typeof part.text === 'string')
                .map((part) => part.text)
                .join('');
        }
        return '';
    }

    function handleEvent(event) {
        const type = String(event.type || '');
        if (type === 'message_update') {
            const text = extractDelta(event);
            if (!text) return;
            if (!state.streaming) {
                stopTyping(state.typing);
                state.typing = null;
                state.streaming = appendMessage('assistant', '');
            }
            state.streaming.bubble.textContent += text;
            scrollToBottom();
            return;
        }
        if (type === 'message_end') {
            const msg = event.message;
            if (msg && msg.role === 'assistant') {
                if (msg.stopReason === 'error' && msg.errorMessage) {
                    stopTyping(state.typing);
                    state.typing = null;
                    finishStreaming();
                    appendMessage('error', String(msg.errorMessage));
                    return;
                }
                if (!state.streaming) {
                    const fullText = extractMessageText(msg);
                    if (fullText.trim()) {
                        stopTyping(state.typing);
                        state.typing = null;
                        appendMessage('assistant', fullText);
                    }
                }
                finishStreaming();
            }
            return;
        }
        if (type === 'tool_execution_start') {
            const name = event.toolName || event.name || '';
            if (name && name.startsWith('canvas_')) {
                const existing = findUnboundToolCard(name, '', 'evtSeen');
                if (existing) {
                    existing.dataset.evtSeen = '1';
                } else {
                    const card = upsertToolCard({
                        id: `evt_${event._seq}`,
                        tool: name,
                        label: toolLabel(name),
                        input: event.input || event.args || {},
                        status: 'running',
                        evtSeen: true,
                    });
                    // evt_ 占位只用于映射，真正结果到达时按 call.id 绑定同一张卡。
                    delete card.dataset.callId;
                    state.toolCards.delete(`evt_${event._seq}`);
                }
            }
            return;
        }
        if (type === 'tool_execution_end') {
            const name = event.toolName || event.name || '';
            if (!name || !name.startsWith('canvas_')) return;
            if (event.isError && el.messages) {
                const cards = [...el.messages.querySelectorAll('.ca-tool-card')].filter((c) => c.dataset.tool === name);
                const card = cards[cards.length - 1];
                if (card) card.classList.add('is-error');
            }
            return;
        }
        if (type === 'turn_end') {
            // 工具调用结束后只是单轮结束，模型还要接着总结/继续下一轮，不能在这里结束对话。
            finishStreaming();
            if (state.talking && !state.typing) {
                state.typing = appendTyping();
            }
            return;
        }
        if (type === 'agent_end') {
            stopTyping(state.typing);
            state.typing = null;
            finishStreaming();
            setTalking(false);
            return;
        }
        if (type === 'error') {
            const message = String(event.message || event.error || '助手出错了');
            stopTyping(state.typing);
            state.typing = null;
            finishStreaming();
            appendMessage('error', message);
            setTalking(false);
            return;
        }
        if (type === 'proc_exit') {
            stopTyping(state.typing);
            state.typing = null;
            finishStreaming();
            appendMessage('error', String(event.message || '助手进程退出了'));
            setTalking(false);
            return;
        }
        if (type === 'stderr' && /error|Error|EPERM|failed/.test(String(event.text || ''))) {
            console.warn('[画布助手 stderr]', event.text);
        }
    }

    function extractDelta(event) {
        // pi RPC 模式的 message_update 把增量包在 assistantMessageEvent 里，只取正文 text_delta，
        // 避免把 thinking_delta / toolcall_delta 混进气泡里。
        const ame = event && event.assistantMessageEvent;
        if (ame && typeof ame === 'object') {
            if (ame.type === 'text_delta' && typeof ame.delta === 'string') return ame.delta;
            return '';
        }
        const candidates = [event.delta, event.text, event.content];
        for (const value of candidates) {
            if (typeof value === 'string' && value) return value;
        }
        const message = event.message;
        if (message && typeof message === 'object') {
            if (typeof message.delta === 'string') return message.delta;
            const content = message.content;
            if (typeof content === 'string') return content;
            if (Array.isArray(content)) {
                return content
                    .map((part) => (typeof part === 'string' ? part : part && typeof part.text === 'string' ? part.text : ''))
                    .join('');
            }
        }
        return '';
    }

    function finishStreaming() {
        if (state.streaming) {
            const text = state.streaming.bubble.textContent || '';
            if (!text.trim()) state.streaming.wrap.remove();
            state.streaming = null;
        }
    }

    function setTalking(talking) {
        state.talking = talking;
        if (el.send) el.send.hidden = talking;
        if (el.stop) el.stop.hidden = !talking;
        if (el.input) el.input.setAttribute('aria-busy', talking ? 'true' : 'false');
    }

    async function pollEvents() {
        if (!state.session) return;
        try {
            const data = await api(`/session/${encodeURIComponent(state.session.id)}/events?after=${state.cursor}`);
            state.cursor = Number(data.cursor || state.cursor);
            (data.events || []).forEach(handleEvent);
            if (!data.alive && state.talking && state.session.hasRun) {
                // 进程死了会由 proc_exit 事件收尾，这里只兜底停止动画
                setTalking(false);
            }
        } catch (err) {
            console.warn('[画布助手] 拉事件失败', err);
        }
    }

    async function pollPending() {
        if (!state.session) return;
        if (!state.executing) state.executing = new Set();
        try {
            const data = await api(`/session/${encodeURIComponent(state.session.id)}/pending`);
            const calls = data.calls || [];
            renderApprovals(calls);
            calls
                .filter((call) => call.status === 'pending_exec' && !state.executing.has(call.id))
                .forEach((call) => {
                    // 500ms 一轮的轮询会在执行完成前重复拿到同一条待办，
                    // 记下已经在跑的，避免同一个「新建节点」被执行两次。
                    state.executing.add(call.id);
                    upsertToolCard(call);
                    executeToolCall(call);
                });
        } catch (err) {
            console.warn('[画布助手] 拉待办失败', err);
        }
    }

    function startPolling() {
        stopPolling();
        state.timers.events = window.setInterval(pollEvents, EVENTS_INTERVAL);
        state.timers.pending = window.setInterval(pollPending, PENDING_INTERVAL);
    }

    function stopPolling() {
        if (state.timers.events) window.clearInterval(state.timers.events);
        if (state.timers.pending) window.clearInterval(state.timers.pending);
        state.timers.events = 0;
        state.timers.pending = 0;
    }

    // ------------------------------------------------------------------
    // 会话
    // ------------------------------------------------------------------
    async function ensureSession() {
        state.canvasId = currentCanvasId();
        if (!state.canvasId) {
            if (el.subtitle) el.subtitle.textContent = '当前页面没有打开画布';
            return null;
        }
        try {
            let session = null;
            try {
                const data = await api(`/session?canvas_id=${encodeURIComponent(state.canvasId)}`);
                session = data && data.session;
            } catch (err) {
                if (!/没有.*会话|404|还没有/.test(err.message)) throw err;
            }
            // 老接口会返回 {session: null}，没有 id 就当成"还没有会话"，重新建一个。
            if (!session || !session.id) {
                const created = await api('/session', {
                    method: 'POST',
                    body: JSON.stringify({ canvas_id: state.canvasId }),
                });
                session = (created && created.session) || created;
            }
            if (!session || !session.id) throw new Error('会话没有建起来');
            state.session = session;
            state.cursor = Number(state.session.event_cursor || 0);
            if (!state.models) await loadModels();
            updateHeader();
            updateModelLabel();
            return state.session;
        } catch (err) {
            if (el.subtitle) el.subtitle.textContent = '助手连不上，检查服务是否在运行';
            toast(`画布助手没启动起来：${err.message}`);
            return null;
        }
    }

    function updateHeader() {
        const session = state.session;
        if (!session) return;
        if (el.subtitle) {
            const model = session.model || '';
            el.subtitle.textContent = model
                ? `模型：${session.model_label || model}`
                : '还没选模型，点下方「选模型」';
        }
    }

    function updateModelLabel() {
        if (!el.modelLabel || !state.session) return;
        const label = state.session.model_label || state.session.model || '选模型';
        el.modelLabel.textContent = label.length > 18 ? `${label.slice(0, 18)}…` : label;
        if (el.model) el.model.title = `当前模型：${state.session.model || '未选择'}`;
    }

    async function loadModels() {
        try {
            const data = await api('/models');
            state.models = data.groups || [];
        } catch (err) {
            state.models = [];
            console.warn('[画布助手] 读模型列表失败', err);
        }
    }

    // ------------------------------------------------------------------
    // 发送
    // ------------------------------------------------------------------
    async function send() {
        // 上一轮请求如果因为服务重启/网络中断一直没回来，sending 会永远为真，
        // 用户再按发送就毫无反应。超过 90 秒视为上一次已经死了，放行。
        if (state.sending) {
            if (Date.now() - (state.sendingAt || 0) < 90000) return;
            state.sending = false;
        }
        const text = (el.input.value || '').trim();
        if (!text) return;
        if (!state.session) {
            const session = await ensureSession();
            if (!session) return;
        }
        if (!state.session.model) {
            toast('先选一个模型，再开始对话。');
            openModelPopover();
            return;
        }
        state.sending = true;
        state.sendingAt = Date.now();
        state.session.hasRun = true;
        el.input.value = '';
        autoGrow(el.input);
        appendMessage('user', text);
        clearRefs();
        state.typing = appendTyping();
        setTalking(true);
        try {
            await api(`/session/${encodeURIComponent(state.session.id)}/chat`, {
                method: 'POST',
                body: JSON.stringify({ message: text }),
            });
        } catch (err) {
            stopTyping(state.typing);
            state.typing = null;
            setTalking(false);
            appendMessage('error', `发不出去：${err.message}`);
        } finally {
            state.sending = false;
        }
    }

    async function stopTalking() {
        if (!state.session) return;
        try { await api(`/session/${encodeURIComponent(state.session.id)}/abort`, { method: 'POST' }); } catch (_) { /* 忽略 */ }
        stopTyping(state.typing);
        state.typing = null;
        setTalking(false);
        finishStreaming();
    }

    // ------------------------------------------------------------------
    // 引用
    // ------------------------------------------------------------------
    function addRef(ref) {
        if (!ref || !ref.id) return;
        if (state.refs.some((item) => item.id === ref.id)) return;
        state.refs.push(ref);
        renderRefs();
        const token = `@${ref.label}`;
        const value = el.input.value;
        el.input.value = value && !value.endsWith(' ') ? `${value} ${token} ` : `${value}${token} `;
        el.input.focus();
        autoGrow(el.input);
    }

    function removeRef(id) {
        state.refs = state.refs.filter((item) => item.id !== id);
        renderRefs();
    }

    function renderRefs() {
        if (!el.refs) return;
        el.refs.textContent = '';
        if (!state.refs.length) {
            el.refs.hidden = true;
            return;
        }
        el.refs.hidden = false;
        state.refs.forEach((ref) => {
            const chip = document.createElement('span');
            chip.className = 'ca-ref-chip';
            if (ref.thumb) {
                const img = document.createElement('img');
                img.src = ref.thumb;
                img.alt = '';
                chip.appendChild(img);
            }
            const label = document.createElement('span');
            label.textContent = ref.label;
            chip.appendChild(label);
            const remove = document.createElement('button');
            remove.type = 'button';
            remove.setAttribute('aria-label', `移除 ${ref.label}`);
            remove.innerHTML = '<i data-lucide="x"></i>';
            remove.addEventListener('click', () => removeRef(ref.id));
            chip.appendChild(remove);
            el.refs.appendChild(chip);
        });
        refreshIcons();
    }

    function clearRefs() {
        state.refs = [];
        renderRefs();
    }

    function buildRefMenu() {
        const items = [];
        const selected = selectionList();
        if (selected.length) {
            items.push({ group: '选中的节点', list: selected.map((id) => {
                const node = canvasNodeList().find((item) => item.id === id);
                return { id, label: node ? nodeTitle(node) : id, kind: 'node' };
            }) });
        }
        const others = canvasNodeList()
            .filter((node) => !selected.includes(node.id))
            .slice(-12)
            .reverse()
            .map((node) => ({
                id: node.id,
                label: nodeTitle(node),
                kind: 'node',
                thumb: node.images && node.images[0] && (node.images[0].thumb || node.images[0].url || node.images[0].preview),
            }));
        if (others.length) items.push({ group: '画布上的节点', list: others });
        return items;
    }

    // ------------------------------------------------------------------
    // 浮层
    // ------------------------------------------------------------------
    function closePopover() {
        if (!el.popover) return;
        el.popover.hidden = true;
        el.popover.textContent = '';
        state.popover = null;
    }

    function positionPopover(anchor) {
        if (!el.popover || !anchor) return;
        const rect = anchor.getBoundingClientRect();
        const width = Math.min(340, window.innerWidth - 32);
        el.popover.style.width = `${width}px`;
        let left = rect.left;
        if (left + width > window.innerWidth - 12) left = window.innerWidth - width - 12;
        el.popover.style.left = `${Math.max(12, left)}px`;
        const spaceBelow = window.innerHeight - rect.bottom;
        const height = Math.min(el.popover.scrollHeight || 260, 320);
        if (spaceBelow < height + 16 && rect.top > height + 16) {
            el.popover.style.top = `${rect.top - height - 8}px`;
        } else {
            el.popover.style.top = `${rect.bottom + 8}px`;
        }
    }

    // 斜杠指令：不是"假装有技能"，而是把一句完整的请求替用户写进输入框。
    const SKILLS = [
        { cmd: '/看图', text: '看看我现在画布上有什么，用一句话总结重点。' },
        { cmd: '/连起来', text: '把当前选中的节点按数据流顺序连起来。' },
        { cmd: '/跑一下', text: '把当前选中的生成节点依次运行一遍。' },
        { cmd: '/搭一套', text: '帮我搭一套「文生图 → 图生视频」的节点流程，提示词先留空。' },
        { cmd: '/改提示词', text: '把选中的生成节点提示词改成：' },
    ];

    function applySkill(text) {
        const value = String(el.input.value || '').replace(/\/\s*$/, '');
        el.input.value = `${value}${value && !value.endsWith(' ') ? ' ' : ''}${text}`;
        el.input.focus();
        autoGrow(el.input);
        closePopover();
    }

    function openSkillsPopover() {
        el.popover.textContent = '';
        const head = document.createElement('div');
        head.className = 'ca-pop-group';
        head.textContent = '斜杠指令';
        el.popover.appendChild(head);
        SKILLS.forEach((skill) => {
            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'ca-pop-item ca-pop-skill';
            const name = document.createElement('span');
            name.textContent = skill.cmd;
            const desc = document.createElement('span');
            desc.className = 'ca-pop-sub';
            desc.textContent = skill.text;
            button.appendChild(name);
            button.appendChild(desc);
            button.addEventListener('click', () => applySkill(skill.text));
            el.popover.appendChild(button);
        });
        el.popover.hidden = false;
        positionPopover(el.skills);
        state.popover = 'skills';
    }

    function openRefPopover() {
        const groups = buildRefMenu();
        el.popover.textContent = '';
        if (!groups.length) {
            el.popover.innerHTML = '<div class="ca-pop-empty">画布上还没有节点，先建一个再来引用。</div>';
        } else {
            groups.forEach((group) => {
                const head = document.createElement('div');
                head.className = 'ca-pop-group';
                head.textContent = group.group;
                el.popover.appendChild(head);
                group.list.forEach((item) => {
                    const button = document.createElement('button');
                    button.type = 'button';
                    button.className = 'ca-pop-item';
                    button.textContent = item.label;
                    button.addEventListener('click', () => {
                        addRef(item);
                        closePopover();
                    });
                    el.popover.appendChild(button);
                });
            });
        }
        el.popover.hidden = false;
        positionPopover(el.addRef);
        state.popover = 'refs';
    }

    function openModelPopover() {
        if (!state.session) { ensureSession().then(openModelPopover); return; }
        el.popover.textContent = '';
        const groups = state.models || [];
        if (!groups.length) {
            el.popover.innerHTML = '<div class="ca-pop-empty">没有读到可用模型。<br>请先在「API 设置」里配好并填写密钥。</div>';
        } else {
            groups.forEach((group) => {
                const head = document.createElement('div');
                head.className = 'ca-pop-group';
                head.textContent = group.label || group.provider;
                el.popover.appendChild(head);
                (group.models || []).forEach((model) => {
                    const button = document.createElement('button');
                    button.type = 'button';
                    button.className = 'ca-pop-item';
                    const name = document.createElement('span');
                    name.textContent = model.label || model.id;
                    button.appendChild(name);
                    if (model.id === state.session.model) {
                        const check = document.createElement('span');
                        check.className = 'ca-pop-check';
                        check.textContent = '✓';
                        button.appendChild(check);
                    }
                    button.addEventListener('click', () => selectModel(group.provider, model.id));
                    el.popover.appendChild(button);
                });
            });
        }
        el.popover.hidden = false;
        positionPopover(el.model);
        state.popover = 'models';
    }

    async function selectModel(provider, model) {
        closePopover();
        try {
            if (!state.session || !state.session.id) {
                await ensureSession();
            }
            if (!state.session || !state.session.id) {
                toast('会话还没建好，先刷新一下页面再试');
                return;
            }
            const data = await api(`/session/${encodeURIComponent(state.session.id)}`, {
                method: 'PATCH',
                body: JSON.stringify({ provider, model }),
            });
            state.session = data.session || state.session;
            updateHeader();
            updateModelLabel();
        } catch (err) {
            toast(`换模型失败：${err.message}`);
        }
    }

    function openSettingsPopover() {
        if (!state.session) { ensureSession().then(openSettingsPopover); return; }
        el.popover.textContent = '';
        const head = document.createElement('div');
        head.className = 'ca-pop-group';
        head.textContent = '创作设置';
        el.popover.appendChild(head);

        const row = document.createElement('label');
        row.className = 'ca-pop-item';
        row.style.cursor = 'pointer';
        const text = document.createElement('span');
        text.innerHTML = '改动前先问我<span class="ca-pop-sub">关掉后助手可以不经批准就建/改/跑节点</span>';
        const toggle = document.createElement('input');
        toggle.type = 'checkbox';
        toggle.checked = Boolean(state.session.approval);
        toggle.style.marginLeft = 'auto';
        toggle.addEventListener('change', async () => {
            try {
                const data = await api(`/session/${encodeURIComponent(state.session.id)}`, {
                    method: 'PATCH',
                    body: JSON.stringify({ approval: toggle.checked }),
                });
                state.session = data.session || state.session;
                toast(toggle.checked ? '已开启：改动前会先问你' : '已关闭：助手会直接动手');
            } catch (err) {
                toggle.checked = !toggle.checked;
                toast(`设置没保存：${err.message}`);
            }
        });
        row.append(text, toggle);
        el.popover.appendChild(row);

        const info = document.createElement('div');
        info.className = 'ca-pop-group';
        info.textContent = `会话：${state.session.id}`;
        el.popover.appendChild(info);

        el.popover.hidden = false;
        positionPopover(el.settings);
        state.popover = 'settings';
    }

    // ------------------------------------------------------------------
    // 开关面板
    // ------------------------------------------------------------------
    function setOpen(open) {
        if (!el.panel) return;
        el.panel.classList.toggle('open', open);
        el.panel.setAttribute('aria-hidden', open ? 'false' : 'true');
        if (el.toggle) el.toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
        if (!open) {
            closePopover();
            stopPolling();
        } else {
            ensureSession().then((session) => {
                if (session) startPolling();
            });
            refreshIcons();
            setTimeout(() => el.input && el.input.focus(), 220);
        }
    }

    // ------------------------------------------------------------------
    // 绑定
    // ------------------------------------------------------------------
    function bind() {
        el.panel = byId('rhAgentPanel');
        el.toggle = byId('rhAgentToggle');
        el.messages = byId('caMessages');
        el.empty = byId('caEmpty');
        el.approvals = byId('caApprovals');
        el.input = byId('caInput');
        el.refs = byId('caRefs');
        el.send = byId('caSend');
        el.stop = byId('caStop');
        el.model = byId('caModel');
        el.modelLabel = byId('caModelLabel');
        el.settings = byId('caSettings');
        el.addRef = byId('caAddRef');
        el.skills = byId('caSkills');
        el.popover = byId('caPopover');
        el.title = byId('caTitle');
        el.subtitle = byId('caSubtitle');

        if (!el.panel || !el.input) return false;

        el.toggle && el.toggle.addEventListener('click', () => setOpen(!el.panel.classList.contains('open')));
        byId('caClose') && byId('caClose').addEventListener('click', () => setOpen(false));
        byId('caNewChat') && byId('caNewChat').addEventListener('click', async () => {
            if (!state.session) return;
            try {
                await api(`/session/${encodeURIComponent(state.session.id)}`, { method: 'DELETE' });
            } catch (_) { /* 已经删了也无所谓 */ }
            state.session = null;
            state.cursor = 0;
            state.toolCards.clear();
            if (state.executing) state.executing.clear();
            el.messages.textContent = '';
            restartEmptyHint();
            ensureSession();
        });

        el.send && el.send.addEventListener('click', send);
        el.stop && el.stop.addEventListener('click', stopTalking);

        el.input.addEventListener('keydown', (event) => {
            if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
                event.preventDefault();
                send();
            }
            if (event.key === 'Escape') closePopover();
        });
        el.input.addEventListener('input', () => {
            autoGrow(el.input);
            // 刚敲下 "/" 就把指令菜单顶出来，省得用户再去找按钮。
            if (/(^|\s)\/$/.test(el.input.value) && state.popover !== 'skills') {
                closePopover();
                openSkillsPopover();
            }
        });

        el.addRef && el.addRef.addEventListener('click', (event) => {
            event.stopPropagation();
            if (state.popover === 'refs') { closePopover(); return; }
            closePopover();
            openRefPopover();
        });
        el.model && el.model.addEventListener('click', (event) => {
            event.stopPropagation();
            if (state.popover === 'models') { closePopover(); return; }
            closePopover();
            openModelPopover();
        });
        el.settings && el.settings.addEventListener('click', (event) => {
            event.stopPropagation();
            if (state.popover === 'settings') { closePopover(); return; }
            closePopover();
            openSettingsPopover();
        });
        el.skills && el.skills.addEventListener('click', (event) => {
            event.stopPropagation();
            if (state.popover === 'skills') { closePopover(); return; }
            closePopover();
            openSkillsPopover();
        });

        document.addEventListener('click', (event) => {
            if (!el.popover || el.popover.hidden) return;
            if (el.popover.contains(event.target)) return;
            if (el.addRef && el.addRef.contains(event.target)) return;
            if (el.model && el.model.contains(event.target)) return;
            if (el.settings && el.settings.contains(event.target)) return;
            closePopover();
        });

        el.messages.addEventListener('click', (event) => {
            const suggestion = event.target.closest('[data-ca-suggest]');
            if (!suggestion) return;
            el.input.value = suggestion.dataset.caSuggest || '';
            autoGrow(el.input);
            send();
        });

        window.addEventListener('resize', () => { if (state.popover) closePopover(); });
        return true;
    }

    function restartEmptyHint() {
        el.messages.innerHTML = `
            <div class="ca-empty" id="caEmpty">
                <p class="ca-empty-title">让助手帮你搭画布</p>
                <p class="ca-empty-hint">它能建节点、连线、跑生成。不会改你的项目和已有内容——除非你点头。</p>
                <div class="ca-suggestions">
                    <button type="button" data-ca-suggest="看看我现在画布上有什么">看看画布上有什么</button>
                    <button type="button" data-ca-suggest="帮我建一个文生图节点，提示词先空着">建一个文生图节点</button>
                    <button type="button" data-ca-suggest="把选中的两个节点连起来">把选中的节点连起来</button>
                </div>
            </div>`;
        el.empty = byId('caEmpty');
    }

    function boot() {
        if (!bind()) return;
        if (window.IC_CANVAS_AGENT_DISABLED) return;
        // 画布可能稍后才把 canvasId 准备好，这里只预热一次会话，不主动打开面板。
        ensureSession().then((session) => {
            if (!session) return;
            startPolling();
        });
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', boot);
    } else {
        boot();
    }

    window.CanvasAgent = {
        open: () => setOpen(true),
        close: () => setOpen(false),
        refresh: () => ensureSession(),
        state,
    };
}());