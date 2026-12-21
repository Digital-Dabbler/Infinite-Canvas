# -*- coding: utf-8 -*-
"""P4 M2 双框真实实验（会花钱，需 --confirm-spend）。

走产品自己的 run_canvas_psd_task：真实上传、提交、轮询、下载、解析。
只把「写回画布」换成捕获，避免污染真实画布；提示词由 node 用生产
PsdRegions.composeMultiPrompt 生成后传入，保证与界面一致。
"""
from __future__ import annotations

import argparse
import asyncio
import json
import os
import sys
from pathlib import Path

HERE = Path.cwd()
sys.path.insert(0, str(HERE))


def main(argv=None) -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--confirm-spend", action="store_true")
    parser.add_argument("--max-usd", type=float, default=0.0)
    parser.add_argument("--image", default="/output/p3_synthetic_S1.png")
    parser.add_argument("--prompt-file", required=True)
    parser.add_argument("--resolution", default="1k")
    parser.add_argument("--max-images", type=int, default=3)
    parser.add_argument("--out", required=True)
    parser.add_argument("--evidence-dir", default="")
    parser.add_argument("--text-recognition", action="store_true")
    args = parser.parse_args(argv)
    if not args.confirm_spend or args.max_usd <= 0:
        print("REFUSED: 需要 --confirm-spend 且 --max-usd > 0")
        return 2
    if not os.getenv("RUNNINGHUB_WALLET_API_KEY"):
        print("REFUSED: 缺少 RUNNINGHUB_WALLET_API_KEY")
        return 2

    prompt = json.loads(Path(args.prompt_file).read_text(encoding="utf-8"))["prompt"]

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
            captured["usage"] = result.get("usage") or result.get("taskUsage")
        if error is not None:
            captured["error"] = str(error)[:400]

    main.canvas_task_update = capture_update
    main.finalize_bound_canvas_task = capture_finalize

    async def _noop_broadcast(task_id, canvas):
        return None

    main.broadcast_bound_canvas_node = _noop_broadcast

    # 上游 usage 只在上游任务回包里，任务函数不往外传；这里包一层把它留下来，
    # 以便核对实扣金额（前两次实验就是因为没留而只能估算）。
    original_wait = main.wait_for_runninghub_openapi_task

    async def wait_and_capture(client, provider, task_id):
        raw = await original_wait(client, provider, task_id)
        captured["raw_usage"] = (raw or {}).get("usage") if isinstance(raw, dict) else None
        return raw

    main.wait_for_runninghub_openapi_task = wait_and_capture

    payload = main.CanvasPsdRequest(
        source_url=args.image,
        prompt=prompt,
        resolution=args.resolution,
        max_images=args.max_images,
        text_recognition=bool(args.text_recognition),
    )
    asyncio.run(main.run_canvas_psd_task("m2-multi-task", payload, event=None,
                                        api_profile_id="legacy-shared"))

    psd = captured.get("psd") or {}
    # 保留图层图片，供人工核对边缘、残影与夹带；临时副本会被删除，必须先拷出来。
    evidence = Path(args.evidence_dir) if args.evidence_dir else None
    saved = []
    if evidence:
        evidence.mkdir(parents=True, exist_ok=True)
        for index, layer in enumerate(psd.get("layers") or []):
            url = str(layer.get("url") or "")
            path = main.output_file_from_url(url) if url else ""
            if not path or not Path(path).is_file():
                continue
            target = evidence / f"layer-{index:02d}{Path(path).suffix or '.png'}"
            target.write_bytes(Path(path).read_bytes())
            saved.append(target.name)
    layers = [
        {"name": str(l.get("name") or ""), "x": l.get("x"), "y": l.get("y"),
         "width": l.get("width"), "height": l.get("height"), "isBase": bool(l.get("isBase"))}
        for l in (psd.get("layers") or [])
    ]
    out = {
        "error": captured.get("error"),
        "stages": stages,
        "prompt_length": len(prompt),
        "max_images": args.max_images,
        "layer_count": len(layers),
        "layers": layers,
        "usage": captured.get("usage") or captured.get("raw_usage"),
        "source_size": [psd.get("source", {}).get("width"), psd.get("source", {}).get("height")],
        "model": psd.get("model"),
        "saved_layers": saved,
        "text_entries": [
            {"text": e.get("text"), "box": e.get("box"), "fontSize": e.get("fontSize"),
             "space": e.get("space")}
            for e in ((psd.get("textRecognition") or {}).get("entries") or [])
        ],
        "text_count": len(((psd.get("textRecognition") or {}).get("entries") or [])),
    }
    Path(args.out).write_text(json.dumps(out, ensure_ascii=False, indent=2), encoding="utf-8")
    print("RESULT_JSON:" + json.dumps({
        "error": out["error"],
        "layer_count": out["layer_count"],
        "usage": out["usage"],
        "stages": stages,
    }, ensure_ascii=False, sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())