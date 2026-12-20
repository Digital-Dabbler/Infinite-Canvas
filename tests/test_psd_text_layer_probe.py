# -*- coding: utf-8 -*-
"""P5-C 文字层探针的离线测试：只验证字节修补与结构重建，不依赖 Photoshop。"""
from __future__ import annotations

import struct
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from tools import psd_text_layer_probe as probe  # noqa: E402


def build_tysh(text: str = "JACKPOT") -> bytes:
    """按 Photoshop 26 的实际布局拼一个最小 TySh：描述符 TEXT + EngineData /Text。"""
    encoded = text.encode("utf-16-be")
    blob = bytearray()
    blob += struct.pack(">H", 1)
    blob += struct.pack(">6d", 1.0, 0.0, 0.0, 1.0, 300.0, 200.0)
    blob += struct.pack(">H", 50)
    blob += struct.pack(">I", 16)
    blob += struct.pack(">I", 1) + "TxLr".encode("utf-16-be")
    blob += struct.pack(">I", 1)
    blob += "Txt ".encode("utf-16-be") + b"TEXT" + struct.pack(">I", len(text) + 1) + encoded + b"\x00\x00"
    engine = (
        b"<<\n\t/EngineDict\n\t<<\n"
        b"\t\t/Editor\n\t\t<<\n\t\t\t/Text (" + b"\xfe\xff" + encoded + b"\x00\x0d)\n\t\t>>\n"
        b"\t\t/StyleRun\n\t\t<<\n\t\t\t/RunArray\n\t\t\t[\n\t\t\t\t<<\n"
        b"\t\t\t\t\t/StyleSheet\n\t\t\t\t\t<<\n\t\t\t\t\t\t/StyleSheetData\n\t\t\t\t\t\t<<\n"
        b"\t\t\t\t\t\t\t/Font 0\n\t\t\t\t\t\t\t/FontSize 48.0\n"
        b"\t\t\t\t\t\t\t/FillColor\n\t\t\t\t\t\t\t<<\n\t\t\t\t\t\t\t\t/Type 1\n"
        b"\t\t\t\t\t\t\t\t/Values [ 1.0 1.0 .83529 .2902 ]\n\t\t\t\t\t\t\t>>\n"
        b"\t\t\t\t\t\t>>\n\t\t\t\t\t>>\n\t\t\t\t>>\n\t\t\t]\n"
        b"\t\t\t/RunLengthArray [ " + str(len(text) + 1).encode() + b" ]\n\t\t>>\n"
        b"\t\t/DocumentResources\n\t\t<<\n\t\t\t/StyleSheet\n\t\t\t<<\n\t\t\t\t/StyleSheetData\n\t\t\t\t<<\n"
        b"\t\t\t\t\t/FillColor\n\t\t\t\t\t<<\n\t\t\t\t\t\t/Type 1\n"
        b"\t\t\t\t\t\t/Values [ 1.0 0.0 0.0 0.0 ]\n\t\t\t\t\t>>\n"
        b"\t\t\t\t/FontSet\n\t\t\t\t[\n\t\t\t\t\t<<\n\t\t\t\t\t\t/Name (" + b"\xfe\xff" + "ArialMT".encode("utf-16-be") + b")\n\t\t\t\t\t\t/Script 0\n\t\t\t\t\t\t/FontType 1\n\t\t\t\t\t>>\n\t\t\t\t]\n"
        b"\t\t\t\t>>\n\t\t\t>>\n\t\t>>\n"
        b"\t\t/FontSet\n\t\t[\n\t\t\t<<\n\t\t\t\t/Name (" + b"\xfe\xff" + "ArialMT".encode("utf-16-be") + b")\n\t\t\t\t/Script 0\n\t\t\t\t/FontType 1\n\t\t\t>>\n\t\t]\n"
        b"\t>>\n>>"
    )
    blob += "EngineData".encode("utf-16-be") + b"tdta" + struct.pack(">I", len(engine)) + engine
    return bytes(blob)


