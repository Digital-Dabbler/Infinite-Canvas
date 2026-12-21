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


def ensure_even_tysh(blob: bytes) -> bytes:
    """Photoshop 拒绝奇数长度的 TySh 附加块；必要时在 EngineData 末尾补一个空格。"""
    if len(blob) % 2 == 0:
        return blob
    data = bytearray(blob)
    at = data.find(b"tdta")
    if at < 0:
        return blob
    length_at = at + 4
    length = struct.unpack_from(">I", data, length_at)[0]
    data[length_at + 4 + length:length_at + 4 + length] = b" "
    struct.pack_into(">I", data, length_at, length + 1)
    return bytes(data)


def decode_image_data(payload, width, height, channels=4):
    """解码合并预览段：先所有通道的行长度表，再所有通道的压缩数据。"""
    if len(payload) < 2:
        return b""
    compression = int.from_bytes(payload[:2], "big")
    body = payload[2:]
    size = int(width) * int(height)
    if compression == 0:
        return body[:size * channels]
    if compression != 1:
        raise ValueError("unsupported compression %r" % (compression,))
    rows = int(height)
    counts_start = 0
    cursor = rows * 2 * channels
    out = bytearray()
    for ch in range(channels):
        counts = [int.from_bytes(body[counts_start + (ch * rows + i) * 2:
                                      counts_start + (ch * rows + i) * 2 + 2], "big")
                  for i in range(rows)]
        plane = bytearray()
        for count in counts:
            chunk = body[cursor:cursor + count]
            cursor += count
            i = 0
            while i < len(chunk):
                header = chunk[i]
                i += 1
                if header < 128:
                    run = header + 1
                    plane += chunk[i:i + run]
                    i += run
                elif header > 128:
                    run = 257 - header
                    if i < len(chunk):
                        plane += bytes([chunk[i]]) * run
                        i += 1
        out += plane[:size]
    return bytes(out)


def decode_channel(blob, width, height):
    """把图层通道块（含 2 字节压缩标志）解成原始字节，支持 Raw(0) 与 RLE(1)。"""
    if len(blob) < 2:
        raise ValueError("channel blob too short")
    compression = int.from_bytes(blob[:2], "big")
    body = blob[2:]
    size = int(width) * int(height)
    if compression == 0:
        return body[:size]
    if compression != 1:
        raise ValueError("unsupported compression %r" % (compression,))
    counts = [int.from_bytes(body[i * 2:i * 2 + 2], "big") for i in range(int(height))]
    pos = int(height) * 2
    out = bytearray()
    for count in counts:
        chunk = body[pos:pos + count]
        pos += count
        i = 0
        while i < len(chunk):
            header = chunk[i]
            i += 1
            if header < 128:
                run = header + 1
                out += chunk[i:i + run]
                i += run
            elif header > 128:
                run = 257 - header
                if i < len(chunk):
                    out += bytes([chunk[i]]) * run
                    i += 1
    return bytes(out[:size])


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
        "image_data": b[lm_start + lm_len:],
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
                data = ensure_even_tysh(data)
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
    out += parsed.get("image_data", b"")
    return out, hits_total


def rewrite_file(src: str | Path, dst: str | Path, old: str, new: str, drop_txt2: bool = True) -> int:
    parsed = parse_psd(src)
    data, hits = rebuild_with_text(parsed, old, new, drop_txt2=drop_txt2)
    Path(dst).write_bytes(data)
    return hits


