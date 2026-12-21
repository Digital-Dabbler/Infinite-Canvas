# -*- coding: utf-8 -*-
"""在临时副本里跑真实 build_canvas_psd_file：验证「识别文字 → 导出文字层」整链。

不联网、不花钱；只替换画布目录与输出目录为本临时副本。
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

MODE = (sys.argv[1] if len(sys.argv) > 1 else "mapped").strip()

HERE = Path.cwd()  # 在临时副本根目录执行
if not (HERE / "main.py").is_file():
    raise SystemExit("需要含 main.py 的临时副本")
sys.path.insert(0, str(HERE))

import main  # noqa: E402

CANVAS_ID = "c-export-chain"
NODE_ID = "psd_chain_1"


def build_fixture(canvas_dir: Path, output_dir: Path) -> None:
    from PIL import Image, ImageDraw

    canvas_dir.mkdir(parents=True, exist_ok=True)
    output_dir.mkdir(parents=True, exist_ok=True)

    base = Image.new("RGBA", (600, 400), (16, 24, 38, 255))
    ImageDraw.Draw(base).rounded_rectangle([20, 20, 580, 380], radius=16, outline=(120, 90, 40, 255), width=4)
    base.save(output_dir / "chain_base.png", format="PNG")
    Image.new("RGBA", (600, 400), (0, 0, 0, 0)).save(output_dir / "chain_text_px.png", format="PNG")

    canvas = {
        "id": CANVAS_ID,
        "title": "导出链路验证",
        "kind": "smart",
        "owner_user_id": "",
        "editor_user_ids": [],
        "ownership_state": "unclaimed",
        "sharing_version": 1,
        "nodes": [{
            "id": NODE_ID,
            "type": "smart-psd",
            "title": "图层拆分",
            "x": 0, "y": 0, "w": 600, "h": 400,
            "textRecognitionRequested": True,
            "psd": {
                "size": {"width": 600, "height": 400},
                "source": {"url": "/output/chain_base.png", "name": "chain_base.png",
                           "width": 600, "height": 400},
                "layers": [
                    {"id": "l0", "url": "/output/chain_base.png", "x": 0, "y": 0, "width": 600,
                     "height": 400, "name": "背景", "isBase": True, "visible": True, "zIndex": 0},
                    {"id": "l1", "url": "/output/chain_text_px.png", "x": 0, "y": 0, "width": 600,
                     "height": 400, "name": "数字", "isBase": False, "visible": True, "zIndex": 1},
                ],
                "textRecognition": {
                    "version": 1,
                    "outputSize": [1295, 810],
                    "canvasSize": [600, 400],
                    "entries": [{
                        "id": "text-1", "sourceIndex": 1, "text": "15\n12",
                        "box": [200.0, 300.0, 320.0, 360.0],
                        "space": "output_pixels",
                        **({"lines": [
                            {"text": "15", "box": [200.0, 300.0, 320.0, 360.0],
                             "style": {"font_size": 40.0, "foreground_color": "#FFF2DC"}},
                            {"text": "12", "box": [200.0, 420.0, 320.0, 480.0],
                             "style": {"font_size": 40.0, "foreground_color": "#FFF2DC"}},
                        ]} if MODE == "legacy" else {"boxCanvas": [92.7, 148.1, 148.3, 177.8], "lines": [
                            {"text": "15", "box": [200.0, 300.0, 320.0, 360.0],
                             "boxCanvas": [92.7, 148.1, 148.3, 177.8],
                             "style": {"font_size": 40.0, "foreground_color": "#FFF2DC"}},
                            {"text": "12", "box": [200.0, 420.0, 320.0, 480.0],
                             "boxCanvas": [92.7, 207.4, 148.3, 237.0],
                             "style": {"font_size": 40.0, "foreground_color": "#FFF2DC"}},
                        ]}),
                    }],
                },
            },
        }],
        "connections": [],
        "settings": {},
        "logs": [],
        "operation_log": [],
    }
    (canvas_dir / f"{CANVAS_ID}.json").write_text(json.dumps(canvas, ensure_ascii=False), encoding="utf-8")


def run() -> dict:
    canvas_dir = Path(main.CANVAS_DIR)
    output_dir = Path(main.OUTPUT_DIR)
    build_fixture(canvas_dir, output_dir)
    canvas, node, revision, exported = main.build_canvas_psd_file(CANVAS_ID, NODE_ID, persist=False)
    path = main.output_path_for(exported["name"], "output")
    data = Path(path).read_bytes()
    return {"exported": exported, "bytes": len(data), "path": str(path)}


if __name__ == "__main__":
    result = run()
    from tools.psd_text_layer_probe import parse_psd
    parsed = parse_psd(result["path"])
    layers = []
    for layer in parsed["layers"]:
        keys = [info["key"].decode() for info in layer["infos"]]
        layers.append({
            "keys": keys,
            "hidden": bool(layer["blend"][10] & 1),
            "rect": list(layer["rect"]),
        })
    print("RESULT_JSON:" + json.dumps({
        "bytes": result["bytes"],
        "layer_count": len(layers),
        "layer_count_reported": result["exported"].get("layerCount"),
        "ty_sh_layers": sum(1 for l in layers if "TySh" in l["keys"]),
        "hidden_layers": sum(1 for l in layers if l["hidden"]),
        "canvas": [parsed["width"], parsed["height"]],
        "text_layers_reported": result["exported"].get("textLayers"),
        "text_skipped_reported": result["exported"].get("textLayersSkipped"),
        "mode": MODE,
    }, ensure_ascii=False, sort_keys=True))