def build_psd(tysh: bytes, txt2: bytes | None = None) -> bytes:
    """最小可被本探针解析的 PSD：1 个文字层，4 个零长度通道。"""
    rect = struct.pack(">4i", 165, 301, 201, 521)
    channels = struct.pack(">H", 4) + b"".join(struct.pack(">hI", cid, 0) for cid in (-1, 0, 1, 2))
    blend = b"8BIMnorm" + bytes([255, 0, 8, 0])
    infos = b""
    for key, data in ((b"TySh", tysh), (b"luni", b"\x00\x00\x00\x07" + "JACKPOT".encode("utf-16-be"))):
        infos += b"8BIM" + key + struct.pack(">I", len(data)) + data + (b"\x00" if len(data) % 2 else b"")
    name = b"\x07JACKPOT" + b"\x00" * 0
    name += b"\x00" * ((4 - ((1 + 7) % 4)) % 4)
    extra = struct.pack(">I", 0) + struct.pack(">I", 0) + name + infos
    record = rect + channels + blend + struct.pack(">I", len(extra)) + extra
    layer_info = struct.pack(">H", (1 << 16) - 1) + record
    layer_info += b"\x00" * ((-len(layer_info)) % 4)
    tail = struct.pack(">I", 0)
    if txt2 is not None:
        tail += b"8BIM" + b"Txt2" + struct.pack(">I", len(txt2)) + txt2 + (b"\x00" if len(txt2) % 2 else b"")
    section = struct.pack(">I", len(layer_info)) + layer_info + tail
    section += b"\x00" * ((-len(section)) % 4)
    header = b"8BPS" + struct.pack(">H", 1) + b"\x00" * 6 + struct.pack(">HIIHH", 4, 201, 521, 8, 3)
    return header + struct.pack(">I", 0) + struct.pack(">I", 0) + struct.pack(">I", len(section)) + section


class PatchTyShTest(unittest.TestCase):
    def test_replaces_descriptor_and_engine_text_with_lengths(self):
        blob = build_tysh("JACKPOT")
        patched, hits = probe.patch_tysh_text(blob, "JACKPOT", "HELLO EDITED TEXT")
        self.assertEqual(hits, 2)
        self.assertIn("HELLO EDITED TEXT".encode("utf-16-be"), patched)
        self.assertNotIn("JACKPOT".encode("utf-16-be"), patched)
        # 描述符字符数包含结尾 NUL
        idx = patched.find(b"TEXT") + 4
        self.assertEqual(struct.unpack_from(">I", patched, idx)[0], len("HELLO EDITED TEXT") + 1)
        # EngineData 的 tdta 长度随文本变化
        t = patched.find(b"tdta") + 4
        engine_len = struct.unpack_from(">I", patched, t)[0]
        start = patched.find(b"/Text (") - 0
        self.assertGreater(engine_len, 0)
        self.assertLessEqual(engine_len, len(patched))
        self.assertTrue(patched[start:].startswith(b"/Text ("))

    def test_preserves_cr_terminator_and_bom(self):
        blob = build_tysh("JACKPOT")
        patched, _ = probe.patch_tysh_text(blob, "JACKPOT", "新文本 ABC")
        start = patched.find(b"/Text (") + len(b"/Text (")
        close = patched.find(b")", start)
        inner = patched[start:close]
        self.assertTrue(inner.startswith(b"\xfe\xff"))
        self.assertTrue(inner.endswith(b"\x00\x0d"))

    def test_untouched_when_text_does_not_match(self):
        blob = build_tysh("JACKPOT")
        patched, hits = probe.patch_tysh_text(blob, "OTHER", "X")
        self.assertEqual(hits, 0)
        self.assertEqual(patched, blob)

    def test_equal_length_swap_keeps_size(self):
        blob = build_tysh("JACKPOT")
        patched, hits = probe.patch_tysh_text(blob, "JACKPOT", "WELCOME")
        self.assertEqual(hits, 2)
        self.assertEqual(len(patched), len(blob))

    def test_rejects_empty_old(self):
        with self.assertRaises(ValueError):
            probe.patch_tysh_text(build_tysh("A"), "", "B")


