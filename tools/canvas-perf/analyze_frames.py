"""离线分析 `measure.mjs` 保存的画面序列。

得到三个帧级时刻（相对粘贴事件，毫秒）：
- lastNoNode：最后一个仍然看不到新节点的画面
- firstNode：第一个已经能看到新节点的画面
- firstImage：第一个在节点区域内已接近“最终已知正确外观”的画面

帧会丢，因此结果是一个区间而不是精确时刻；脚本同时报告帧间隔与风险标记。
"""
import argparse
import json
import pathlib
import statistics
import sys

from PIL import Image, ImageChops, ImageStat

ROI_SIZE = (72, 72)
NODE_THRESHOLD = 8.0      # 与粘贴前同区域相比，平均绝对差超过它视为“节点已出现”
IMAGE_THRESHOLD = 7.0     # 与最终画面相比，平均绝对差低于它视为“图片已画对”
GAP_RISK_MS = 120.0


def roi_signature(image, box):
    crop = image.crop(box).convert("RGB").resize(ROI_SIZE, Image.BILINEAR)
    return crop


def mean_diff(a, b):
    diff = ImageChops.difference(a, b)
    stat = ImageStat.Stat(diff)
    return sum(stat.mean) / len(stat.mean)


def analyze_trial(meta_path: pathlib.Path):
    meta = json.loads(meta_path.read_text(encoding="utf-8"))
    time_origin = meta.get("timeOrigin")
    event0 = meta.get("event0Perf")
    rect = meta.get("rect")
    dpr = meta.get("dpr") or 1
    if time_origin is None or event0 is None or not rect:
        return {"skipped": "缺起算点或节点区域"}

    # 实测：Page.screencastFrame 的 metadata.timestamp 是 epoch 秒（与 performance.timeOrigin 同域），
    # 而 Network.timestamp 是开机以来的单调秒。优先按 epoch 解释，偏差过大再退回 offset 映射。
    def to_page_ms(timestamp):
        epoch_ms = timestamp * 1000.0
        if abs(epoch_ms - time_origin) < 3_600_000:
            return epoch_ms, "epoch"
        offset = meta.get("clockOffset")
        if offset is None:
            return None, "unknown"
        return (timestamp + offset) * 1000.0, "offset"

    root = meta_path.parent
    frames = meta.get("frames") or []
    records = []
    clock_mode = "unknown"
    for frame in frames:
        path = root / frame["file"]
        if not path.exists() or frame.get("timestamp") is None:
            continue
        page_ms, mode = to_page_ms(frame["timestamp"])
        if page_ms is None:
            continue
        clock_mode = mode
        relative_ms = page_ms - time_origin - event0
        records.append((relative_ms, path))
    records.sort(key=lambda item: item[0])
    if len(records) < 4:
        return {"skipped": f"可用帧太少({len(records)})"}

    first_frame = Image.open(records[0][1])
    scale = first_frame.width / 1440.0
    box = (
        max(0, int(rect["x"] * dpr * scale)),
        max(0, int(rect["y"] * dpr * scale)),
        min(first_frame.width, int((rect["x"] + rect["width"]) * dpr * scale)),
        min(first_frame.height, int((rect["y"] + rect["height"]) * dpr * scale)),
    )
    if box[2] - box[0] < 4 or box[3] - box[1] < 4:
        return {"skipped": "节点区域不在画面内", "box": box, "frameWidth": first_frame.width}

    signatures = []
    for relative_ms, path in records:
        with Image.open(path) as image:
            signatures.append((relative_ms, roi_signature(image, box), path))

    before = [item for item in signatures if item[0] < 0]
    pre_signature = before[-1][1] if before else signatures[0][1]
    final_signature = signatures[-1][1]

    last_no_node = None
    first_node = None
    first_image_ms = None
    for relative_ms, signature, _ in signatures:
        node_diff = mean_diff(signature, pre_signature)
        image_diff = mean_diff(signature, final_signature)
        node_visible = node_diff > NODE_THRESHOLD
        image_ready = node_visible and image_diff < IMAGE_THRESHOLD
        if not node_visible:
            last_no_node = relative_ms
        elif first_node is None:
            first_node = relative_ms
        if image_ready and first_image_ms is None:
            first_image_ms = relative_ms

    intervals = [b[0] - a[0] for a, b in zip(signatures, signatures[1:])]
    max_gap = max(intervals) if intervals else None
    node_frame = meta.get("nodeFramePerf")
    image_frame = meta.get("imageFramePerf")
    node_frame_rel = None if node_frame is None else node_frame - event0
    image_frame_rel = None if image_frame is None else image_frame - event0

    def inside(value, low, high):
        if value is None or low is None or high is None:
            return None
        return low <= value <= high + (max_gap or 0)

    return {
        "frameWidth": first_frame.width,
        "frameCount": len(signatures),
        "firstRelMs": round(signatures[0][0], 1),
        "lastRelMs": round(signatures[-1][0], 1),
        "medianIntervalMs": round(statistics.median(intervals), 1) if intervals else None,
        "maxGapMs": round(max_gap, 1) if max_gap is not None else None,
        "frameGapRisk": bool(max_gap is not None and max_gap > GAP_RISK_MS),
        "lastNoNodeMs": None if last_no_node is None else round(last_no_node, 1),
        "firstNodeMs": None if first_node is None else round(first_node, 1),
        "firstImageMs": None if first_image_ms is None else round(first_image_ms, 1),
        "nodeFrameRafMs": None if node_frame_rel is None else round(node_frame_rel, 1),
        "imageFrameRafMs": None if image_frame_rel is None else round(image_frame_rel, 1),
        "rafNodeInsideFrameWindow": inside(node_frame_rel, last_no_node, first_node),
        "rafImageAfterFirstImageFrame": None if image_frame_rel is None or first_image_ms is None else image_frame_rel >= first_image_ms,
        "thresholds": {"node": NODE_THRESHOLD, "image": IMAGE_THRESHOLD},
        "clockMode": clock_mode,
        "box": box,
    }


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--workdir", default=".tmp/canvas-perf")
    parser.add_argument("--tag", required=True)
    parser.add_argument("--write", action="store_true", help="把结果写回结果 JSON 的 frameAnalysis 字段")
    args = parser.parse_args()
    workdir = pathlib.Path(args.workdir).resolve()
    result_path = workdir / "results" / f"{args.tag}.json"
    data = json.loads(result_path.read_text(encoding="utf-8"))
    frames_root = workdir / "frames"
    analyzed = 0
    for trial in data["trials"]:
        if trial.get("type") != "paste" or trial.get("error"):
            continue
        meta_path = frames_root / trial["trialId"] / "meta.json"
        if not meta_path.exists():
            trial["frameAnalysis"] = {"skipped": "没有画面序列（可能用了 --noscreencast）"}
            continue
        trial["frameAnalysis"] = analyze_trial(meta_path)
        analyzed += 1
    if args.write:
        result_path.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
    rows = [
        (t["trialId"], t.get("frameAnalysis") or {"skipped": "未分析"})
        for t in data["trials"] if t.get("type") == "paste"
    ]
    for trial_id, info in rows:
        if info.get("skipped"):
            print(f"{trial_id}: 跳过 - {info['skipped']}")
            continue
        print(
            f"{trial_id}: frames={info['frameCount']} interval={info['medianIntervalMs']}ms "
            f"maxGap={info['maxGapMs']}ms risk={info['frameGapRisk']} "
            f"node=[{info['lastNoNodeMs']},{info['firstNodeMs']}] rafNode={info['nodeFrameRafMs']} "
            f"image={info['firstImageMs']} rafImage={info['imageFrameRafMs']}"
        )
    print(f"analyzed {analyzed} paste trials; wrote={args.write}")
    return 0 if analyzed else 1


if __name__ == "__main__":
    sys.exit(main())
