"""画布 Agent 后端包。

结构：
    routes.py        HTTP/WS 路由：会话、对话流、工具中转、审批门、模型代理
    pi_manager.py    pi 子进程的启停与 JSONL 通讯（每画布一个会话）
    pi/canvas-bridge.mjs   pi 唯一扩展：给 pi 注册本项目的模型 provider 和画布工具
    system_prompt.md       注入 pi 的系统提示词（行为红线写这里）

设计前提（别改）：
    画布的节点/连线只活在浏览器内存里，所以画布动作永远由前端执行；
    后端只做三件事：发号施令的通道、规则与审批、密钥与模型转发。
    pi 子进程是大脑，没有内置工具，只能通过 canvas-bridge 扩展里的工具干活。
"""

from .routes import register_canvas_agent  # noqa: F401