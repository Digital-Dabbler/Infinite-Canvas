# -*- coding: utf-8 -*-
"""P5-C 探针：验证“PSD 原生可编辑文字层”的字节级做法（不在生产路径使用）。

背景事实（本机 Photoshop 26.10 实测）：
  * 文字层真正的文本存在 `TySh` 附加块里，共两份：
      - 描述符 TEXT 条目：u32 字符数（含结尾 NUL）+ UTF-16BE 文本 + 0x0000
      - EngineData 的 `/Text (` 串：可选 BOM + UTF-16BE 文本 + 0x000D + `)`
  * 另有一个 `Txt2` 附加块保存文本引擎缓存；只要它存在，Photoshop 就优先用它，
    因此改文本时必须删除该块，让 Photoshop 从 TySh 重建缓存。
  * 改完必须同步这些长度：两个文本自带的前缀、EngineData 的 `tdta` 长度、
    `8BIM` 块长度、图层 extra 长度、图层信息段长度、图层与蒙版段长度。

本模块只做结构解析、重建与文本替换；不做栅格化、不接生产写出器、不联网。
"""
from __future__ import annotations

import argparse
import struct
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

TEXT_TERMINATOR = b"\x00\x0d"


def _u16(b: bytes, p: int) -> Tuple[int, int]:
    return struct.unpack_from(">H", b, p)[0], p + 2


def _u32(b: bytes, p: int) -> Tuple[int, int]:
    return struct.unpack_from(">I", b, p)[0], p + 4


def patch_tysh_text(blob: bytes, old: str, new: str) -> Tuple[bytes, int]:
    """替换 TySh 内两份文本，返回 (新字节, 命中数)。未命中则原样返回。"""
    if not isinstance(old, str) or not isinstance(new, str) or not old:
        raise ValueError("old/new must be non-empty strings")
    old_u16 = old.encode("utf-16-be")
    new_u16 = new.encode("utf-16-be")
    data = bytearray(blob)
    hits = 0

    # 1) 描述符 TEXT 条目
    pos = 0
    while True:
        key_at = data.find(b"TEXT", pos)
        if key_at < 0:
            break
        count_at = key_at + 4
        if count_at + 4 > len(data):
            break
        count = struct.unpack_from(">I", data, count_at)[0]
        body_at = count_at + 4
        if count == len(old) + 1 and bytes(data[body_at:body_at + len(old_u16)]) == old_u16:
            tail = body_at + len(old_u16)
            if bytes(data[tail:tail + 2]) == b"\x00\x00":
                data[count_at:tail + 2] = struct.pack(">I", len(new) + 1) + new_u16 + b"\x00\x00"
                hits += 1
                pos = count_at + 4 + len(new_u16) + 2
                continue
        pos = key_at + 4

    # 2) EngineData 的 /Text (...) 串
    marker = b"/Text ("
    engine_delta = 0
    start = data.find(marker)
    if start >= 0:
        body = start + len(marker)
        close = data.find(b")", body)
        inner = bytes(data[body:close]) if close > body else b""
        bom = b"\xfe\xff" if inner.startswith(b"\xfe\xff") else b""
        payload = inner[len(bom):]
        terminator = b""
        if payload.endswith(TEXT_TERMINATOR):
            payload, terminator = payload[:-2], TEXT_TERMINATOR
        if payload == old_u16:
            rebuilt = bom + new_u16 + terminator
            data[body:close] = rebuilt
            engine_delta = len(rebuilt) - len(inner)
            hits += 1

    # 3) EngineData 的 tdta 长度
    t = data.find(b"tdta")
    if engine_delta and t >= 0 and t + 8 <= len(data):
        struct.pack_into(">I", data, t + 4, struct.unpack_from(">I", data, t + 4)[0] + engine_delta)
    return bytes(data), hits


