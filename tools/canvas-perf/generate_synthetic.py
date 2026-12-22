"""生成画布性能测量用的合成素材与合成大板模板。

只产出合成数据：一张 1920x1080 PNG、800 张 640x400 JPG，以及一个 300 节点 /
800 图片引用的画布模板。不读取仓库内任何真实素材。
"""
import argparse
import json
import math
import pathlib
import random

from PIL import Image, ImageDraw

LARGE_NODES = 300
EXISTING_IMAGES = 800
TARGET_TEMPLATE_BYTES = 4_300_000


def _gradient_noise(width, height, seed):
    rnd = random.Random(seed)
    img = Image.new("RGB", (width, height))
    px = img.load()
    for y in range(height):
        for x in range(width):
            r = int(40 + 180 * (x / width) + rnd.randint(-12, 12))
            g = int(60 + 120 * (y / height) + rnd.randint(-12, 12))
            b = int(90 + 120 * (1 - x / width) + rnd.randint(-12, 12))
            px[x, y] = (max(0, min(255, r)), max(0, min(255, g)), max(0, min(255, b)))
    return img


def build_paste_source(path: pathlib.Path):
    if path.exists() and path.stat().st_size > 1_000_000:
        return
    width, height = 1920, 1080
    img = _gradient_noise(width, height, 20261222)
    draw = ImageDraw.Draw(img)
    # 唯一图案：便于在不看文件名的前提下认出“这张就是刚粘贴的图”。
    for i in range(18):
        rnd = random.Random(1000 + i)
        cx = rnd.randint(80, width - 80)
        cy = rnd.randint(80, height - 80)
        rx = rnd.randint(40, 110)
        ry = rnd.randint(40, 110)
        draw.ellipse((cx - rx, cy - ry, cx + rx, cy + ry), outline=(255, 236, 170), width=6)
    draw.rectangle((40, height - 160, 640, height - 40), fill=(16, 20, 28))
    draw.text((64, height - 130), "SYNTHETIC PERF SOURCE 1920x1080", fill=(255, 236, 170))
    path.parent.mkdir(parents=True, exist_ok=True)
    img.save(path, format="PNG", optimize=False)


def build_existing_images(directory: pathlib.Path):
    directory.mkdir(parents=True, exist_ok=True)
    for index in range(EXISTING_IMAGES):
        path = directory / f"syn_{index:04d}.jpg"
        if path.exists() and path.stat().st_size > 1000:
            continue
        rnd = random.Random(50000 + index)
        img = Image.new("RGB", (640, 400))
        draw = ImageDraw.Draw(img)
        base = (rnd.randint(20, 90), rnd.randint(40, 120), rnd.randint(60, 140))
        draw.rectangle((0, 0, 640, 400), fill=base)
        for _ in range(6):
            x0 = rnd.randint(0, 600)
            y0 = rnd.randint(0, 360)
            draw.rectangle(
                (x0, y0, x0 + rnd.randint(20, 160), y0 + rnd.randint(20, 120)),
                fill=(rnd.randint(0, 255), rnd.randint(0, 255), rnd.randint(0, 255)),
            )
        draw.text((16, 16), f"syn-{index:04d}", fill=(245, 245, 245))
        img.save(path, format="JPEG", quality=82)


def build_large_template(path: pathlib.Path):
    nodes = []
    catalog = []
    positions = []
    for index in range(LARGE_NODES):
        col = index % 20
        row = index // 20
        positions.append((col * 336, row * 268))
    for index in range(LARGE_NODES):
        x, y = positions[index]
        images = []
        for k in range(3):
            image_index = (index * 3 + k) % EXISTING_IMAGES
            name = "perf_paste_source.png" if (index * 3 + k) == 0 else f"syn_{image_index:04d}.jpg"
            url = "/assets/input/perf_paste_source.png" if (index * 3 + k) == 0 else f"/assets/input/perf-existing/syn_{image_index:04d}.jpg"
            images.append({
                "url": url,
                "name": name,
                "kind": "image",
                "natural_w": 1920 if name == "perf_paste_source.png" else 640,
                "natural_h": 1080 if name == "perf_paste_source.png" else 400,
            })
        node = {
            "id": f"syn-node-{index:03d}",
            "type": "smart-image-generation",
            "title": f"合成节点 {index:03d}",
            "x": x,
            "y": y,
            "scale": 1,
            "images": images,
            "activeImageIndex": 0,
            "prompt": "",
            "runPrompt": "",
            "runSettings": {"apiKind": "image"},
            "outputKind": "image",
            "created_at": 1760000000000 + index,
        }
        nodes.append(node)
    for image_index in range(EXISTING_IMAGES):
        name = "perf_paste_source.png" if image_index == 0 else f"syn_{image_index:04d}.jpg"
        url = "/assets/input/perf_paste_source.png" if image_index == 0 else f"/assets/input/perf-existing/syn_{image_index:04d}.jpg"
        catalog.append({"url": url, "kind": "image", "name": name})
    template = {
        "nodes": nodes,
        "connections": [],
        "media_catalog": catalog,
        "viewport": {"x": 24, "y": 24, "scale": 0.055},
        "settings": {},
        "generationSettingsMemory": {},
    }
    base = json.dumps(template, ensure_ascii=False)
    deficit = TARGET_TEMPLATE_BYTES - len(base)
    filler = "synthetic performance benchmark metadata; no production content. "
    per_node = max(0, math.ceil(deficit / len(nodes) / len(filler)))
    for node in nodes:
        node["prompt"] = filler * per_node
        node["runPrompt"] = filler
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(template, ensure_ascii=False), encoding="utf-8")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--workdir", default=".tmp/canvas-perf")
    args = parser.parse_args()
    workdir = pathlib.Path(args.workdir).resolve()
    # 素材放独立目录，由 isolated_server 复制进源码副本，避免和 archive 解包互相覆盖。
    assets = workdir / "synthetic-assets"
    assets.mkdir(parents=True, exist_ok=True)
    build_paste_source(assets / "perf_paste_source.png")
    build_existing_images(assets / "perf-existing")
    build_large_template(workdir / "large_canvas_template.json")
    report = {
        "paste_source_bytes": (assets / "perf_paste_source.png").stat().st_size,
        "existing_images": len(list((assets / "perf-existing").glob("syn_*.jpg"))),
        "template_bytes": (workdir / "large_canvas_template.json").stat().st_size,
        "nodes": LARGE_NODES,
        "catalog": EXISTING_IMAGES,
    }
    (workdir / "synthetic_meta.json").write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps(report, ensure_ascii=False))


if __name__ == "__main__":
    main()
