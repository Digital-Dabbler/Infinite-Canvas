# -*- coding: utf-8 -*-
"""P5-C 文字层写出器原型：不依赖外部模板 PSD，自行组装多层 PSD。

TySh 模板来自本机 Photoshop 26.10 生成的一份空白文字层（仅保留其文字对象
结构，文本内容、字号、颜色、位置、字体名都由参数覆盖）。本模块不联网、
不读写画布，也不接入生产导出。

用法（原型）：
    build_text_layer_psd("out.psd", 800, 500, layers=[...])
其中 layers 支持：
    {"kind": "image", "png_bytes": b"...", "x": 0, "y": 0, "w": 800, "h": 500,
     "name": "底图", "visible": True}
    {"kind": "text", "text": "标题", "size": 72, "rgb": (255, 210, 60),
     "position": (100, 300), "font_path": "...", "font_name": "MicrosoftYaHei",
     "name": "标题文字", "visible": True}
"""
from __future__ import annotations

import base64
import io
import struct
from pathlib import Path
from typing import Any, Dict, Iterable, List, Optional, Tuple

from PIL import Image

from tools.psd_text_layer_probe import apply_text_spec, render_text_layer

TEMPLATE_TYSH = base64.b64decode("""
AAE/8AAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/8AAAAAAAAEBywAAAAAAAQGkAAAAAAAAAMgAAABAAAAABAAAAAAAAVHhMcgAAAAkAAAAAVHh0IFRFWFQAAAAIAEoAQQBDAEsAUABPAFQAAAAAAAx0ZXh0R3JpZGRpbmdlbnVtAAAADHRleHRHcmlkZGluZwAAAABOb25lAAAAAE9ybnRlbnVtAAAAAE9ybnQAAAAASHJ6bgAAAABBbnRBZW51bQAAAABBbm50AAAAAEFuQ3IAAAAAVHhNZ2VudW0AAAAAVHhNZwAAAABUeE5NAAAABmJvdW5kc09iamMAAAABAAAAAAAGYm91bmRzAAAABAAAAABMZWZ0VW50RiNQbnQAAAAAAAAAAAAAAABUb3AgVW50RiNQbnTARJiAAAAAAAAAAABSZ2h0VW50RiNQbnRAa5AAAAAAAAAAAABCdG9tVW50RiNQbnRALywAAAAAAAAAAAtib3VuZGluZ0JveE9iamMAAAABAAAAAAALYm91bmRpbmdCb3gAAAAEAAAAAExlZnRVbnRGI1BudEAAAAAAAAAAAAAAAFRvcCBVbnRGI1BudMBCAAAAAAAAAAAAAFJnaHRVbnRGI1BudEBrYYAAAAAAAAAAAEJ0b21VbnRGI1BudD/wAAAAAAAAAAAACVRleHRJbmRleGxvbmcAAAAAAAAACkVuZ2luZURhdGF0ZHRhAAAjmAoKPDwKCS9FbmdpbmVEaWN0Cgk8PAoJCS9FZGl0b3IKCQk8PAoJCQkvVGV4dCAo/v8ASgBBAEMASwBQAE8AVAANKQoJCT4+CgkJL1BhcmFncmFwaFJ1bgoJCTw8CgkJCS9EZWZhdWx0UnVuRGF0YQoJCQk8PAoJCQkJL1BhcmFncmFwaFNoZWV0CgkJCQk8PAoJCQkJCS9EZWZhdWx0U3R5bGVTaGVldCAwCgkJCQkJL1Byb3BlcnRpZXMKCQkJCQk8PAoJCQkJCT4+CgkJCQk+PgoJCQkJL0FkanVzdG1lbnRzCgkJCQk8PAoJCQkJCS9BeGlzIFsgMS4wIDAuMCAxLjAgXQoJCQkJCS9YWSBbIDAuMCAwLjAgXQoJCQkJPj4KCQkJPj4KCQkJL1J1bkFycmF5IFsKCQkJPDwKCQkJCS9QYXJhZ3JhcGhTaGVldAoJCQkJPDwKCQkJCQkvRGVmYXVsdFN0eWxlU2hlZXQgMAoJCQkJCS9Qcm9wZXJ0aWVzCgkJCQkJPDwKCQkJCQkJL0p1c3RpZmljYXRpb24gMAoJCQkJCQkvRmlyc3RMaW5lSW5kZW50IDAuMAoJCQkJCQkvU3RhcnRJbmRlbnQgMC4wCgkJCQkJCS9FbmRJbmRlbnQgMC4wCgkJCQkJCS9TcGFjZUJlZm9yZSAwLjAKCQkJCQkJL1NwYWNlQWZ0ZXIgMC4wCgkJCQkJCS9BdXRvSHlwaGVuYXRlIGZhbHNlCgkJCQkJCS9IeXBoZW5hdGVkV29yZFNpemUgNgoJCQkJCQkvUHJlSHlwaGVuIDIKCQkJCQkJL1Bvc3RIeXBoZW4gMgoJCQkJCQkvQ29uc2VjdXRpdmVIeXBoZW5zIDgKCQkJCQkJL1pvbmUgMzYuMAoJCQkJCQkvV29yZFNwYWNpbmcgWyAuOCAxLjAgMS4zMyBdCgkJCQkJCS9MZXR0ZXJTcGFjaW5nIFsgMC4wIDAuMCAwLjAgXQoJCQkJCQkvR2x5cGhTcGFjaW5nIFsgMS4wIDEuMCAxLjAgXQoJCQkJCQkvQXV0b0xlYWRpbmcgMS43NQoJCQkJCQkvTGVhZGluZ1R5cGUgMQoJCQkJCQkvSGFuZ2luZyBmYWxzZQoJCQkJCQkvQnVyYXNhZ2FyaSBmYWxzZQoJCQkJCQkvS2luc29rdU9yZGVyIDAKCQkJCQkJL0tpbnNva3UgMAoJCQkJCQkvTW9qaUt1bWkgMQoJCQkJCQkvRXZlcnlMaW5lQ29tcG9zZXIgZmFsc2UKCQkJCQk+PgoJCQkJPj4KCQkJCS9BZGp1c3RtZW50cwoJCQkJPDwKCQkJCQkvQXhpcyBbIDEuMCAwLjAgMS4wIF0KCQkJCQkvWFkgWyAwLjAgMC4wIF0KCQkJCT4+CgkJCT4+CgkJCV0KCQkJL1J1bkxlbmd0aEFycmF5IFsgOCBdCgkJCS9Jc0pvaW5hYmxlIDEKCQk+PgoJCS9TdHlsZVJ1bgoJCTw8CgkJCS9EZWZhdWx0UnVuRGF0YQoJCQk8PAoJCQkJL1N0eWxlU2hlZXQKCQkJCTw8CgkJCQkJL1N0eWxlU2hlZXREYXRhCgkJCQkJPDwKCQkJCQk+PgoJCQkJPj4KCQkJPj4KCQkJL1J1bkFycmF5IFsKCQkJPDwKCQkJCS9TdHlsZVNoZWV0CgkJCQk8PAoJCQkJCS9TdHlsZVNoZWV0RGF0YQoJCQkJCTw8CgkJCQkJCS9Gb250IDAKCQkJCQkJL0ZvbnRTaXplIDQ4LjAKCQkJCQkJL0ZhdXhCb2xkIGZhbHNlCgkJCQkJCS9GYXV4SXRhbGljIGZhbHNlCgkJCQkJCS9BdXRvTGVhZGluZyB0cnVlCgkJCQkJCS9MZWFkaW5nIDg0LjAKCQkJCQkJL0hvcml6b250YWxTY2FsZSAxLjAKCQkJCQkJL1ZlcnRpY2FsU2NhbGUgMS4wCgkJCQkJCS9UcmFja2luZyAwCgkJCQkJCS9BdXRvS2VybmluZyB0cnVlCgkJCQkJCS9LZXJuaW5nIDAKCQkJCQkJL0Jhc2VsaW5lU2hpZnQgMC4wCgkJCQkJCS9Gb250Q2FwcyAwCgkJCQkJCS9Gb250QmFzZWxpbmUgMAoJCQkJCQkvVW5kZXJsaW5lIGZhbHNlCgkJCQkJCS9TdHJpa2V0aHJvdWdoIGZhbHNlCgkJCQkJCS9MaWdhdHVyZXMgdHJ1ZQoJCQkJCQkvRExpZ2F0dXJlcyBmYWxzZQoJCQkJCQkvQmFzZWxpbmVEaXJlY3Rpb24gMgoJCQkJCQkvVHN1bWUgMC4wCgkJCQkJCS9TdHlsZVJ1bkFsaWdubWVudCAyCgkJCQkJCS9MYW5ndWFnZSAwCgkJCQkJCS9Ob0JyZWFrIGZhbHNlCgkJCQkJCS9GaWxsQ29sb3IKCQkJCQkJPDwKCQkJCQkJCS9UeXBlIDEKCQkJCQkJCS9WYWx1ZXMgWyAxLjAgMS4wIC44MzUyOSAuMjkwMiBdCgkJCQkJCT4+CgkJCQkJCS9TdHJva2VDb2xvcgoJCQkJCQk8PAoJCQkJCQkJL1R5cGUgMQoJCQkJCQkJL1ZhbHVlcyBbIDEuMCAwLjAgMC4wIDAuMCBdCgkJCQkJCT4+CgkJCQkJCS9ZVW5kZXJsaW5lIDEKCQkJCQkJL0hpbmRpTnVtYmVycyBmYWxzZQoJCQkJCQkvS2FzaGlkYSAxCgkJCQkJPj4KCQkJCT4+CgkJCT4+CgkJCV0KCQkJL1J1bkxlbmd0aEFycmF5IFsgOCBdCgkJCS9Jc0pvaW5hYmxlIDIKCQk+PgoJCS9HcmlkSW5mbwoJCTw8CgkJCS9HcmlkSXNPbiBmYWxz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ACAAUgBHAEIpCgkJCS9EZWZhdWx0U3R5bGVTaGVldCAwCgkJCS9Qcm9wZXJ0aWVzCgkJCTw8CgkJCQkvSnVzdGlmaWNhdGlvbiAwCgkJCQkvRmlyc3RMaW5lSW5kZW50IDAuMAoJCQkJL1N0YXJ0SW5kZW50IDAuMAoJCQkJL0VuZEluZGVudCAwLjAKCQkJCS9TcGFjZUJlZm9yZSAwLjAKCQkJCS9TcGFjZUFmdGVyIDAuMAoJCQkJL0F1dG9IeXBoZW5hdGUgdHJ1ZQoJCQkJL0h5cGhlbmF0ZWRXb3JkU2l6ZSA2CgkJCQkvUHJlSHlwaGVuIDIKCQkJCS9Qb3N0SHlwaGVuIDIKCQkJCS9Db25zZWN1dGl2ZUh5cGhlbnMgOAoJCQkJL1pvbmUgMzYuMAoJCQkJL1dvcmRTcGFjaW5nIFsgLjggMS4wIDEuMzMgXQoJCQkJL0xldHRlclNwYWNpbmcgWyAwLjAgMC4wIDAuMCBdCgkJCQkvR2x5cGhTcGFjaW5nIFsgMS4wIDEuMCAxLjAgXQoJCQkJL0F1dG9MZWFkaW5nIDEuMgoJCQkJL0xlYWRpbmdUeXBlIDAKCQkJCS9IYW5naW5nIGZhbHNlCgkJCQkvQnVyYXNhZ2FyaSBmYWxzZQoJCQkJL0tpbnNva3VPcmRlciAwCgkJCQkvRXZlcnlMaW5lQ29tcG9zZXIgZmFsc2UKCQkJPj4KCQk+PgoJCV0KCQkvU3R5bGVTaGVldFNldCBbCgkJPDwKCQkJL05hbWUgKP7/a2NeOAAgAFIARwBCKQoJCQkvU3R5bGVTaGVldERhdGEKCQkJPDwKCQkJCS9Gb250IDMKCQkJCS9Gb250U2l6ZSAxMi4wCgkJCQkvRmF1eEJvbGQgZmFsc2UKCQkJCS9GYXV4SXRhbGljIGZhbHNlCgkJCQkvQXV0b0xlYWRpbmcgdHJ1ZQoJCQkJL0xlYWRpbmcgMC4wCgkJCQkvSG9yaXpvbnRhbFNjYWxlIDEuMAoJCQkJL1ZlcnRpY2FsU2NhbGUgMS4wCgkJCQkvVHJhY2tpbmcgMAoJCQkJL0F1dG9LZXJuaW5nIHRydWUKCQkJCS9LZXJuaW5nIDAKCQkJCS9CYXNlbGluZVNoaWZ0IDAuMAoJCQkJL0ZvbnRDYXBzIDAKCQkJCS9Gb250QmFzZWxpbmUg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b21wb3NlciBmYWxzZQoJCQk+PgoJCT4+CgkJXQoJCS9TdHlsZVNoZWV0U2V0IFsKCQk8PAoJCQkvTmFtZSAo/v9rY144ACAAUgBHAEIpCgkJCS9TdHlsZVNoZWV0RGF0YQoJCQk8PAoJCQkJL0ZvbnQgMwoJCQkJL0ZvbnRTaXplIDEyLjAKCQkJCS9GYXV4Qm9sZCBmYWxzZQoJCQkJL0ZhdXhJdGFsaWMgZmFsc2UKCQkJCS9BdXRvTGVhZGluZyB0cnVlCgkJCQkvTGVhZGluZyAwLjAKCQkJCS9Ib3Jpem9udGFsU2NhbGUgMS4wCgkJCQkvVmVydGljYWxTY2FsZSAxLjAKCQkJCS9UcmFja2luZyAwCgkJCQkvQXV0b0tlcm5pbmcgdHJ1ZQoJCQkJL0tlcm5pbmcgMAoJCQkJL0Jhc2VsaW5lU2hpZnQgMC4wCgkJCQkvRm9udENhcHMgMAoJCQkJL0ZvbnRCYXNlbGluZSAwCgkJCQkvVW5kZXJsaW5lIGZhbHNlCgkJCQkvU3RyaWtldGhyb3VnaCBmYWxzZQoJCQkJL0xpZ2F0dXJlcyB0cnVlCgkJCQkvRExpZ2F0dXJlcyBmYWxzZQoJCQkJL0Jhc2VsaW5lRGlyZWN0aW9uIDIKCQkJCS9Uc3VtZSAwLjAKCQkJCS9TdHlsZVJ1bkFsaWdubWVudCAyCgkJCQkvTGFuZ3VhZ2UgMAoJCQkJL05vQnJlYWsgZmFsc2UKCQkJCS9GaWxsQ29sb3IKCQkJCTw8CgkJCQkJL1R5cGUgMQoJCQkJCS9WYWx1ZXMgWyAxLjAgMC4wIDAuMCAwLjAgXQoJCQkJPj4KCQkJCS9TdHJva2VDb2xvcgoJCQkJPDwKCQkJCQkvVHlwZSAxCgkJCQkJL1ZhbHVlcyBbIDEuMCAwLjAgMC4wIDAuMCBdCgkJCQk+PgoJCQkJL0ZpbGxGbGFnIHRydWUKCQkJCS9TdHJva2VGbGFnIGZhbHNlCgkJCQkvRmlsbEZpcnN0IHRydWUKCQkJCS9ZVW5kZXJsaW5lIDEKCQkJCS9PdXRsaW5lV2lkdGggMS4wCgkJCQkvQ2hhcmFjdGVyRGlyZWN0aW9uIDAKCQkJCS9IaW5kaU51bWJlcnMgZmFsc2UKCQkJCS9LYXNoaWRhIDEKCQkJCS9EaWFjcml0aWNQb3MgMgoJCQk+PgoJCT4+CgkJXQoJCS9Gb250U2V0IFsKCQk8PAoJCQkvTmFtZSAo/v8AQQByAGkAYQBsAE0AVCkKCQkJL1NjcmlwdCAwCgkJCS9Gb250VHlwZSAxCgkJCS9TeW50aGV0aWMgMAoJCT4+CgkJPDwKCQkJL05hbWUgKP7/AEEAZABvAGIAZQBIAGUAaQB0AGkAUwB0AGQALQBSAGUAZwB1AGwAYQByKQoJCQkvU2NyaXB0IDMKCQkJL0ZvbnRUeXBlIDIKCQkJL1N5bnRoZXRpYyAwCgkJPj4KCQk8PAoJCQkvTmFtZSAo/v8ATQB5AHIAaQBhAGQAUAByAG8ALQBSAGUAZwB1AGwAYQByKQoJCQkvU2NyaXB0IDAKCQkJL0ZvbnRUeXBlIDAKCQkJL1N5bnRoZXRpYyAwCgkJPj4KCQk8PAoJCQkvTmFtZSAo/v8AQQBkAG8AYgBlAEgAZQBpAHQAaQBTAHQAZAAtAFIAZQBnAHUAbABhAHIpCgkJCS9TY3JpcHQgMwoJCQkvRm9udFR5cGUgMgoJCQkvU3ludGhldGljIDAKCQk+PgoJCTw8CgkJCS9OYW1lICj+/wBBAGQAbwBiAGUASQBuAHYAaQBzAEYAbwBuAHQpCgkJCS9TY3JpcHQgMAoJCQkvRm9udFR5cGUgMAoJCQkvU3ludGhldGljIDAKCQk+PgoJCV0KCQkvU3VwZXJzY3JpcHRTaXplIC41ODMKCQkvU3VwZXJzY3JpcHRQb3NpdGlvbiAuMzMzCgkJL1N1YnNjcmlwdFNpemUgLjU4MwoJCS9TdWJzY3JpcHRQb3NpdGlvbiAuMzMzCgkJL1NtYWxsQ2FwU2l6ZSAuNwoJPj4KPj4AAQAAABAAAAABAAAAAAAEd2FycAAAAAUAAAAJd2FycFN0eWxlZW51bQAAAAl3YXJwU3R5bGUAAAAId2FycE5vbmUAAAAJd2FycFZhbHVlZG91YgAAAAAAAAAAAAAAD3dhcnBQZXJzcGVjdGl2ZWRvdWIAAAAAAAAAAAAAABR3YXJwUGVyc3BlY3RpdmVPdGhlcmRvdWIAAAAAAAAAAAAAAAp3YXJwUm90YXRlZW51bQAAAABPcm50AAAAAEhyem4AAAAAAAAAAAAAAAAAAAAAAA==
""".strip())


