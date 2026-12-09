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
        renderedSession: '',  // 已经回显过历史的会话，避免重复渲染
        history: null,        // 最近一次拉到的历史对话列表
        queuedNotes: [],      // 正在排队的消息气泡上的「已排队」提示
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
        // 新一轮对话开始时，工具活动重新分组，避免所有调用堆进同一个长列表。
        if (role === 'user' || role === 'assistant') state.actGroup = null;
        const wrap = document.createElement('div');
        wrap.className = `ca-msg ca-msg-${role}`;
        const bubble = document.createElement('div');
        bubble.className = 'ca-bubble';
        if (role === 'assistant') renderRichText(bubble, text);
        else bubble.textContent = text;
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

    // 「已排队」只在这一轮跑完之前有意义：pi 会把排队消息放在当前轮之后处理，
    // 队列空了就把提示收掉，聊天记录里只留正常的用户气泡。
    function markQueued(wrap) {
        if (!wrap || !wrap.parentNode) return;
        const note = document.createElement('div');
        note.className = 'ca-msg-meta ca-queued-note';
        note.textContent = '已排队 · 等当前这一轮结束再处理';
        wrap.appendChild(note);
        state.queuedNotes.push(note);
        scrollToBottom();
    }

    function clearQueuedNotes() {
        if (!state.queuedNotes.length) return;
        state.queuedNotes.forEach((note) => {
            if (note && note.parentNode) note.remove();
        });
        state.queuedNotes = [];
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

    const NODE_TYPE_LABELS = {
        'smart-image-generation': '图片生成',
        'smart-video-generation': '视频生成',
        'smart-image-upload': '图片上传',
        'smart-prompt': '提示词',
        'smart-loop': '循环',
        'smart-note': '便签',
        'smart-workflow-group': '组织框',
    };

    function typeLabel(kind) {
        if (!kind) return '';
        return NODE_TYPE_LABELS[kind] || String(kind).replace(/^smart-/, '').replace(/-/g, ' ');
    }

    function summarizeInput(input) {
        if (!input || typeof input !== 'object') return '';
        const bits = [];
        // 括号写清楚：id 是给模型看的，用户只需要知道动了哪个节点。
        const nodeIds = input.node_ids
            ? [].concat(input.node_ids)
            : (input.node_id ? [input.node_id] : []);
        if (nodeIds.length) bits.push(`节点 ${nodeIds.join('、')}`);
        const kind = input.type || input.kind;
        if (kind) bits.push(typeLabel(kind));
        if (input.title) {
            const title = String(input.title).replace(/\s+/g, ' ').trim();
            bits.push(`「${title.slice(0, 36)}${title.length > 36 ? '…' : ''}」`);
        }
        if (input.from_node_id && input.to_node_id) bits.push(`${input.from_node_id} → ${input.to_node_id}`);
        if (input.prompt) {
            const prompt = String(input.prompt).replace(/\s+/g, ' ').trim();
            bits.push(`「${prompt.slice(0, 46)}${prompt.length > 46 ? '…' : ''}」`);
        }
        return bits.join(' · ');
    }

    // ------------------------------------------------------------------
    // 轻量 Markdown：只处理粗体、行内代码、围栏代码、列表和标题。
    // 全部用 createElement/textContent 拼，不把模型输出直接塞 innerHTML。
    // ------------------------------------------------------------------
    function appendInline(parent, text) {
        const pattern = /(\*\*[^*\n]+\*\*|`[^`\n]+`)/g;
        let last = 0;
        let match;
        while ((match = pattern.exec(text))) {
            if (match.index > last) parent.appendChild(document.createTextNode(text.slice(last, match.index)));
            const token = match[0];
            if (token.startsWith('**')) {
                const strong = document.createElement('strong');
                strong.textContent = token.slice(2, -2);
                parent.appendChild(strong);
            } else {
                const code = document.createElement('code');
                code.textContent = token.slice(1, -1);
                parent.appendChild(code);
            }
            last = pattern.lastIndex;
        }
        if (last < text.length) parent.appendChild(document.createTextNode(text.slice(last)));
    }

    function renderRichText(container, text) {
        const raw = String(text == null ? '' : text).replace(/\r\n?/g, '\n');
        container.textContent = '';
        if (!raw) return;

        let list = null;
        let paraLines = [];
        let codeBlock = null;

        const flushParagraph = () => {
            if (!paraLines.length) return;
            const paragraph = document.createElement('p');
            paraLines.forEach((line, index) => {
                if (index) paragraph.appendChild(document.createElement('br'));
                appendInline(paragraph, line);
            });
            container.appendChild(paragraph);
            paraLines = [];
        };
        const closeList = () => { list = null; };
        const closeCode = () => {
            if (codeBlock) container.appendChild(codeBlock);
            codeBlock = null;
        };

        raw.split('\n').forEach((line) => {
            if (/^\s*```/.test(line)) {
                flushParagraph();
                closeList();
                if (codeBlock) closeCode();
                else {
                    codeBlock = document.createElement('pre');
                    const code = document.createElement('code');
                    codeBlock.appendChild(code);
                }
                return;
            }
            if (codeBlock) {
                const code = codeBlock.firstChild;
                code.textContent += (code.textContent ? '\n' : '') + line;
                return;
            }
            if (!line.trim()) {
                flushParagraph();
                closeList();
                return;
            }
            const heading = line.match(/^(#{1,6})\s+(.*)$/);
            if (heading) {
                flushParagraph();
                closeList();
                const node = document.createElement('div');
                node.className = 'ca-md-h';
                appendInline(node, heading[2]);
                container.appendChild(node);
                return;
            }
            const bullet = line.match(/^\s*[-*•]\s+(.*)$/);
            const ordered = line.match(/^\s*\d+[.)]\s+(.*)$/);
            if (bullet || ordered) {
                flushParagraph();
                const tag = bullet ? 'ul' : 'ol';
                if (!list || list.tagName.toLowerCase() !== tag) {
                    list = document.createElement(tag);
                    container.appendChild(list);
                }
                const item = document.createElement('li');
                appendInline(item, (bullet || ordered)[1]);
                list.appendChild(item);
                return;
            }
            closeList();
            paraLines.push(line);
        });

        flushParagraph();
        closeCode();
    }

    // ------------------------------------------------------------------
    // 工具活动
    // ------------------------------------------------------------------
    const TOOL_STATUS_ICONS = {
        running: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M21 12a9 9 0 1 1-6.2-8.56"/></svg>',
        done: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>',
        error: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="10"/><path d="M12 8v4"/><path d="M12 16h.01"/></svg>',
    };

    function setToolStatus(card, status) {
        if (!card) return;
        const next = status === 'done' ? 'done' : (status === 'error' ? 'error' : 'running');
        card.classList.remove('is-running', 'is-done', 'is-error');
        card.classList.add(`is-${next}`);
        const icon = card.querySelector('.ca-tool-ico');
        if (icon) icon.innerHTML = TOOL_STATUS_ICONS[next];
    }

    function toggleToolCard(card, open) {
        if (!card) return;
        const body = card.querySelector('.ca-tool-body');
        const head = card.querySelector('.ca-tool-head');
        if (!body) return;
        const next = typeof open === 'boolean' ? open : body.hidden;
        body.hidden = !next;
        card.classList.toggle('is-open', next);
        if (head) head.setAttribute('aria-expanded', next ? 'true' : 'false');
    }

    function ensureActGroup() {
        if (state.actGroup && state.actGroup.parentNode === el.messages) return state.actGroup;
        const group = document.createElement('div');
        group.className = 'ca-acts';
        el.messages.appendChild(group);
        state.actGroup = group;
        return group;
    }

    // ------------------------------------------------------------------
    // 错误
    // ------------------------------------------------------------------
    function describeError(raw) {
        const text = String(raw || '');
        if (/no provider|没有可用(渠道|渠道)|unsupported provider|model.*not.*available/i.test(text)) {
            return {
                title: '这个模型暂时没有可用渠道',
                body: '这条消息没有发出去。换一个模型再试，或稍后重新发送。',
            };
        }
        if (/401|403|unauthorized|forbidden|api key|密钥|凭据|credential/i.test(text)) {
            return { title: '模型凭据不可用', body: '当前配置组里的密钥可能失效了。换一个模型，或让管理员检查配置。' };
        }
        if (/timeout|timed out|超时/i.test(text)) {
            return { title: '等太久，请求超时了', body: '可以重试一次；如果一直超时，换一个更快的模型。' };
        }
        if (/ECONN|fetch failed|network|网络|connection/i.test(text)) {
            return { title: '连不上服务', body: '检查服务是否在运行、网络是否正常，然后重试。' };
        }
        return { title: '这次没有跑成功', body: '可以重试一次；如果一直失败，展开详情看看具体原因。' };
    }

    function appendError(message) {
        clearEmpty();
        state.actGroup = null;
        const raw = String(message || '助手出错了');
        const info = describeError(raw);

        const wrap = document.createElement('div');
        wrap.className = 'ca-msg ca-msg-error';
        const card = document.createElement('div');
        card.className = 'ca-error-card';
        card.innerHTML = `
            <div class="ca-error-head">
                <span class="ca-error-ico" aria-hidden="true"><i data-lucide="alert-triangle"></i></span>
                <div class="ca-error-copy">
                    <p class="ca-error-title"></p>
                    <p class="ca-error-body"></p>
                </div>
            </div>
            <div class="ca-error-actions">
                <button type="button" class="ca-error-action" data-ca-action="models">换个模型</button>
                <button type="button" class="ca-error-action" data-ca-action="retry">重试</button>
                <button type="button" class="ca-error-action" data-ca-action="raw">查看详情</button>
            </div>
            <pre class="ca-error-raw" hidden></pre>`;

        card.querySelector('.ca-error-title').textContent = info.title;
        card.querySelector('.ca-error-body').textContent = info.body;
        card.querySelector('.ca-error-raw').textContent = raw;
        const retry = card.querySelector('[data-ca-action="retry"]');
        if (retry && !state.lastSent) retry.disabled = true;

        wrap.appendChild(card);
        el.messages.appendChild(wrap);
        refreshIcons();
        scrollToBottom();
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
                <button type="button" class="ca-tool-head" aria-expanded="false">
                    <span class="ca-tool-ico" aria-hidden="true"></span>
                    <span class="ca-tool-main">
                        <span class="ca-tool-name"></span>
                        <span class="ca-tool-sum"></span>
                    </span>
                    <span class="ca-tool-chevron" aria-hidden="true"></span>
                </button>
                <div class="ca-tool-body" hidden></div>`;
            ensureActGroup().appendChild(card);
            setToolStatus(card, 'running');
            keepTypingAtBottom();
            state.toolCards.set(call.id, card);
        }
        if (call.evtSeen) card.dataset.evtSeen = '1';
        card.querySelector('.ca-tool-name').textContent = call.label || toolLabel(call.tool);
        const summary = summarizeInput(call.input);
        const sumEl = card.querySelector('.ca-tool-sum');
        if (sumEl) {
            sumEl.textContent = summary;
            sumEl.hidden = !summary;
        }
        if (call.status === 'done') setToolStatus(card, 'done');
        else if (call.status === 'error') setToolStatus(card, 'error');
        else if (!card.classList.contains('is-done') && !card.classList.contains('is-error')) setToolStatus(card, 'running');
        scrollToBottom();
        return card;
    }

    function setToolResult(callId, ok, text) {
        const card = state.toolCards.get(callId);
        if (!card) return;
        setToolStatus(card, ok ? 'done' : 'error');
        const body = card.querySelector('.ca-tool-body');
        if (body && text) body.textContent = String(text).slice(0, 600);
        // 失败时自动展开详情，用户不用再猜是哪一步炸了。
        if (!ok && text) toggleToolCard(card, true);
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
                const view = appendMessage('assistant', '');
                view.bubble.classList.add('is-streaming');
                state.streaming = { wrap: view.wrap, bubble: view.bubble, raw: '' };
            }
            state.streaming.raw += text;
            renderRichText(state.streaming.bubble, state.streaming.raw);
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
                    appendError(String(msg.errorMessage));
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
                if (card) setToolStatus(card, 'error');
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
            clearQueuedNotes();
            setTalking(false);
            return;
        }
        if (type === 'queue_update') {
            // 队列空了说明排队的那几句已经轮到处理，提示可以收掉了
            const pending = [...(event.followUp || []), ...(event.steering || [])];
            if (!pending.length) clearQueuedNotes();
            return;
        }
        if (type === 'error') {
            const message = String(event.message || event.error || '助手出错了');
            stopTyping(state.typing);
            state.typing = null;
            finishStreaming();
            appendError(message);
            setTalking(false);
            return;
        }
        if (type === 'proc_exit') {
            stopTyping(state.typing);
            state.typing = null;
            finishStreaming();
            appendError(String(event.message || '助手进程退出了'));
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
            const raw = state.streaming.raw || '';
            if (!raw.trim()) state.streaming.wrap.remove();
            else renderRichText(state.streaming.bubble, raw);
            state.streaming.bubble.classList.remove('is-streaming');
            state.streaming = null;
        }
    }

    function setTalking(talking) {
        state.talking = talking;
        // 发送键一直留着：助手说话时再发一句会被排到这一轮后面，
        // 不是被拒绝，所以没必要把入口藏起来。停止键只在跑的时候出现。
        if (el.send) {
            el.send.hidden = false;
            el.send.title = talking ? '排队发送：等这一轮结束再处理' : '发送';
            el.send.setAttribute('aria-label', talking ? '排队发送' : '发送');
        }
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
            setSubtitle('当前页面没有打开画布', 'warn');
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
            // 打开页面/切回画布时，把这段会话已经聊过的内容回显出来。
            if (state.session.id !== state.renderedSession && !state.sending) {
                renderTranscript(state.session.messages);
                state.renderedSession = state.session.id;
            }
            return state.session;
        } catch (err) {
            setSubtitle('助手连不上，检查服务是否在运行', 'warn');
            toast(`画布助手没启动起来：${err.message}`);
            return null;
        }
    }

    function shortModelName(name) {
        const text = String(name || '');
        return text.includes('/') ? text.split('/').pop() : text;
    }

    // 把服务端存下来的对话回显到面板里：用户问的、助手答的，按顺序铺开。
    function renderTranscript(messages) {
        state.actGroup = null;
        state.streaming = null;
        state.toolCards.clear();
        el.messages.textContent = '';
        const list = (Array.isArray(messages) ? messages : [])
            .filter((item) => item && (item.role === 'user' || item.role === 'assistant'))
            .filter((item) => String(item.content || '').trim());
        if (!list.length) {
            restartEmptyHint();
            return;
        }
        list.forEach((item) => appendMessage(item.role, String(item.content)));
        scrollToBottom();
    }

    function historyTime(ts) {
        const value = Number(ts || 0);
        if (!value) return '';
        const diff = Date.now() - value * 1000;
        if (diff < 60 * 1000) return '刚刚';
        if (diff < 60 * 60 * 1000) return `${Math.floor(diff / 60000)} 分钟前`;
        if (diff < 24 * 60 * 60 * 1000) return `${Math.floor(diff / 3600000)} 小时前`;
        return new Date(value * 1000).toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' });
    }

    async function openHistoryPopover() {
        if (!state.canvasId) await ensureSession();
        if (!state.canvasId) { toast('当前页面没有打开画布'); return; }
        el.popover.textContent = '';
        el.popover.hidden = false;
        const loading = document.createElement('div');
        loading.className = 'ca-pop-empty';
        loading.textContent = '正在读取历史对话…';
        el.popover.appendChild(loading);
        positionPopover(el.history);
        state.popover = 'history';
        try {
            const data = await api(`/history?canvas_id=${encodeURIComponent(state.canvasId)}`);
            if (state.popover !== 'history') return;
            const list = (data && data.sessions) || [];
            state.history = list;
            el.popover.textContent = '';
            const head = document.createElement('div');
            head.className = 'ca-pop-group';
            head.textContent = '这张画布的历史对话';
            el.popover.appendChild(head);
            if (!list.length) {
                const empty = document.createElement('div');
                empty.className = 'ca-pop-empty';
                empty.textContent = '还没有历史对话。聊过之后会自动留在这里。';
                el.popover.appendChild(empty);
            }
            list.forEach((item) => {
                const row = document.createElement('div');
                row.className = 'ca-pop-row';
                const button = document.createElement('button');
                button.type = 'button';
                button.className = 'ca-pop-item ca-pop-hist';
                if (item.active) button.classList.add('is-current');
                const text = document.createElement('span');
                text.className = 'ca-pop-text';
                const title = document.createElement('span');
                title.className = 'ca-pop-title';
                title.textContent = item.title || '新对话';
                const meta = document.createElement('span');
                meta.className = 'ca-pop-meta';
                const count = Number(item.message_count || 0);
                meta.textContent = [
                    count ? `${count} 条消息` : '空对话',
                    historyTime(item.updated_at),
                    item.active ? '当前' : '',
                ].filter(Boolean).join(' · ');
                text.appendChild(title);
                text.appendChild(meta);
                button.appendChild(text);
                button.addEventListener('click', () => resumeHistory(item.id));
                row.appendChild(button);
                if (!item.active) {
                    const archive = document.createElement('button');
                    archive.type = 'button';
                    archive.className = 'ca-pop-archive';
                    archive.title = '归档这段对话';
                    archive.setAttribute('aria-label', `归档「${item.title || '新对话'}」`);
                    archive.innerHTML = '<i data-lucide="archive"></i>';
                    archive.addEventListener('click', (event) => {
                        event.stopPropagation();
                        archiveHistory(item.id, row);
                    });
                    row.appendChild(archive);
                }
                el.popover.appendChild(row);
            });
            refreshIcons();
            positionPopover(el.history);
        } catch (err) {
            if (state.popover !== 'history') return;
            el.popover.innerHTML = '';
            const failed = document.createElement('div');
            failed.className = 'ca-pop-empty';
            failed.textContent = `读取历史失败：${err.message}`;
            el.popover.appendChild(failed);
            positionPopover(el.history);
        }
    }

    async function archiveHistory(sessionId, row) {
        if (!sessionId) return;
        try {
            await api(`/session/${encodeURIComponent(sessionId)}/archive`, { method: 'POST' });
            state.history = (state.history || []).filter((item) => item.id !== sessionId);
            if (row && row.parentElement) row.remove();
            if (!el.popover.querySelectorAll('.ca-pop-hist').length) {
                const empty = document.createElement('div');
                empty.className = 'ca-pop-empty';
                empty.textContent = '还没有历史对话。聊过之后会自动留在这里。';
                el.popover.appendChild(empty);
            }
            positionPopover(el.history);
            toast('已归档');
        } catch (err) {
            toast(`归档失败：${err.message}`);
        }
    }

    async function resumeHistory(sessionId) {
        if (!sessionId || state.sending) return;
        closePopover();
        try {
            const data = await api(`/session/${encodeURIComponent(sessionId)}/resume`, { method: 'POST' });
            const session = data && data.session;
            if (!session || !session.id) throw new Error('没有拿到会话');
            state.session = session;
            state.cursor = Number(session.event_cursor || 0);
            state.renderedSession = '';
            state.lastSent = '';
            if (state.executing) state.executing.clear();
            renderTranscript(session.messages);
            state.renderedSession = session.id;
            updateHeader();
            updateModelLabel();
            setOpen(true);
            toast('已接续这段对话');
        } catch (err) {
            toast(`接续对话失败：${err.message}`);
        }
    }

    function setSubtitle(text, tone = 'ok') {
        if (!el.subtitle) return;
        el.subtitle.textContent = text;
        const sub = el.subtitle.closest('.ca-sub');
        if (sub) sub.dataset.tone = tone;
    }

    function updateHeader() {
        const session = state.session;
        if (!session) return;
        const model = session.model || '';
        setSubtitle(
            model ? `模型：${shortModelName(session.model_label || model)}` : '还没选模型，点下方「选模型」',
            model ? 'ok' : 'warn'
        );
    }

    function updateModelLabel() {
        if (!el.modelLabel || !state.session) return;
        const full = String(state.session.model_label || state.session.model || '');
        el.modelLabel.textContent = full ? shortModelName(full) : '选模型';
        if (el.model) el.model.title = full ? `当前模型：${full}` : '选择模型';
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
        const wasTalking = state.talking;
        state.sending = true;
        state.sendingAt = Date.now();
        state.session.hasRun = true;
        state.lastSent = text;
        el.input.value = '';
        autoGrow(el.input);
        const message = appendMessage('user', text);
        clearRefs();
        // 助手还在说话时又发一句：文字正在往下流，再加个"正在输入"的点点是
        // 噪音；气泡上的「已排队」已经说明它要等这一轮。只有空闲开新轮才要点点。
        if (!wasTalking) state.typing = appendTyping();
        setTalking(true);
        try {
            const data = await api(`/session/${encodeURIComponent(state.session.id)}/chat`, {
                method: 'POST',
                body: JSON.stringify({ message: text }),
            });
            if (data && data.queued) markQueued(message && message.wrap);
        } catch (err) {
            // 没发出去就把气泡收回、把这句话放回输入框，别让用户重打一遍
            if (message && message.wrap && message.wrap.parentNode) message.wrap.remove();
            if (el.input && !el.input.value) {
                el.input.value = text;
                autoGrow(el.input);
            }
            // 本来就还在跑的话，这一轮没结束，不能把"正在说话"状态清掉
            if (!wasTalking) {
                stopTyping(state.typing);
                state.typing = null;
                setTalking(false);
            }
            appendError(`发不出去：${err.message}`);
        } finally {
            state.sending = false;
        }
    }

    async function stopTalking() {
        if (!state.session) return;
        try { await api(`/session/${encodeURIComponent(state.session.id)}/abort`, { method: 'POST' }); } catch (_) { /* 忽略 */ }
        stopTyping(state.typing);
        state.typing = null;
        // 停止的意思是整批都停：后端会连排队消息一起清掉，提示也跟着收
        clearQueuedNotes();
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
                    name.textContent = model.name || model.label || model.id;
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
            // 面板已经有会话时直接接着轮询，避免「接续历史」之后又用一次
            // GET /session 把刚接上的会话覆盖掉。
            if (state.session) {
                startPolling();
            } else {
                ensureSession().then((session) => {
                    if (session) startPolling();
                });
            }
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
        el.history = byId('caHistory');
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
            state.actGroup = null;
            state.lastSent = '';
            state.renderedSession = '';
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
        el.history && el.history.addEventListener('click', (event) => {
            event.stopPropagation();
            if (state.popover === 'history') { closePopover(); return; }
            closePopover();
            openHistoryPopover();
        });

        document.addEventListener('click', (event) => {
            if (!el.popover || el.popover.hidden) return;
            if (el.popover.contains(event.target)) return;
            if (el.addRef && el.addRef.contains(event.target)) return;
            if (el.model && el.model.contains(event.target)) return;
            if (el.settings && el.settings.contains(event.target)) return;
            if (el.history && el.history.contains(event.target)) return;
            closePopover();
        });

        el.messages.addEventListener('click', (event) => {
            const toolHead = event.target.closest('.ca-tool-head');
            if (toolHead) {
                const card = toolHead.closest('.ca-tool-card');
                const body = card && card.querySelector('.ca-tool-body');
                if (body && body.textContent.trim()) toggleToolCard(card);
                return;
            }

            const action = event.target.closest('[data-ca-action]');
            if (action) {
                const kind = action.dataset.caAction;
                if (kind === 'models') {
                    openModelPopover();
                } else if (kind === 'retry') {
                    if (!state.lastSent) {
                        toast('没有可以重发的消息。');
                        return;
                    }
                    el.input.value = state.lastSent;
                    autoGrow(el.input);
                    send();
                } else if (kind === 'raw') {
                    const card = action.closest('.ca-error-card');
                    const raw = card && card.querySelector('.ca-error-raw');
                    if (raw) {
                        raw.hidden = !raw.hidden;
                        action.textContent = raw.hidden ? '查看详情' : '收起详情';
                    }
                }
                return;
            }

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
        state.actGroup = null;
        el.messages.innerHTML = `
            <div class="ca-empty" id="caEmpty">
                <p class="ca-empty-title">让小布帮你搭画布</p>
                <p class="ca-empty-hint">小布能建节点、连线、跑生成。改动前会先征求你同意，不会动你的项目和已有内容。</p>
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