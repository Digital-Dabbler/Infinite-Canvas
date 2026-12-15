"""提示词优化双分支（带/不带参考图）与固定模型的接线断言。

用户拍板：优化固定走 RunningHub 的 deepseek/deepseek-v4.1-flash；
带参考图时全量送图（与生成同一份清单，画布上限 20），后端看图上限同数；
失败明确报错，不偷偷降级或丢图。
"""
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
JS = (ROOT / "static" / "js" / "smart-canvas.js").read_text(encoding="utf-8")
MAIN = (ROOT / "main.py").read_text(encoding="utf-8")
I18N = (ROOT / "static" / "js" / "i18n" / "smart-canvas.js").read_text(encoding="utf-8")


def function_body(source, name):
    start = source.index(f"function {name}")
    end = source.find("\nfunction ", start + 10)
    return source[start:end if end != -1 else len(source)]


def async_function_body(source, name):
    start = source.index(f"async function {name}")
    end = source.find("\nfunction ", start + 10)
    end_async = source.find("\nasync function ", start + 10)
    if end_async != -1 and (end == -1 or end_async < end):
        end = end_async
    return source[start:end if end != -1 else len(source)]


class PromptOptimizeModesTests(unittest.TestCase):
    def test_model_is_pinned_to_runninghub_deepseek(self):
        self.assertIn("const PROMPT_OPTIMIZE_PROVIDER_ID = 'runninghub';", JS)
        self.assertIn("const PROMPT_OPTIMIZE_MODEL = 'deepseek/deepseek-v4.1-flash';", JS)
        body = async_function_body(JS, "optimizeComposerPrompt")
        self.assertIn('chatModels.includes(PROMPT_OPTIMIZE_MODEL)', body)
        self.assertIn("tr('smart.promptOptimizeNoChat')", body)
        self.assertIn("trf('smart.promptOptimizeModelMissing'", body)

    def test_refs_come_from_generation_list_without_truncation(self):
        body = async_function_body(JS, "optimizeComposerPrompt")
        self.assertIn('imageRefsOnly(defaultReferenceImagesFor(node))', body)
        self.assertIn('images:refUrls', body)
        self.assertIn('const withRefs = refUrls.length > 0;', body)
        self.assertNotIn('slice(0, 8)', body)

    def test_two_system_prompts_and_branch_timeout(self):
        self.assertIn('const PROMPT_OPTIMIZE_WITH_REFS_SYSTEM_PROMPT', JS)
        refs_prompt = JS[JS.index('const PROMPT_OPTIMIZE_WITH_REFS_SYSTEM_PROMPT'):JS.index("let promptOptimizeRunning")]
        self.assertIn('参考图', refs_prompt)
        self.assertIn('冲突', refs_prompt)
        body = async_function_body(JS, "optimizeComposerPrompt")
        self.assertIn('withRefs ? PROMPT_OPTIMIZE_WITH_REFS_SYSTEM_PROMPT : PROMPT_OPTIMIZE_SYSTEM_PROMPT', body)
        self.assertIn('withRefs ? 120000 : 60000', body)

    def test_success_and_failure_copy_localized(self):
        body = async_function_body(JS, "optimizeComposerPrompt")
        self.assertIn("trf('smart.promptOptimizedWithRefs', {count:refUrls.length})", body)
        self.assertIn("tr('smart.promptOptimized')", body)
        self.assertIn("tr('smart.promptOptimizeWithRefsFailHint')", body)
        for key in (
            'smart.promptOptimized',
            'smart.promptOptimizedWithRefs',
            'smart.promptOptimizeNoChat',
            'smart.promptOptimizeModelMissing',
            'smart.promptOptimizeWithRefsFailHint',
        ):
            with self.subTest(key=key):
                self.assertIn(f'"{key}"', I18N)

    def test_backend_image_cap_matches_canvas_reference_ceiling(self):
        self.assertIn('CANVAS_LLM_MAX_IMAGES = 20', MAIN)
        self.assertIn('image_inputs[:CANVAS_LLM_MAX_IMAGES]', MAIN)
        start = MAIN.index('@app.post("/api/canvas-llm")')
        end = MAIN.index('\n@app.', start + 10)
        self.assertNotIn('[:8]', MAIN[start:end])


if __name__ == '__main__':
    unittest.main()