def apply_spec_to_template(text, *, size=None, rgb=None, position=None, font_name=None,
                           bold=None, italic=None) -> bytes:
    """把内置 TySh 模板改成本次文字的参数（供生产导出复用）。"""
    tysh, hits = apply_text_spec(
        TEMPLATE_TYSH, old_text="JACKPOT", new_text=str(text or ""),
        size=size, rgb=tuple(rgb) if rgb else None,
        position=tuple(position) if position else None, font_name=font_name,
        bold=bold, italic=italic,
    )
    if hits != 2:
        raise RuntimeError("TySh template mismatch")
    return tysh


def _pascal(name: str) -> bytes:
    raw = name.encode("macroman", "replace")[:255]
    return bytes([len(raw)]) + raw + b"\x00" * ((4 - ((1 + len(raw)) % 4)) % 4)


def _luni(name: str) -> bytes:
    payload = struct.pack(">I", len(name)) + name.encode("utf-16-be")
    data = b"8BIMluni" + struct.pack(">I", len(payload)) + payload
    return data + (b"\x00" if len(data) % 2 else b"")


def _channels(image: Image.Image) -> Tuple[List[Tuple[int, int]], List[bytes]]:
    red, green, blue, alpha = image.split()
    planes = [alpha, red, green, blue]
    ids = [-1, 0, 1, 2]
    blobs = [struct.pack(">H", 0) + plane.tobytes() for plane in planes]
    return list(zip(ids, [len(blob) for blob in blobs])), blobs


