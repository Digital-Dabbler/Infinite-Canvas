"""提示词字数提示的摆放契约。

字数只是提示、不是控件：用户反馈它挤占运行那一排，要求挪走。
约定把它挂进提示词框左下角（上游提示词接管时挂预览框），不再进 composer-actions；
出现时输入框底部让出一行高度，接近上限转黄、超出转红、无上限隐藏。

摆放与隐藏逻辑把真实函数从 smart-canvas.js 切出来用 node 跑行为断言，
样式与「不再插运行排」用源码断言兜底。
"""

import json
import os
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SCRIPT = ROOT / "static" / "js" / "smart-canvas.js"
CSS = ROOT / "static" / "css" / "smart-canvas.css"


def _normalized_source():
    return SCRIPT.read_text(encoding="utf-8").replace("\r\n", "\n")


def _extract_function(name):
    source = _normalized_source()
    anchor = source.index("function " + name)
    depth = 0
    for index in range(anchor, len(source)):
        char = source[index]
        if char == "{":
            depth += 1
        elif char == "}":
            depth -= 1
            if depth == 0:
                return source[anchor:index + 1]
    raise AssertionError("没能切出 " + name)


PRELUDE = """
class El {
  constructor(tag, id){
    this.tagName = tag; this.id = id || ''; this.className = '';
    this.children = []; this.parentElement = null;
    this.hidden = false; this.textContent = ''; this.title = '';
    const s = new Set();
    this.classList = {
      contains: c => s.has(c),
      add: (...cs) => cs.forEach(c => s.add(c)),
      remove: (...cs) => cs.forEach(c => s.delete(c)),
      toggle: (c, f) => { const on = f === undefined ? !s.has(c) : !!f; if(on) s.add(c); else s.delete(c); return on; },
    };
  }
  appendChild(c){
    if(c.parentElement) c.parentElement.children = c.parentElement.children.filter(x => x !== c);
    c.parentElement = this; this.children.push(c); return c;
  }
  setAttribute(k, v){ this['attr_' + k] = v; }
  removeAttribute(k){ delete this['attr_' + k]; }
}
const created = [];
const registry = new Map();
function reg(el){ registry.set(el.id, el); return el; }
const card = reg(new El('div', 'composerCard')); card.className = 'composer-card';
const promptRow = reg(new El('div', '')); promptRow.className = 'prompt-row';
const preview = reg(new El('div', 'inputPromptPreview'));
const actions = reg(new El('div', 'composerActions')); actions.className = 'composer-actions';
card.appendChild(promptRow); card.appendChild(preview); card.appendChild(actions);
const document = {
  getElementById: id => registry.get(id) || created.find(e => e.id === id) || null,
  createElement: tag => { const el = new El(tag); created.push(el); return el; },
};
let composer = { querySelector: sel =>
  sel === '.composer-card' ? card :
  sel === '.prompt-row' ? promptRow :
  sel === '.composer-actions' ? actions : null };
const I18N = {
  'smart.promptLengthHint': '{used} / {limit} 字',
  'smart.promptLengthOver': '超出 {over} 字',
  'smart.promptLengthTitle': '按实际发送的提示词统计',
};
function tr(key){ return I18N[key] || key; }
let __limit = 0, __used = 0;
function composerPromptLimit(){ return __limit; }
function composerComposedPromptText(){ return 'x'.repeat(__used); }
"""


