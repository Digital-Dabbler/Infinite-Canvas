# -*- coding: utf-8 -*-
"""只在临时复制目录运行：用假网络驱动副本主服务的真实 PSD 任务函数。

禁止从仓库直接运行；副本中缺少 main.py 会直接退出。输出只含白名单布尔、
计数、脱敏摘要与固定模拟字段，不打印原回包、正文、地址或凭据。
"""

from __future__ import annotations

import asyncio
import json
import socket
import sys
import types
from pathlib import Path

HERE = Path(__file__).resolve().parent
if not (HERE / "main.py").is_file():
    raise SystemExit("isolated copy with main.py required")
sys.path.insert(0, str(HERE))

import main  # noqa: E402
from f1_observation_isolated import F1Observer, ObservationRefused  # noqa: E402

MARKER = "SYNTHETIC_F1_COPY_MARKER_91b7"
APPROVED_TASK = "mock-f1-approved-task"
PROMPT = "仅提取顶部绿色横幅中央的白色英文标题，保留原位，不提取上方数字。"
scenario = sys.argv[1]
if scenario not in ("approved", "ordinary", "deactivated", "error"):
    raise SystemExit("unknown scenario")

network_attempts = []


def guarded_create_connection(*args, **kwargs):
    network_attempts.append(True)
    raise AssertionError("NETWORK_GUARD")


socket.create_connection = guarded_create_connection

submitted = []
stored_layers = []
statuses = []
observed_success = []
observed_errors = []
finalized = {"layer_count": None, "error": None}
failed_error = [None]
observer = F1Observer(approved_task_id=APPROVED_TASK)
if scenario == "deactivated":
    observer.deactivate()

original_build = main.psd_layers.build_layer_body
original_parse = main.psd_layers.parse_layer_decomposition_results


def experimental_build(*args, **kwargs):
    task_id = main.ACTIVE_CANVAS_TASK_ID.get()
    if task_id == APPROVED_TASK:
        image_url = args[0] if args else kwargs.get("image_url", "")
        return observer.build_body(
            original_build, task_id=task_id, image_url=image_url,
            prompt=kwargs.get("prompt", ""), resolution=kwargs.get("resolution", "auto"),
            max_images=kwargs.get("max_images", 30), safety_identifier=kwargs.get("safety_identifier", ""),
        )
    return original_build(*args, **kwargs)


def experimental_parse(*args, **kwargs):
    task_id = main.ACTIVE_CANVAS_TASK_ID.get()
    raw_payload = args[0] if args else kwargs.get("payload")
    if task_id == APPROVED_TASK and observer.snapshot()["enabled"]:
        observed_success.append(observer.observe_success(task_id, raw_payload))
    return original_parse(*args, **kwargs)


main.psd_layers.build_layer_body = experimental_build
main.psd_layers.parse_layer_decomposition_results = experimental_parse


def fake_prepare(url):
    return {
        "upload_url": "/mock/source.png", "width": 1600, "height": 1000,
        "source_url": "/mock/source.png", "source_width": 1600, "source_height": 1000, "resized": False,
    }


main.psd_prepare_upload_source = fake_prepare
main.upstream_context_for_profile_id = lambda *args, **kwargs: types.SimpleNamespace(provider={"base_url": "https://mock.invalid"})
main.runninghub_openapi_url = lambda provider, path: "https://mock.invalid/" + str(path)
main.runninghub_json_headers = lambda provider: {}


async def fake_upload_reference(client, provider, payload):
    return "mock-uploaded-url"


main.runninghub_upload_reference = fake_upload_reference


class FakeResponse:
    def raise_for_status(self):
        return None

    def json(self):
        return {"taskId": "mock-upstream-task"}


class FakeAsyncClient:
    def __init__(self, *args, **kwargs):
        pass

    async def __aenter__(self):
        return self

    async def __aexit__(self, *args):
        return False

    async def post(self, url, **kwargs):
        submitted.append(kwargs.get("json"))
        return FakeResponse()


main.httpx.AsyncClient = FakeAsyncClient


def mock_raw_result():
    return {
        "results": [
            {"url": "/mock/remote-layer.png", "name": "背景", "size": "1600x1000", "background": "opaque", "text": "JACKPOT"},
            {"text": "16,347,963"},
            {"description": MARKER + "_DESC", MARKER + "_KEY": MARKER},
        ],
    }


async def fake_wait_for_task(client, provider, upstream_id):
    task_id = main.ACTIVE_CANVAS_TASK_ID.get()
    if scenario == "error":
        error = RuntimeError("Bearer " + MARKER + " https://example.invalid/?token=" + MARKER)
        if task_id == APPROVED_TASK and observer.snapshot()["enabled"]:
            observed_errors.append(observer.observe_error(task_id, error))
        raise ObservationRefused("upstream_failed")
    return mock_raw_result()


main.wait_for_runninghub_openapi_task = fake_wait_for_task


async def fake_save_layer(remote_url, layer_index):
    stored = f"/mock/stored-layer-{layer_index}.png"
    stored_layers.append(stored)
    return stored


main.save_psd_layer_image = fake_save_layer
main.save_upstream_task_scope = lambda *args, **kwargs: None


def fake_canvas_task_update(task_id, update):
    statuses.append(update.get("status"))
    if update.get("error"):
        failed_error[0] = str(update.get("error"))


def fake_finalize(task_id, result=None, error=None):
    if result is not None:
        finalized["layer_count"] = result.get("layerCount")
        if finalized["layer_count"] is None and isinstance(result.get("psd"), dict):
            finalized["layer_count"] = len(result["psd"].get("layers") or [])
    if error is not None:
        finalized["error"] = str(error)
    return None


async def fake_broadcast(task_id, canvas):
    return None


main.canvas_task_update = fake_canvas_task_update
main.finalize_bound_canvas_task = fake_finalize
main.broadcast_bound_canvas_node = fake_broadcast

task_id = "mock-ordinary-task" if scenario == "ordinary" else APPROVED_TASK
payload = types.SimpleNamespace(source_url="/mock/source.png", prompt=PROMPT, resolution="1k", max_images=2)
asyncio.run(main.run_canvas_psd_task(task_id, payload, event=None, api_profile_id="mock-profile"))

baseline = original_build("mock-uploaded-url", prompt=PROMPT, resolution="1k", max_images=2)
same_except_switch = False
if submitted:
    submitted_body = submitted[0]
    same_except_switch = (
        submitted_body.get("textRecognition") in ("true", "false")
        and {k: v for k, v in submitted_body.items() if k != "textRecognition"}
        == {k: v for k, v in baseline.items() if k != "textRecognition"}
    )
isolation_ok = HERE.name.startswith("p5-f1-copy-") and Path(main.__file__).resolve().parent == HERE.resolve()
output = {
    "main_module_isolated": bool(isolation_ok),
    "submitted_count": len(submitted),
    "submitted": submitted,
    "baseline_same_except_switch": same_except_switch,
    "observed_success": observed_success,
    "observed_errors": observed_errors,
    "stored_layers": stored_layers,
    "finalized_layer_count": finalized["layer_count"],
    "finalized_error": finalized["error"],
    "task_statuses": statuses,
    "failed_error": failed_error[0],
    "observer": observer.snapshot(),
    "fake_network_called": bool(network_attempts),
}
print("RESULT_JSON:" + json.dumps(output, ensure_ascii=False, sort_keys=True))