def _layer_record(rect: Tuple[int, int, int, int], chans, name: str, visible: bool, extra_info: bytes = b"") -> bytes:
    top, left, bottom, right = rect
    out = bytearray()
    out += struct.pack(">4i", top, left, bottom, right)
    out += struct.pack(">H", len(chans))
    for cid, length in chans:
        out += struct.pack(">hI", cid, length)
    flags = 0 if visible else 2  # bit1 = 隐藏（bit0 是透明度保护）
    out += struct.pack(">4s4sBBBB", b"8BIM", b"norm", 255, 0, flags, 0)
    info = _pascal(name) + _luni(name) + extra_info
    extra = struct.pack(">II", 0, 0) + info
    extra += b"\x00" * ((-len(extra)) % 4)
    out += struct.pack(">I", len(extra)) + extra
    return bytes(out)


def _image_layer(spec: Dict[str, Any], canvas: Tuple[int, int]) -> Tuple[bytes, bytes, Image.Image]:
    src = Image.open(io.BytesIO(spec["png_bytes"])).convert("RGBA")
    x, y = int(spec.get("x", 0)), int(spec.get("y", 0))
    w, h = int(spec.get("w", src.width)), int(spec.get("h", src.height))
    if (w, h) != src.size:
        src = src.resize((max(1, w), max(1, h)), Image.LANCZOS)
    full = Image.new("RGBA", canvas, (0, 0, 0, 0))
    full.paste(src, (x, y))

    # 与文字层一致：图层矩形贴合不透明内容，通道只存这块区域
    bbox = full.getchannel("A").getbbox()
    if not bbox:
        cropped = Image.new("RGBA", (1, 1), (0, 0, 0, 0))
        rect = (0, 0, 1, 1)
    else:
        x0, y0, x1, y1 = bbox
        cropped = full.crop(bbox)
        rect = (y0, x0, y1, x1)
    chans, blobs = _channels(cropped)
    record = _layer_record(rect, chans, str(spec.get("name") or "图层"), bool(spec.get("visible", True)))
    return record, b"".join(blobs), full