def apply_text_spec(
    blob: bytes,
    *,
    old_text: str,
    new_text: str,
    size: Optional[float] = None,
    rgb: Optional[Tuple[int, int, int]] = None,
    position: Optional[Tuple[float, float]] = None,
    font_name: Optional[str] = None,
    bold: Optional[bool] = None,
    italic: Optional[bool] = None,
) -> Tuple[bytes, int]:
    """按本机 Photoshop 26.10 实测规则改一份 TySh：文本 / 字号 / 颜色 / 位置 / 字体名。

    规则（缺一不可，均为实测结论）：
      1. 文本存在描述符 TEXT 与 EngineData 两处，长度前缀同步；
      2. `/RunLengthArray` 必须等于新文本字符数 + 1（结尾 CR）；
      3. 只改**第一处** `/FillColor`（样式运行级）；改默认级会退回黑色；
      4. 颜色数字必须带小数点（"1.0000"），写成整数会被丢弃；
      5. TySh 附加块长度必须为偶数，否则 Photoshop 直接拒绝打开；
      6. 调用方仍需删除 `Txt2` 缓存。
    """
    import re

    data, hits = patch_tysh_text(blob, old_text, new_text)
    if hits != 2:
        raise RuntimeError(f"expected 2 text copies, patched {hits}")
    buf = bytearray(data)
    at = buf.find(b"tdta")
    if at < 0:
        raise RuntimeError("EngineData missing")
    start = at + 8
    length = struct.unpack_from(">I", buf, start - 4)[0]
    engine = bytes(buf[start:start + length])

    if size is not None or rgb is not None:
        run = re.search(rb"/RunLengthArray \[ (\d+) \]", engine)
        if not run:
            raise RuntimeError("RunLengthArray missing")
        engine = engine[:run.start()] + f"/RunLengthArray [ {len(new_text) + 1} ]".encode() + engine[run.end():]
    if size is not None:
        marker = b"/FontSize "
        size_at = engine.find(marker) + len(marker)
        end = size_at
        while engine[end:end + 1] in b"0123456789.":
            end += 1
        engine = engine[:size_at] + f"{float(size):.1f}".encode() + engine[end:]
    if font_name is not None:
        # EngineData 里有两份 /FontSet（文档资源与样式运行），两份首项都要改名
        marker = b"/FontSet"
        cursor = 0
        renamed = 0
        while True:
            set_at = engine.find(marker, cursor)
            if set_at < 0:
                break
            name_at = engine.find(b"/Name (", set_at)
            if name_at < 0:
                break
            body_at = name_at + len(b"/Name (")
            close = engine.find(b")", body_at)
            inner = engine[body_at:close]
            bom = b"\xfe\xff" if inner.startswith(b"\xfe\xff") else b""
            engine = engine[:body_at] + bom + str(font_name).encode("utf-16-be") + engine[close:]
            renamed += 1
            cursor = body_at + len(bom) + len(str(font_name).encode("utf-16-be"))
        if not renamed:
            raise RuntimeError("FontSet missing")
    if bold is not None:
        engine = engine.replace(b"/FauxBold false", b"/FauxBold true" if bold else b"/FauxBold false")
        if not bold:
            engine = engine.replace(b"/FauxBold true", b"/FauxBold false")
    if italic is not None:
        engine = engine.replace(b"/FauxItalic false", b"/FauxItalic true" if italic else b"/FauxItalic false")
        if not italic:
            engine = engine.replace(b"/FauxItalic true", b"/FauxItalic false")
    if rgb is not None:
        r, g, b = (max(0.0, min(1.0, float(v) / 255.0)) for v in rgb)
        segment = f" 1.0 {r:.4f} {g:.4f} {b:.4f}"
        color_at = engine.find(b"/FillColor")
        vs = engine.find(b"/Values [", color_at) + len(b"/Values [")
        ve = engine.find(b"]", vs)
        engine = engine[:vs] + segment.encode() + engine[ve:]
    if len(engine) % 2:
        engine += b" "
    buf[start - 4:start + length] = struct.pack(">I", len(engine)) + engine
    if position is not None:
        struct.pack_into(">6d", buf, 2, 1.0, 0.0, 0.0, 1.0, float(position[0]), float(position[1]))
    return ensure_even_tysh(bytes(buf)), hits


def rewrite_file_spec(
    src: str | Path,
    dst: str | Path,
    *,
    old_text: str,
    new_text: str,
    size: Optional[float] = None,
    rgb: Optional[Tuple[int, int, int]] = None,
    position: Optional[Tuple[float, float]] = None,
    font_name: Optional[str] = None,
) -> int:
    """按参数写出一份新 PSD（删除 Txt2 缓存）。"""
    parsed = parse_psd(src)
    hits_total = 0
    for layer in parsed["layers"]:
        for info in layer["infos"]:
            if info["key"] == b"TySh":
                info["data"], hits = apply_text_spec(
                    info["data"], old_text=old_text, new_text=new_text,
                    size=size, rgb=rgb, position=position, font_name=font_name,
                )
                hits_total += hits
    data, _ = rebuild_with_text(parsed, "\u0000noop\u0000", "\u0000noop\u0000")
    Path(dst).write_bytes(data)
    return hits_total


_FONT_VARIANTS = {
    # 常规字体 → (粗体, 斜体, 粗斜体)；缺哪个就退回常规，代之以 PSD 的 faux 标志
    "arial.ttf": ("arialbd.ttf", "ariali.ttf", "arialbi.ttf"),
    "msyh.ttc": ("msyhbd.ttc", None, None),
    "simhei.ttf": (None, None, None),
}


def _variant_font(font_path, bold, italic):
    base = Path(font_path)
    table = _FONT_VARIANTS.get(base.name.lower())
    if not table:
        return None
    index = 3 if (bold and italic) else (0 if bold else (1 if italic else None))
    if index is None or index >= len(table):
        return None
    name = table[index]
    if not name:
        return None
    candidate = base.with_name(name)
    return candidate if candidate.is_file() else None


