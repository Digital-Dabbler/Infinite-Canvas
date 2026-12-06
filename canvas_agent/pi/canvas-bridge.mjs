// 画布助手 · pi 侧唯一扩展
//
// pi 被拉起时用 `-e` 加载这个文件。它做两件事：
//   1. 把「无限画布项目」注册成 pi 的一个模型 provider，指向本机 Python 的模型代理
//      —— 真实上游密钥在后端，这里拿到的只是每个会话一次性令牌。
//   2. （步骤 3）向本机后端要画布工具清单，逐个注册成 pi 工具；工具真正执行在前端。
//
// 环境变量（由 pi_manager.py 注入）：
//   CANVAS_AGENT_BASE     本机后端地址，默认 http://127.0.0.1:3000
//   CANVAS_AGENT_TOKEN    会话令牌
//   CANVAS_AGENT_SESSION  会话 id（工具调用时带上）
const BASE = (process.env.CANVAS_AGENT_BASE || 'http://127.0.0.1:3000').replace(/\/+$/, '');
const TOKEN = process.env.CANVAS_AGENT_TOKEN || '';
const SESSION = process.env.CANVAS_AGENT_SESSION || '';

const MODEL_ID = 'canvas-agent';

function authHeaders() {
  return { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` };
}

async function call(path, body, timeoutMs = 15000) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(`${BASE}${path}`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify(body || {}),
      signal: ac.signal,
    });
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

async function getJson(path, timeoutMs = 15000) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(`${BASE}${path}`, { headers: authHeaders(), signal: ac.signal });
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

function toolText(text, isError) {
  return {
    content: [{ type: 'text', text: String(text ?? '') }],
    ...(isError ? { isError: true } : {}),
  };
}

export default async function canvasBridge(pi) {
  // 1) 注册模型 provider：baseUrl 到 /v1，pi 自己会拼 /chat/completions
  pi.registerProvider('canvas-project', {
    name: '无限画布项目模型',
    baseUrl: `${BASE}/api/canvas-agent/pi/llm/v1`,
    apiKey: TOKEN,
    api: 'openai-completions',
    models: [
      {
        type: 'chat',
        id: MODEL_ID,
        name: '画布助手',
        reasoning: true,
        input: ['text'],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 128000,
        maxTokens: 8192,
      },
    ],
  });

  if (!SESSION || !TOKEN) return;

  // 2) 工具注册（步骤 3 落地；这里先按清单挂上，后端没就绪就一个都不挂）
  let tools = [];
  try {
    const data = await getJson(`/api/canvas-agent/pi/tools?session=${encodeURIComponent(SESSION)}`);
    tools = Array.isArray(data?.tools) ? data.tools : [];
  } catch {
    return;
  }
  if (!tools.length) return;

  for (const t of tools) {
    pi.registerTool({
      name: t.name,
      label: t.label || t.name,
      description: t.description || '',
      promptSnippet: `${t.name}: ${t.label || ''}`,
      parameters: t.parameters || { type: 'object', properties: {}, additionalProperties: false },
      async execute(_toolCallId, params) {
        try {
          const started = await call('/api/canvas-agent/pi/tool', {
            session: SESSION,
            tool: t.name,
            input: params || {},
          });
          if (started?.ok === false) return toolText(started.error || '工具没能开始', true);
          const callId = started?.id;
          if (!callId) return toolText('后端没有返回调用单号', true);

          // 轮询而不是长连接：浏览器可能要等用户点「批准」，最长等两分钟。
          const deadline = Date.now() + 120000;
          while (Date.now() < deadline) {
            const res = await getJson(
              `/api/canvas-agent/pi/tool/${encodeURIComponent(callId)}`, 15000,
            );
            if (res?.status === 'done') {
              if (res.ok === false) return toolText(res.error || res.text || '工具执行失败', true);
              return toolText(res.text || '(没有输出)', false);
            }
            if (res?.status === 'rejected' || res?.status === 'timeout') {
              return toolText(res.error || '这次操作被取消了', true);
            }
            await new Promise((resolve) => setTimeout(resolve, 700));
          }
          return toolText('等太久了，这次操作作废。', true);
        } catch (err) {
          return toolText(`连不上本机服务：${err.message}`, true);
        }
      },
    });
  }
}