def _text_layer(spec: Dict[str, Any], canvas: Tuple[int, int]) -> Tuple[bytes, bytes, Image.Image]:
    full = render_text_layer(
        str(spec.get("text") or ""),
        font_path=spec["font_path"], size_px=float(spec.get("size", 48)),
        rgb=tuple(spec.get("rgb", (255, 255, 255))),
        baseline=tuple(spec.get("position", (40, 80))), canvas=canvas,
    )
    tysh, hits = apply_text_spec(
        TEMPLATE_TYSH, old_text="JACKPOT", new_text=str(spec.get("text") or ""),
        size=spec.get("size"), rgb=tuple(spec.get("rgb", (255, 255, 255))) if spec.get("rgb") else None,
        position=tuple(spec.get("position", (40, 80))), font_name=spec.get("font_name"),
    )
    if hits != 2:
        raise RuntimeError("template text mismatch")
    info = b"8BIMTySh" + struct.pack(">I", len(tysh)) + tysh
    if len(tysh) % 2:
        info += b"\x00"

    # 裁到字形包围盒：图层矩形贴合文字，通道数据只存这块区域
    bbox = full.getchannel("A").getbbox()
    if not bbox:
        x0, y0 = 0, 0
        cropped = Image.new("RGBA", (1, 1), (0, 0, 0, 0))
        rect = (0, 0, 1, 1)
    else:
        x0, y0, x1, y1 = bbox
        cropped = full.crop(bbox)
        rect = (y0, x0, y1, x1)
    chans, blobs = _channels(cropped)
    record = _layer_record(rect, chans, str(spec.get("name") or "文字"), bool(spec.get("visible", True)), info)
    if x0 or y0:
        full = full.copy()
    return record, b"".join(blobs), full