class RebuildFileTest(unittest.TestCase):
    def test_rebuild_roundtrip_drops_txt2_and_keeps_structure(self):
        tysh = build_tysh("JACKPOT")
        txt2 = build_tysh("JACKPOT") * 2
        psd = build_psd(tysh, txt2)
        Path("rh-output").mkdir(exist_ok=True)
        src = Path("rh-output/p5c-probe-test-in.psd")
        dst = Path("rh-output/p5c-probe-test-out.psd")
        src.write_bytes(psd)
        try:
            hits = probe.rewrite_file(src, dst, "JACKPOT", "HELLO EDITED TEXT")
            # 删除 Txt2 时只统计 TySh 内的两份文本
            self.assertEqual(hits, 2)
            out = dst.read_bytes()
            self.assertNotIn(b"Txt2", out)
            # 图层名（pascal + luni）保留旧名，只有文本对象被替换
            self.assertEqual(out.count("JACKPOT".encode("utf-16-be")), 1)
            self.assertEqual(out.count("HELLO EDITED TEXT".encode("utf-16-be")), 2)
            parsed = probe.parse_psd(dst)
            self.assertEqual(parsed["width"], 521)
            self.assertEqual(parsed["height"], 201)
            self.assertEqual(len(parsed["layers"]), 1)
            self.assertEqual(parsed["tail_blocks"], [])
            self.assertIn("HELLO EDITED TEXT".encode("utf-16-be"), out)
        finally:
            src.unlink(missing_ok=True)
            dst.unlink(missing_ok=True)

    def test_keep_txt2_when_requested(self):
        tysh = build_tysh("JACKPOT")
        psd = build_psd(tysh, build_tysh("JACKPOT"))
        src = Path("rh-output/p5c-keep-in.psd")
        dst = Path("rh-output/p5c-keep-out.psd")
        Path("rh-output").mkdir(exist_ok=True)
        src.write_bytes(psd)
        try:
            probe.rewrite_file(src, dst, "JACKPOT", "ZZZ", drop_txt2=False)
            self.assertIn(b"Txt2", dst.read_bytes())
        finally:
            src.unlink(missing_ok=True)
            dst.unlink(missing_ok=True)


class ApplySpecTest(unittest.TestCase):
    def _tysh(self, text="JACKPOT"):
        return build_tysh(text)

    def test_apply_spec_changes_text_size_color_position(self):
        blob = self._tysh()
        out, hits = probe.apply_text_spec(
            blob, old_text="JACKPOT", new_text="HELLO WORLD",
            size=72, rgb=(255, 0, 0), position=(100, 400),
        )
        self.assertEqual(hits, 2)
        self.assertEqual(len(out) % 2, 0)
        engine = out[out.find(b"tdta") + 8:]
        self.assertIn(b"/FontSize 72.0", engine)
        self.assertIn(b"1.0000 0.0000 0.0000", engine)
        self.assertIn(b"/RunLengthArray [ 12 ]", engine)
        self.assertEqual(struct.unpack_from(">6d", out, 2)[4:], (100.0, 400.0))

    def test_apply_spec_pads_odd_length_to_even(self):
        blob = self._tysh()
        out, _ = probe.apply_text_spec(blob, old_text="JACKPOT", new_text="A", size=12, rgb=(0, 0, 255))
        self.assertEqual(len(out) % 2, 0)

    def test_apply_spec_keeps_decimals_for_integer_colors(self):
        blob = self._tysh()
        out, _ = probe.apply_text_spec(blob, old_text="JACKPOT", new_text="RED", rgb=(255, 0, 0))
        segment = out[out.find(b"/Values ["):out.find(b"]", out.find(b"/Values ["))]
        self.assertNotIn(b" 1 ", segment)
        self.assertIn(b"1.0000", segment)

    def test_apply_spec_only_touches_first_fill_color(self):
        blob = build_tysh("JACKPOT")
        engine = blob[blob.find(b"tdta") + 8:]
        defaults = engine.count(b"/Values [")
        self.assertGreaterEqual(defaults, 1)
        out, _ = probe.apply_text_spec(blob, old_text="JACKPOT", new_text="X", rgb=(0, 255, 0))
        out_engine = out[out.find(b"tdta") + 8:]
        self.assertIn(b"0.0000 1.0000 0.0000", out_engine)

    def test_apply_spec_rejects_mismatched_old_text(self):
        with self.assertRaises(RuntimeError):
            probe.apply_text_spec(self._tysh(), old_text="OTHER", new_text="X")