def render_text_layer(
    text: str,
    *,
    font_path: str | Path,
    size_px: float,
    rgb: Tuple[int, int, int],
    baseline: Tuple[float, float],
    canvas: Tuple[int, int],
    bold: bool = False,
    italic: bool = False,
) -> "object":
    """用 Pillow 把单行/多行文字渲染成整幅 RGBA 图，供写入文字层通道。

    只依赖 Pillow；字体缺失或不支持某些字符时由调用方决定是否降级为像素层。
    bold/italic 优先换同族字形文件，没有就靠 PSD 的 faux 标志；中文斜体额外做轻微错切。
    """
    from PIL import Image, ImageDraw, ImageFont

    width, height = int(canvas[0]), int(canvas[1])
    image = Image.new("RGBA", (width, height), (0, 0, 0, 0))
    chosen = _variant_font(font_path, bold, italic) or Path(font_path)
    font = ImageFont.truetype(str(chosen), int(round(float(size_px))))
    draw = ImageDraw.Draw(image)
    x, y = float(baseline[0]), float(baseline[1])
    fill = (int(rgb[0]), int(rgb[1]), int(rgb[2]), 255)
    for index, line in enumerate(str(text).replace("\r\n", "\r").replace("\n", "\r").split("\r")):
        draw.text((x, y + index * float(size_px) * 1.2), line, font=font, fill=fill, anchor="ls")
    if italic and _variant_font(font_path, bold, italic) is None:
        # 中文字体没有斜体文件：轻微错切，避免"PS 里斜体、预览却是正体"
        image = image.transform(
            image.size, Image.AFFINE,
            (1, 0.22, -0.22 * height * 0.5, 0, 1, 0),
            resample=Image.BICUBIC,
        )
    return image


def _channel_block(plane: "object") -> bytes:
    """PSD 图层通道：u16 压缩方式(0=Raw) + 逐行像素。"""
    width, height = plane.size
    raw = plane.tobytes()
    return struct.pack(">H", 0) + raw


def replace_text_layer_pixels(
    parsed: Dict[str, Any],
    image: "object",
    *,
    layer_index: int = -1,
) -> None:
    """把文字层的 4 个通道替换为渲染图的 RGBA，并把图层矩形扩到整幅画布。"""
    layers = parsed["layers"]
    target = layer_index if layer_index >= 0 else len(layers) - 1
    layer = layers[target]
    width, height = image.size
    if parsed["width"] != width or parsed["height"] != height:
        raise ValueError("render size must equal canvas size")
    red, green, blue, alpha = image.split()  # PIL 的 split 顺序是 R,G,B,A
    ids = [-1, 0, 1, 2]                       # 通道 id：-1=透明度，0/1/2=R/G/B
    blobs = [_channel_block(plane) for plane in (alpha, red, green, blue)]
    layer["rect"] = (0, 0, 0, 0)
    layer["rect"] = (0, 0, height, width)
    layer["chans"] = [(cid, len(blob)) for cid, blob in zip(ids, blobs)]
    parsed["channel_blobs"][target] = blobs


def build_text_psd(
    template: str | Path,
    dst: str | Path,
    *,
    old_text: str,
    new_text: str,
    size: float,
    rgb: Tuple[int, int, int],
    position: Tuple[float, float],
    font_path: str | Path,
    font_name: Optional[str] = None,
) -> Dict[str, Any]:
    """文字对象与像素一起写出：TySh 参数化 + 图层通道重新渲染。"""
    parsed = parse_psd(template)
    hits = 0
    for layer in parsed["layers"]:
        for info in layer["infos"]:
            if info["key"] == b"TySh":
                info["data"], hits = apply_text_spec(
                    info["data"], old_text=old_text, new_text=new_text,
                    size=size, rgb=rgb, position=position, font_name=font_name,
                )
    image = render_text_layer(
        new_text, font_path=font_path, size_px=size, rgb=rgb,
        baseline=position, canvas=(parsed["width"], parsed["height"]),
    )
    replace_text_layer_pixels(parsed, image)
    # 合并预览也按新像素重算，避免导出的 PNG 仍是模板旧图
    red, green, blue, alpha = image.split()
    flat = b"".join(plane.tobytes() for plane in (red, green, blue, alpha))
    parsed["image_data"] = struct.pack(">H", 0) + flat
    data, _ = rebuild_with_text(parsed, "\u0000noop\u0000", "\u0000noop\u0000")
    Path(dst).write_bytes(data)
    return {"hits": hits, "bytes": len(data), "width": parsed["width"], "height": parsed["height"]}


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