class ComposerPromptLengthPlacementTests(unittest.TestCase):
    def _run(self):
        node = shutil.which("node")
        if not node:
            self.skipTest("找不到 node，跳过行为断言")
        harness = PRELUDE + _extract_function("composerPromptLimitElement") + "\n" \
            + _extract_function("updatePromptLengthHint") + "\n" + """
const steps = [];
function snap(label){
  const el = document.getElementById('composerPromptLength');
  steps.push({
    label,
    host: el && el.parentElement ? (el.parentElement.id || el.parentElement.className) : null,
    hidden: el ? el.hidden : null,
    text: el ? el.textContent : null,
    warn: el ? el.classList.contains('warn') : null,
    over: el ? el.classList.contains('over') : null,
    cardHas: card.classList.contains('has-prompt-length'),
  });
}
__limit = 32000; __used = 788; updatePromptLengthHint(); snap('normal');
card.classList.add('has-upstream-prompt'); updatePromptLengthHint(); snap('upstream');
card.classList.remove('has-upstream-prompt'); updatePromptLengthHint(); snap('back');
__limit = 100; __used = 150; updatePromptLengthHint(); snap('over');
__used = 90; updatePromptLengthHint(); snap('warn');
__limit = 0; updatePromptLengthHint(); snap('nolimit');
composer = { querySelector: () => null };
const nullRet = composerPromptLimitElement();
const zeroRet = updatePromptLengthHint();
snap('nohost');
console.log(JSON.stringify({ steps, nullRet, zeroRet }));
"""
        with tempfile.TemporaryDirectory() as tmp:
            script = Path(tmp) / "prompt-length-placement.js"
            script.write_text(harness, encoding="utf-8")
            result = subprocess.run(
                [node, str(script)],
                capture_output=True,
                text=True,
                encoding="utf-8",
                env=dict(os.environ),
            )
        self.assertEqual(0, result.returncode, result.stderr)
        return json.loads(result.stdout)

    def test_counter_lives_in_prompt_box_not_action_row(self):
        got = self._run()
        normal = got["steps"][0]
        self.assertEqual("prompt-row", normal["host"], "字数应挂在提示词框内，而不是运行排")
        self.assertFalse(normal["hidden"])
        self.assertEqual("788 / 32000 字", normal["text"])
        self.assertTrue(normal["cardHas"], "出现时输入框底部要让出一行高度")

    def test_upstream_prompt_mode_moves_counter_to_preview(self):
        steps = {row["label"]: row for row in self._run()["steps"]}
        self.assertEqual("inputPromptPreview", steps["upstream"]["host"],
                         "提示词框被上游接管隐藏时，字数改挂预览框")
        self.assertEqual("prompt-row", steps["back"]["host"], "切回普通模式要挂回提示词框")
        self.assertFalse(steps["upstream"]["hidden"])

    def test_warn_over_and_hidden_states(self):
        steps = {row["label"]: row for row in self._run()["steps"]}
        self.assertTrue(steps["over"]["over"])
        self.assertIn("超出 50 字", steps["over"]["text"])
        self.assertTrue(steps["warn"]["warn"])
        self.assertFalse(steps["warn"]["over"])
        self.assertTrue(steps["nolimit"]["hidden"], "模型没声明上限时不显示字数")
        self.assertFalse(steps["nolimit"]["cardHas"], "隐藏时收回底部留白")

    def test_missing_host_is_safe(self):
        got = self._run()
        self.assertIsNone(got["nullRet"])
        self.assertEqual(0, got["zeroRet"])


class ComposerPromptLengthSourceTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.source = _normalized_source()
        cls.css = CSS.read_text(encoding="utf-8").replace("\r\n", "\n")

    def test_counter_is_no_longer_inserted_into_action_row(self):
        self.assertNotIn("actions.insertBefore(el, anchorEl)", self.source)
        self.assertIn("composer?.querySelector('.prompt-row')", self.source)

    def test_counter_is_absolute_corner_hint_not_pill_button(self):
        line = next(line for line in self.css.splitlines()
                    if line.startswith(".composer-prompt-length {"))
        self.assertIn("position:absolute", line)
        self.assertIn("left:12px", line)
        self.assertIn("bottom:6px", line)
        self.assertNotIn("border-radius:999px", line, "不再是运行排里的药丸控件")

    def test_prompt_input_reserves_bottom_line_for_counter(self):
        self.assertIn(
            ".composer-card.has-prompt-length .prompt-row .prompt-input { padding-bottom:22px; }",
            self.css,
        )


if __name__ == "__main__":
    unittest.main()