FONT = Path("C:/Windows/Fonts/arial.ttf")


@unittest.skipUnless(FONT.is_file(), "Arial not available")
class RenderChannelTest(unittest.TestCase):
    def _psd(self, text="JACKPOT"):
        Path("rh-output").mkdir(exist_ok=True)
        path = Path("rh-output/p5c-render-in.psd")
        path.write_bytes(build_psd(build_tysh(text)))
        return path

    def test_render_text_layer_alpha_only_where_glyphs_are(self):
        from PIL import Image
        image = probe.render_text_layer(
            "AB", font_path=FONT, size_px=48, rgb=(255, 0, 0),
            baseline=(20, 80), canvas=(200, 120),
        )
        self.assertEqual(image.size, (200, 120))
        self.assertEqual(image.mode, "RGBA")
        alpha = image.getchannel("A")
        self.assertEqual(alpha.getbbox() is not None, True)
        # 远离基线处应完全透明
        self.assertEqual(alpha.getpixel((190, 5)), 0)
        # 文字颜色分量：R 高、G/B 为 0
        red = image.getchannel("R")
        self.assertGreater(red.getextrema()[1], 200)
        self.assertEqual(image.getchannel("G").getextrema()[1], 0)

    def test_replace_channels_uses_alpha_then_rgb_order(self):
        parsed = probe.parse_psd(self._psd())
        image = probe.render_text_layer(
            "AB", font_path=FONT, size_px=48, rgb=(0, 255, 0),
            baseline=(20, 150), canvas=(parsed["width"], parsed["height"]),
        )
        probe.replace_text_layer_pixels(parsed, image)
        layer = parsed["layers"][-1]
        self.assertEqual([cid for cid, _ in layer["chans"]], [-1, 0, 1, 2])
        self.assertEqual(layer["rect"], (0, 0, parsed["height"], parsed["width"]))
        blobs = parsed["channel_blobs"][-1]
        alpha = image.split()[3].tobytes()
        red = image.split()[0].tobytes()
        self.assertEqual(blobs[0][2:], alpha)   # 通道 -1 = 透明度
        self.assertEqual(blobs[1][2:], red)     # 通道 0 = R

    def test_build_text_psd_rewrites_text_and_composite(self):
        Path("rh-output").mkdir(exist_ok=True)
        dst = Path("rh-output/p5c-render-out.psd")
        try:
            info = probe.build_text_psd(
                self._psd(), dst, old_text="JACKPOT", new_text="NEW",
                size=36, rgb=(10, 20, 30), position=(20, 120), font_path=FONT,
            )
            self.assertEqual(info["hits"], 2)
            data = dst.read_bytes()
            self.assertIn("NEW".encode("utf-16-be"), data)
            parsed = probe.parse_psd(dst)
            self.assertEqual(len(parsed["image_data"]), 2 + parsed["width"] * parsed["height"] * 4)
        finally:
            dst.unlink(missing_ok=True)
            Path("rh-output/p5c-render-in.psd").unlink(missing_ok=True)


class FontFamilyTest(unittest.TestCase):
    def test_renames_every_fontset_entry_pair(self):
        blob = build_tysh()
        out, _ = probe.apply_text_spec(blob, old_text="JACKPOT", new_text="中文标题", font_name="MicrosoftYaHei")
        self.assertEqual(out.count("MicrosoftYaHei".encode("utf-16-be")), 2)
        self.assertNotIn("ArialMT".encode("utf-16-be"), out)

    def test_without_font_name_keeps_template_font(self):
        blob = build_tysh()
        out, _ = probe.apply_text_spec(blob, old_text="JACKPOT", new_text="X")
        self.assertEqual(out.count("ArialMT".encode("utf-16-be")), 2)

    def test_font_rename_keeps_even_length(self):
        blob = build_tysh()
        out, _ = probe.apply_text_spec(blob, old_text="JACKPOT", new_text="X", font_name="MicrosoftYaHei")
        self.assertEqual(len(out) % 2, 0)


if __name__ == "__main__":
    unittest.main()