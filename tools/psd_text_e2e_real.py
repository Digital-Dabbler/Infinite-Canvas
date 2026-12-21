# -*- coding: utf-8 -*-
"""P5 真实端到端一次：真实网络跑 run_canvas_psd_task（会花钱，需 --confirm-spend）。

与 F2 探针的区别：这里走**产品自己的任务函数**——真实上传、真实提交、真实轮询、
真实下载图层图、真实解析与识别文字提取。只有「写回画布 JSON」被替换成捕获结果，
因为本次在临时副本里跑，不应污染真实画布。
"""
from __future__ import annotations

import argparse
import asyncio
import json
import os
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
sys.path.insert(0, str(ROOT))

F_PROMPT = "仅提取顶部绿色横幅中央的白色英文标题，保留原位，不提取上方数字。"


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description="P5 真实端到端（识别文字）")
    parser.add_argument("--confirm-spend", action="store_true")
    parser.add_argument("--max-usd", type=float, default=0.0)
    parser.add_argument("--image", default="/output/p3_synthetic_S1.png")
    parser.add_argument("--resolution", default="1k")
    parser.add_argument("--max-images", type=int, default=2)
    parser.add_argument("--out", default="")
    args = parser.parse_args(argv)
    if not args.confirm_spend or args.max_usd <= 0:
        print("REFUSED: 需要 --confirm-spend 且 --max-usd > 0")
        return 2
    if not os.getenv("RUNNINGHUB_WALLET_API_KEY"):
        print("REFUSED: 缺少 RUNNINGHUB_WALLET_API_KEY")
        return 2

    import main  # noqa: E402

    if not main.output_file_from_url(args.image):
        print(f"REFUSED: 站内文件不存在 {args.image}")
        return 2

    stages = []
    captured = {}

    def capture_update(task_id, update):
        stages.append(update.get("stage") or update.get("status"))

    def capture_finalize(task_id, result=None, error=None):
        if result is not None:
            captured["psd"] = result.get("psd")
        if error is not None:
            captured["error"] = str(error)[:400]

    main.canvas_task_update = capture_update
    main.finalize_bound_canvas_task = capture_finalize

    async def _noop_broadcast(task_id, canvas):
        return None

    main.broadcast_bound_canvas_node = _noop_broadcast

    payload = main.CanvasPsdRequest(
        source_url=args.image,
        prompt=F_PROMPT,
        resolution=args.resolution,
        max_images=args.max_images,
        text_recognition=True,
    )
    asyncio.run(main.run_canvas_psd_task("e2e-text-task", payload, event=None,
                                        api_profile_id="legacy-shared"))

    psd = captured.get("psd") or {}
    text = psd.get("textRecognition") or {}
    entries = text.get("entries") or []
    out = Path(args.out) if args.out else Path(os.getenv("TEMP", ".")) / "p5-e2e-psd.json"
    out.write_text(json.dumps({"psd": psd, "error": captured.get("error")}, ensure_ascii=False), encoding="utf-8")

    layers = psd.get("layers") or []
    print("RESULT_JSON:" + json.dumps({
        "error": captured.get("error"),
        "stages": stages,
        "layer_count": len(layers),
        "layer_names": [str(l.get("name") or "")[:24] for l in layers][:6],
        "layer_urls_local": all(str(l.get("url") or "").startswith(("/output", "/assets")) for l in layers),
        "has_text": bool(entries),
        "text_count": len(entries),
        "first_text": (entries[0].get("text") if entries else None),
        "first_box": (entries[0].get("box") if entries else None),
        "space": (entries[0].get("space") if entries else None),
        "style": ((entries[0].get("lines") or [{}])[0].get("style") if entries else None),
        "source_size": [psd.get("source", {}).get("width"), psd.get("source", {}).get("height")],
        "psd_saved": str(out),
    }, ensure_ascii=False, sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())