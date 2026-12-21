# -*- coding: utf-8 -*-
"""在临时副本里跑真实 run_canvas_psd_task：验证识别文字开关与回写（假网络）。"""
from __future__ import annotations

import asyncio
import json
import socket
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
if not (HERE / "main.py").is_file():
    raise SystemExit("isolated copy with main.py required")
sys.path.insert(0, str(HERE))

import main  # noqa: E402

scenario = sys.argv[1]
if scenario not in ("off", "on", "empty"):
    raise SystemExit("unknown scenario")

socket.create_connection = lambda *a, **k: (_ for _ in ()).throw(AssertionError("NETWORK_GUARD"))

submitted = []
captured = {}


def fake_prepare(url):
    return {"upload_url": "/mock/source.png", "width": 1600, "height": 1000,
            "source_url": "/mock/source.png", "source_width": 1600, "source_height": 1000,
            "resized": False}


main.psd_prepare_upload_source = fake_prepare


class _Ctx:
    provider = {"base_url": "https://mock.invalid"}


main.upstream_context_for_profile_id = lambda *a, **k: _Ctx()
main.runninghub_openapi_url = lambda provider, path: "https://mock.invalid/" + str(path)
main.runninghub_json_headers = lambda provider: {}


async def fake_upload(client, provider, ref, **kwargs):
    return "mock-uploaded-url"


main.runninghub_upload_reference = fake_upload


class FakeResponse:
    def raise_for_status(self):
        return None

    def json(self):
        return {"taskId": "mock-task"}


class FakeAsyncClient:
    def __init__(self, *a, **k):
        pass

    async def __aenter__(self):
        return self

    async def __aexit__(self, *a):
        return False

    async def post(self, url, **kwargs):
        submitted.append(kwargs.get("json"))
        return FakeResponse()


main.httpx.AsyncClient = FakeAsyncClient


def mock_raw():
    entry = {"text": "JACKPOT", "lines": [{
        "runs": [{"text": "JACKPOT", "style": {"font_size": "39.9"}}],
        "bounding_box": {"absolute": ["566", "100", "730", "148"]},
        "rotation_angle": "0"}]}
    layer = {"url": "/m/layer.png", "size": "1084x967", "text": None,
             "description": "描述不是正文", "background": "transparent", "zindex": 1}
    if scenario == "on":  # 关闭时上游不会返回识别结果
        layer["textRecognition"] = entry
    return {"results": [
        {"url": "/m/base.png", "size": "1295x810", "background": "opaque", "zindex": 0},
        layer,
    ]}


async def fake_wait(client, provider, task_id):
    return mock_raw()


main.wait_for_runninghub_openapi_task = fake_wait


async def fake_save_layer(remote_url, index):
    return f"/m/stored-{index}.png"


main.save_psd_layer_image = fake_save_layer
main.save_upstream_task_scope = lambda *a, **k: None
main.canvas_task_update = lambda task_id, update: captured.setdefault("updates", []).append({"status": update.get("status"), "error": update.get("error") or update.get("message")})
async def _noop_broadcast(task_id, canvas):
    return None


main.broadcast_bound_canvas_node = _noop_broadcast


def fake_finalize(task_id, result=None, error=None):
    if result is not None:
        captured["psd"] = result.get("psd")
    return None


main.finalize_bound_canvas_task = fake_finalize

payload = main.CanvasPsdRequest(
    source_url="/mock/source.png", prompt="仅提取顶部绿色横幅中央的白色英文标题。",
    resolution="1k", max_images=2, text_recognition=(scenario in ("on", "empty")),
)
asyncio.run(main.run_canvas_psd_task("mock-text-task", payload, event=None, api_profile_id="mock"))

psd = captured.get("psd") or {}
print("RESULT_JSON:" + json.dumps({
    "submitted_count": len(submitted),
    "text_recognition_sent": submitted[0].get("textRecognition") if submitted else None,
    "body_keys": sorted(submitted[0]) if submitted else [],
    "psd_has_text": "textRecognition" in psd,
    "psd_text_entries": len((psd.get("textRecognition") or {}).get("entries") or []),
    "psd_first_text": ((psd.get("textRecognition") or {}).get("entries") or [{}])[0].get("text"),
    "layer_count": len(psd.get("layers") or []),
    "statuses": captured.get("updates"),
}, ensure_ascii=False, sort_keys=True))