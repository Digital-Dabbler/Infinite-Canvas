"""RunningHub GIF 尺寸换算契约（GPT Image 2.6 官方规则）。

官方文档：GIF 的 size 是「单帧尺寸」，所有帧共用 8,294,400 像素预算，
单边 ≤ 3840；1024x1024 等静图预设不能用于 GIF；方形单帧上限按帧数递减：
2–9 帧 960×960，10/11/12 帧 896/864/816，13–16 帧 720×720。
这里锁定「按帧数查表 + 按比例换算」的实现，避免再回到静图换算触发 1007。
"""
import re
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
import main

SOURCE = (ROOT / "main.py").read_text(encoding="utf-8")

SIZE_FIELD = {
    "fieldKey": "size",
    "type": "STRING",
    "defaultValue": "auto",
    "maxLength": 32,
    "description": (
        "输出尺寸。使用 auto，或 1024x1024、1536x1024、1024x1536 这类尺寸。"
        "自定义尺寸格式为宽x高，宽和高都是 16 的倍数，宽高比在 1:3 到 3:1 之间。"
        "单边不超过 3840，总像素在 655360 到 8294400 之间；高于 2560x1440 为实验尺寸。不传按 auto。"
    ),
}

SQUARE_CAPS = {2: 960, 8: 960, 9: 960, 10: 896, 11: 864, 12: 816, 13: 720, 14: 720, 15: 720, 16: 720}


def parse_size(text):
    match = re.fullmatch(r"(\d+)x(\d+)", str(text))
    if not match:
        raise AssertionError(f"不是合法尺寸: {text}")
    return int(match.group(1)), int(match.group(2))


class GifFrameCapTests(unittest.TestCase):
    def test_square_caps_follow_official_table(self):
        for frames, cap in SQUARE_CAPS.items():
            with self.subTest(frames=frames):
                self.assertEqual(main.runninghub_gif_frame_cap(frames), cap)

    def test_missing_or_out_of_range_frames_fall_back(self):
        self.assertEqual(main.runninghub_gif_frame_cap(None), 960, "缺省按官方默认 9 帧")
        self.assertEqual(main.runninghub_gif_frame_cap(""), 960)
        self.assertEqual(main.runninghub_gif_frame_cap(1), 960, "低于 2 帧夹到 2 帧")
        self.assertEqual(main.runninghub_gif_frame_cap(99), 720, "超过 16 帧夹到 16 帧")


class GifSizeTests(unittest.TestCase):
    def _size(self, ratio, frames):
        return main.runninghub_gif_size_for_request(SIZE_FIELD, ratio, frames)

    def test_adaptive_ratio_returns_auto(self):
        for ratio in ("", "auto", "adaptive", "source"):
            with self.subTest(ratio=ratio):
                self.assertEqual(self._size(ratio, 8), "auto")

    def test_square_sizes_match_table(self):
        for frames, cap in SQUARE_CAPS.items():
            with self.subTest(frames=frames):
                self.assertEqual(self._size("1:1", frames), f"{cap}x{cap}")

    def test_wide_and_tall_keep_area_budget(self):
        self.assertEqual(self._size("16:9", 8), "1280x720")
        self.assertEqual(self._size("9:16", 8), "720x1280")
        for ratio in ("3:2", "2:3", "4:3", "3:4"):
            with self.subTest(ratio=ratio):
                width, height = parse_size(self._size(ratio, 8))
                self.assertLessEqual(width * height, 960 * 960)

    def test_every_combo_respects_official_invariants(self):
        ratios = ("1:1", "3:2", "2:3", "4:3", "3:4", "16:9", "9:16")
        for ratio in ratios:
            for frames in range(2, 17):
                with self.subTest(ratio=ratio, frames=frames):
                    width, height = parse_size(self._size(ratio, frames))
                    self.assertEqual(width % 16, 0, "宽须为 16 的倍数")
                    self.assertEqual(height % 16, 0, "高须为 16 的倍数")
                    self.assertLessEqual(max(width, height), 3840, "单边不超过 3840")
                    self.assertLessEqual(width * height * frames, main.RUNNINGHUB_GIF_TOTAL_PIXELS)
                    self.assertGreaterEqual(width / height, 1 / 3)
                    self.assertLessEqual(width / height, 3)
                    self.assertNotIn((width, height), [(1024, 1024), (1536, 1024), (1024, 1536)])

    def test_field_separator_and_step_are_respected(self):
        field = dict(
            SIZE_FIELD,
            description="输出尺寸，例如 1024*1024。宽和高都是 16 的倍数，宽高比在 1:3 到 3:1 之间。单边不超过 3840。",
        )
        self.assertEqual(
            main.runninghub_gif_size_for_request(field, "1:1", 16),
            "720*720",
        )


class GifErrorTranslationTests(unittest.TestCase):
    MESSAGE = (
        "The requested GIF size/frame_count combination exceeds the supported dimensions "
        "or pixel budget. Reduce the frame size or choose a supported combination, then retry."
    )

    def test_official_message_is_translated(self):
        detail = main.runninghub_gif_size_error_detail(self.MESSAGE)
        self.assertIn("GIF", detail)
        self.assertIn("帧数", detail)
        self.assertIn("960", detail)

    def test_other_errors_are_left_alone(self):
        for message in ("", "field 'prompt' is required", "insufficient balance"):
            with self.subTest(message=message):
                self.assertEqual(main.runninghub_gif_size_error_detail(message), "")


class GifWiringTests(unittest.TestCase):
    def _function_body(self, name):
        start = SOURCE.index(f"async def {name}") if f"async def {name}" in SOURCE else SOURCE.index(f"def {name}")
        end = SOURCE.find("\nasync def ", start + 10)
        alt = SOURCE.find("\ndef ", start + 10)
        candidates = [value for value in (end, alt) if value != -1]
        return SOURCE[start:min(candidates) if candidates else len(SOURCE)]

    def test_generation_path_recomputes_size_for_gif(self):
        body = self._function_body("generate_runninghub_provider_image")
        self.assertIn("runninghub_gif_size_for_request", body)
        self.assertIn('"outputformat"', body)

    def test_task_waiters_translate_gif_budget_errors(self):
        for name in ("wait_for_runninghub_image_task", "wait_for_runninghub_openapi_task"):
            with self.subTest(waiter=name):
                body = self._function_body(name)
                self.assertIn("runninghub_gif_size_error_detail", body)


if __name__ == "__main__":
    unittest.main()