def parse_psd(path: str | Path) -> Dict[str, Any]:
    """解析出重建所需的分段；只覆盖本项目会用到的字段。"""
    b = Path(path).read_bytes()
    if b[:4] != b"8BPS":
        raise ValueError("not a PSD file")
    p = 4
    version, p = _u16(b, p)
    p += 6
    channels, p = _u16(b, p)
    height, p = _u32(b, p)
    width, p = _u32(b, p)
    depth, p = _u16(b, p)
    mode, p = _u16(b, p)
    header = b[:26]
    color_len, p = _u32(b, p)
    color = b[p:p + color_len]
    p += color_len
    ir_len, p = _u32(b, p)
    ir = b[p:p + ir_len]
    p += ir_len
    lm_len, p = _u32(b, p)
    lm_start = p
    li_len, p = _u32(b, p)
    li_start = p
    raw_count, p = _u16(b, p)
    count = abs(struct.unpack(">h", struct.pack(">H", raw_count))[0])
    layers: List[Dict[str, Any]] = []
    for _ in range(count):
        rect = struct.unpack_from(">4i", b, p)
        p += 16
        nch, p = _u16(b, p)
        chans = []
        for _ in range(nch):
            cid = struct.unpack_from(">h", b, p)[0]
            p += 2
            clen, p = _u32(b, p)
            chans.append((cid, clen))
        blend = b[p:p + 12]
        p += 12
        extra_len, p = _u32(b, p)
        extra_end = p + extra_len
        mask_len, q = _u32(b, p)
        mask = b[q:q + mask_len]
        q += mask_len
        br_len, q = _u32(b, q)
        br = b[q:q + br_len]
        q += br_len
        name_len = b[q]
        name_raw = b[q:q + 1 + name_len]
        q += 1 + name_len
        pad = (4 - ((1 + name_len) % 4)) % 4
        name_pad = b[q:q + pad]
        q += pad
        infos = []
        while q + 12 <= extra_end and b[q:q + 4] in (b"8BIM", b"8B64"):
            sig = b[q:q + 4]
            key = b[q + 4:q + 8]
            ln = struct.unpack_from(">I", b, q + 8)[0]
            data_start = q + 12
            infos.append({"sig": sig, "key": key, "data": b[data_start:data_start + ln]})
            q = data_start + ln + (ln % 2)
        layers.append({
            "rect": rect, "chans": chans, "blend": blend,
            "mask_len": mask_len, "mask": mask, "br_len": br_len, "br": br,
            "name_raw": name_raw, "name_pad": name_pad, "infos": infos,
        })
        p = extra_end
    channel_blobs = []
    for layer in layers:
        blobs = []
        for _, clen in layer["chans"]:
            blobs.append(b[p:p + clen])
            p += clen
        channel_blobs.append(blobs)
    li_end = li_start + li_len
    tail_raw = b[li_end:lm_start + lm_len]
    tp = 0
    gm_len = struct.unpack_from(">I", tail_raw, tp)[0]
    tp += 4
    global_mask = tail_raw[:tp + gm_len]
    tp += gm_len
    tail_blocks = []
    while tp + 12 <= len(tail_raw) and tail_raw[tp:tp + 4] in (b"8BIM", b"8B64"):
        key = tail_raw[tp + 4:tp + 8]
        ln = struct.unpack_from(">I", tail_raw, tp + 8)[0]
        data_start = tp + 12
        tail_blocks.append({"sig": tail_raw[tp:tp + 4], "key": key, "data": tail_raw[data_start:data_start + ln]})
        tp = data_start + ln + (ln % 2)
    return {
        "header": header, "color": color, "ir": ir, "layers": layers,
        "channel_blobs": channel_blobs, "global_mask": global_mask,
        "tail_blocks": tail_blocks, "tail_rest": tail_raw[tp:],
        "width": width, "height": height, "channels": channels, "depth": depth, "mode": mode,
    }


def rebuild_with_text(parsed: Dict[str, Any], old: str, new: str, drop_txt2: bool = True) -> Tuple[bytes, int]:
    """把文字层 TySh 的文本换成 new，并按需删除 Txt2 缓存，重算所有外壳长度。"""
    hits_total = 0
    records = []
    for layer in parsed["layers"]:
        infos = []
        for info in layer["infos"]:
            data = info["data"]
            if info["key"] == b"TySh":
                data, hits = patch_tysh_text(data, old, new)
                hits_total += hits
            infos.append({**info, "data": data})
        extra = struct.pack(">I", layer["mask_len"]) + layer["mask"]
        extra += struct.pack(">I", layer["br_len"]) + layer["br"]
        extra += layer["name_raw"] + layer["name_pad"]
        for info in infos:
            extra += info["sig"] + info["key"] + struct.pack(">I", len(info["data"])) + info["data"]
            if len(info["data"]) % 2:
                extra += b"\x00"
        record = struct.pack(">4i", *layer["rect"]) + struct.pack(">H", len(layer["chans"]))
        for cid, clen in layer["chans"]:
            record += struct.pack(">hI", cid, clen)
        record += layer["blend"] + struct.pack(">I", len(extra)) + extra
        records.append(record)
    channels = b"".join(b"".join(blobs) for blobs in parsed["channel_blobs"])
    layer_info = struct.pack(">H", (1 << 16) - len(parsed["layers"])) + b"".join(records) + channels
    layer_info += b"\x00" * ((-len(layer_info)) % 4)

    tail = parsed["global_mask"]
    for info in parsed["tail_blocks"]:
        if drop_txt2 and info["key"] == b"Txt2":
            continue
        data = info["data"]
        if info["key"] == b"Txt2":
            data, hits = patch_tysh_text(data, old, new)
            hits_total += hits
        tail += info["sig"] + info["key"] + struct.pack(">I", len(data)) + data
        if len(data) % 2:
            tail += b"\x00"
    tail += parsed["tail_rest"]

    section = struct.pack(">I", len(layer_info)) + layer_info + tail
    section += b"\x00" * ((-len(section)) % 4)
    out = parsed["header"]
    out += struct.pack(">I", len(parsed["color"])) + parsed["color"]
    out += struct.pack(">I", len(parsed["ir"])) + parsed["ir"]
    out += struct.pack(">I", len(section)) + section
    return out, hits_total


def rewrite_file(src: str | Path, dst: str | Path, old: str, new: str, drop_txt2: bool = True) -> int:
    parsed = parse_psd(src)
    data, hits = rebuild_with_text(parsed, old, new, drop_txt2=drop_txt2)
    Path(dst).write_bytes(data)
    return hits


def main(argv: Optional[List[str]] = None) -> int:
    parser = argparse.ArgumentParser(description="替换 PSD 文字层文本并删除 Txt2 缓存（离线探针）")
    parser.add_argument("--in", dest="src", required=True)
    parser.add_argument("--out", dest="dst", required=True)
    parser.add_argument("--old", required=True)
    parser.add_argument("--new", required=True)
    parser.add_argument("--keep-txt2", action="store_true", help="保留 Txt2（Photoshop 会继续显示旧文本）")
    args = parser.parse_args(argv)
    hits = rewrite_file(args.src, args.dst, args.old, args.new, drop_txt2=not args.keep_txt2)
    print(f"patched={hits} dropped_txt2={not args.keep_txt2} out={args.dst}")
    return 0 if hits >= 2 else 1


if __name__ == "__main__":
    raise SystemExit(main())