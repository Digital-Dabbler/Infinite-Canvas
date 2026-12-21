# -*- coding: utf-8 -*-
"""P5 F2 真实调用探针（会花钱，必须显式 --confirm-spend）。

用途：一次性向 RunningHub 提交「图层拆分 + 识别文字」请求，观察**真实**返回结构，
判断文字字段、位置与图像是否共存。除显式确认外不做任何网络调用。

安全设计：
  * 必须提供 --confirm-spend 与 --max-usd，缺一不发请求；
  * 只提交一次，不重试、不换站点、不改图；
  * 原始回包只写本地临时文件，终端只打印白名单结构摘要与判定；
  * 不读真实画布、不写入生产数据库。
"""
from __future__ import annotations

import argparse
import asyncio
import json
import os
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(ROOT / "tools"))

F_PROMPT = "仅提取顶部绿色横幅中央的白色英文标题，保留原位，不提取上方数字。"


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description="P5 F2 真实文字识别探针")
    parser.add_argument("--confirm-spend", action="store_true", help="确认本次会真实扣费")
    parser.add_argument("--max-usd", type=float, default=0.0, help="本次允许的最高美元金额")
    parser.add_argument("--image", default="output/p3_synthetic_S1.png", help="站内相对路径（/output 或 /assets）")
    parser.add_argument("--resolution", default="1k")
    parser.add_argument("--max-images", type=int, default=2)
    parser.add_argument("--raw-out", default="")
    args = parser.parse_args(argv)
    if not args.confirm_spend or args.max_usd <= 0:
        print("REFUSED: 需要 --confirm-spend 且 --max-usd > 0")
        return 2

    os.environ.setdefault("PYTHONDONTWRITEBYTECODE", "1")
    import main  # noqa: E402  会加载 API/.env 与运行时目录

    provider = {
        "id": "runninghub",
        "base_url": "https://www.runninghub.ai",
        "wallet_api_key": os.getenv("RUNNINGHUB_WALLET_API_KEY", ""),
    }
    if not provider["wallet_api_key"]:
        print("REFUSED: 未找到 RUNNINGHUB_WALLET_API_KEY")
        return 2

    image_url = args.image if args.image.startswith("/") else "/" + args.image
    if not main.output_file_from_url(image_url):
        print(f"REFUSED: 站内文件不存在 {image_url}")
        return 2

    async def run():
        import httpx
        import psd_layers

        async with httpx.AsyncClient(timeout=httpx.Timeout(connect=20.0, read=120.0, write=120.0, pool=20.0)) as client:
            uploaded = await main.runninghub_upload_reference(client, provider, {"url": image_url})
            print("UPLOADED", bool(uploaded))
            body = psd_layers.build_layer_body(
                uploaded, prompt=F_PROMPT, resolution=args.resolution, max_images=args.max_images,
            )
            body["textRecognition"] = "true"
            submit_url = main.runninghub_openapi_url(provider, main.RUNNINGHUB_LAYER_DECOMPOSE_PATH)
            response = await client.post(submit_url, headers=main.runninghub_json_headers(provider), json=body)
            response.raise_for_status()
            submit_raw = response.json()
            upstream_id = main.runninghub_extract_task_id(submit_raw)
            print("SUBMITTED", bool(upstream_id))
            if not upstream_id:
                print("SUBMIT_RAW_KEYS", sorted(submit_raw.keys()) if isinstance(submit_raw, dict) else type(submit_raw).__name__)
                return 1
            raw = await main.wait_for_runninghub_openapi_task(client, provider, upstream_id)
            return raw

    raw = asyncio.run(run())
    if not isinstance(raw, dict):
        print("NO_RESULT")
        return 1

    from psd_text_probe_offline import summarize_result_structure
    summary = summarize_result_structure(raw)

    # 只在本机保存原始回包，供后续人工核对；不打印、不提交到仓库
    out = Path(args.raw_out) if args.raw_out else Path(os.getenv("TEMP", ".")) / "p5_f2_raw.json"
    out.write_text(json.dumps(raw, ensure_ascii=False), encoding="utf-8")

    print("STRUCTURE", json.dumps(summary, ensure_ascii=False, sort_keys=True))
    print("RAW_SAVED", str(out))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())