def build_text_layer_psd(
    dst: str | Path,
    width: int,
    height: int,
    *,
    layers: Iterable[Dict[str, Any]],
) -> Dict[str, Any]:
    """按层列表组装 PSD：图片层用 PNG，文字层用参数渲染 + TySh。"""
    canvas = (int(width), int(height))
    records: List[bytes] = []
    channel_blobs: List[bytes] = []
    merged = Image.new("RGBA", canvas, (0, 0, 0, 0))
    kinds: List[str] = []
    for spec in layers:
        kind = str(spec.get("kind") or "image")
        if kind == "text":
            record, blobs, image = _text_layer(spec, canvas)
            kinds.append("text")
        else:
            record, blobs, image = _image_layer(spec, canvas)
            kinds.append("image")
        records.append(record)
        channel_blobs.append(blobs)
        if spec.get("visible", True):
            merged = Image.alpha_composite(merged, image)

    layer_info = struct.pack(">H", (1 << 16) - len(records)) + b"".join(records) + b"".join(channel_blobs)
    layer_info += b"\x00" * ((-len(layer_info)) % 4)
    section = struct.pack(">I", len(layer_info)) + layer_info + struct.pack(">I", 0)
    section += b"\x00" * ((-len(section)) % 4)

    header = b"8BPS" + struct.pack(">H", 1) + b"\x00" * 6 + struct.pack(">HIIHH", 4, height, width, 8, 3)
    data = header + struct.pack(">I", 0) + struct.pack(">I", 0)
    data += struct.pack(">I", len(section)) + section
    data += struct.pack(">H", 0) + b"".join(plane.tobytes() for plane in merged.split()[0:4])
    Path(dst).write_bytes(data)
    return {"bytes": len(data), "layers": kinds, "width": width, "height": height}
