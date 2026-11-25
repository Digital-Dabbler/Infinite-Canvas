"""画布导入：`GET /api/canvases/{id}` 的 JSON 与工作台 `.zip` 导出包都必须能导回成一张新画布。

导出的两种形态都属于“用户资产”，导入必须做到：永远新建画布（绝不覆盖）、重建身份
与运行态、落点到当前项目并在项目不存在时回落默认项目。`.zip` 常常来自另一台部署，
所以包内资源必须真正搬进本站并把引用改写成站内地址，而不是继续指向导出端的服务器。
"""

import asyncio
import io
import json
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from fastapi import HTTPException

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import main

ROOT = Path(__file__).resolve().parents[1]
CANVAS_LIST_JS = (ROOT / "static" / "js" / "canvas-list.js").read_text(encoding="utf-8")
CANVAS_LIST_HTML = (ROOT / "static" / "canvas-list.html").read_text(encoding="utf-8")


def snapshot(**overrides):
    value = {
        "id": "source-canvas",
        "kind": "smart",
        "title": "源画布",
        "icon": "sparkles",
        "owner_user_id": "someone-else",
        "editor_user_ids": ["someone-else", "another"],
        "ownership_state": "claimed",
        "sharing_version": 7,
        "operation_log": [{"kind": "node_fields"}],
        "deleted_node_ids": ["old-node"],
        "sync_revision": 42,
        "pinned": True,
        "color": "red",
        "board_x": 10,
        "board_y": 20,
        "project": "proj-other",
        "cover_url": "/output/source.png",
        "logs": [{"role": "user"}],
        "conversations": [{"id": "conv-1"}],
        "viewport": {"x": 12, "y": 34, "scale": 0.8},
        "nodes": [
            {"id": "node-a", "type": "smart-prompt", "x": 0, "y": 0, "running": True, "pending": {"task": 1}},
            {"id": "node-b", "type": "smart-image-generation", "x": 200, "y": 0,
             "inputNodeIds": ["node-a"], "sourceNodeId": "node-a"},
        ],
        "connections": [{"from": "node-a", "to": "node-b"}],
    }
    value.update(overrides)
    return value


class CanvasImportTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.data = self.root / "data"
        self.canvases = self.data / "canvases"
        self.assets = self.root / "assets"
        self.output = self.root / "output"
        for path in (self.canvases, self.assets, self.output):
            path.mkdir(parents=True, exist_ok=True)
        self.projects_path = self.data / "projects.json"
        self.user = {"id": "import-owner", "username": "importer", "role": "user"}
        self.request = SimpleNamespace(state=SimpleNamespace(), headers={})
        self.patches = [
            patch.object(main, "DATA_DIR", str(self.data)),
            patch.object(main, "CANVAS_DIR", str(self.canvases)),
            patch.object(main, "ASSETS_DIR", str(self.assets)),
            patch.object(main, "OUTPUT_DIR", str(self.output)),
            patch.object(main, "PROJECTS_PATH", str(self.projects_path)),
        ]
        for item in self.patches:
            item.start()

    def tearDown(self):
        for item in reversed(self.patches):
            item.stop()
        self.temp.cleanup()

    # --- helpers -----------------------------------------------------------

    def write_projects(self, projects):
        self.projects_path.write_text(json.dumps({"projects": projects}, ensure_ascii=False), encoding="utf-8")

    def default_projects(self):
        self.write_projects([
            {"id": "default", "name": "默认项目", "order": 0, "created_at": 1, "updated_at": 1},
            {"id": "proj-a", "name": "项目 A", "order": 1, "created_at": 1, "updated_at": 1},
        ])

    def stored_canvases(self):
        return {p.stem: json.loads(p.read_text(encoding="utf-8")) for p in self.canvases.glob("*.json")}

    async def run_import(self, data, filename="canvas.json", title="", project="proj-a", headers=None):
        file = SimpleNamespace(filename=filename, read=self._reader(data), close=self._closer())
        request = SimpleNamespace(state=SimpleNamespace(), headers=headers or {})
        with patch.object(main, "require_authenticated", return_value=self.user):
            return await main.import_canvas(request, file=file, title=title, project=project)

    async def run_import_chunked(self, data, filename="canvas.json", project="proj-a", chunk=8, headers=None):
        """按 HTTP 分块读取的真实形态喂数据（路由是边读边累加，不是一次 read() 全拿）。"""
        file = SimpleNamespace(filename=filename, read=self._chunked_reader(data, chunk), close=self._closer())
        request = SimpleNamespace(state=SimpleNamespace(), headers=headers or {})
        with patch.object(main, "require_authenticated", return_value=self.user):
            return await main.import_canvas(request, file=file, title="", project=project)

    @staticmethod
    def _reader(data):
        """按真实分块上传的读法：返回完数据后下一次读返回空字节表示结束。"""
        state = {"offset": 0}

        async def _read(size=-1):
            piece = data[state["offset"]:]
            if size is not None and size > 0:
                piece = piece[:size]
            state["offset"] += len(piece)
            return piece

        return _read

    @staticmethod
    def _chunked_reader(data, chunk):
        state = {"offset": 0, "reads": 0}

        async def _read(size=-1):
            state["reads"] += 1
            limit = chunk if size is None or size < 0 else min(int(size), chunk)
            piece = data[state["offset"]:state["offset"] + limit]
            state["offset"] += len(piece)
            return piece

        _read.reads = lambda: state["reads"]
        return _read

    @staticmethod
    def _closer():
        async def _close():
            return None
        return _close

    @staticmethod
    def json_bytes(payload):
        return json.dumps(payload, ensure_ascii=False).encode("utf-8")

    @staticmethod
    def zip_bytes(snapshot_payload, extra=None):
        buffer = io.BytesIO()
        with zipfile.ZipFile(buffer, "w") as archive:
            archive.writestr("canvas.json", json.dumps(snapshot_payload, ensure_ascii=False))
            archive.writestr("resources-manifest.json", json.dumps({"resources": []}))
            for name, payload in (extra or {}).items():
                archive.writestr(name, payload)
        return buffer.getvalue()

    # --- JSON import -------------------------------------------------------

    async def test_json_import_creates_an_independent_owned_canvas(self):
        self.default_projects()

        result = await self.run_import(self.json_bytes(snapshot()))

        canvas = result["canvas"]
        self.assertNotEqual(canvas["id"], "source-canvas")
        self.assertEqual(result["project_name"], "项目 A")
        self.assertEqual(canvas["project"], "proj-a")
        self.assertEqual(canvas["title"], "源画布")
        self.assertEqual(canvas["node_count"], 2)
        stored = self.stored_canvases()[canvas["id"]]
        self.assertEqual(stored["owner_user_id"], self.user["id"])
        self.assertEqual(stored["editor_user_ids"], [self.user["id"]])
        self.assertEqual(stored["ownership_state"], "claimed")
        self.assertEqual(stored["sharing_version"], 1)
        self.assertEqual(stored["operation_log"], [])
        self.assertEqual(stored["deleted_node_ids"], [])
        self.assertEqual(stored["sync_revision"], 0)
        # 会话与看板摆放状态不属于内容。
        self.assertNotIn("logs", stored)
        self.assertNotIn("conversations", stored)
        self.assertFalse(stored["pinned"])
        self.assertEqual(stored["color"], "")
        self.assertNotIn("board_x", stored)
        self.assertNotIn("deleted_at", stored)
        self.assertTrue(result["dropped_conversations"])

    async def test_import_rebuilds_node_ids_and_runtime_state(self):
        self.default_projects()

        result = await self.run_import(self.json_bytes(snapshot()))
        stored = self.stored_canvases()[result["canvas"]["id"]]

        ids = [node["id"] for node in stored["nodes"]]
        self.assertNotIn("node-a", ids)
        self.assertNotIn("node-b", ids)
        self.assertEqual(len(set(ids)), 2)
        self.assertEqual(stored["connections"][0], {"from": ids[0], "to": ids[1]})
        self.assertEqual(stored["nodes"][1]["inputNodeIds"], [ids[0]])
        self.assertEqual(stored["nodes"][1]["sourceNodeId"], ids[0])
        # 运行态不能跟着导入文件带进来。
        self.assertNotIn("running", stored["nodes"][0])
        self.assertNotIn("pending", stored["nodes"][0])

    async def test_import_keeps_the_source_canvas_untouched(self):
        self.default_projects()
        await self.run_import(self.json_bytes(snapshot()))

        self.assertNotIn("source-canvas", self.stored_canvases())
        self.assertEqual(len(self.stored_canvases()), 1)

    async def test_workbench_export_wrapper_is_accepted(self):
        """工作台把 GET /api/canvases/{id} 的响应整体另存为文件。"""
        self.default_projects()

        wrapped = {"canvas": snapshot(), "sharing": {"role": "owner"}, "boot_id": "abc"}
        result = await self.run_import(self.json_bytes(wrapped))

        self.assertEqual(result["canvas"]["title"], "源画布")
        self.assertEqual(result["canvas"]["node_count"], 2)

    async def test_title_argument_wins_over_the_file_title(self):
        self.default_projects()

        result = await self.run_import(self.json_bytes(snapshot()), title="  导入的标题  ")

        self.assertEqual(result["canvas"]["title"], "导入的标题")

    async def test_unknown_project_falls_back_to_default(self):
        self.default_projects()

        result = await self.run_import(self.json_bytes(snapshot()), project="proj-missing")

        self.assertEqual(result["canvas"]["project"], main.DEFAULT_PROJECT_ID)

    async def test_filename_becomes_the_title_when_nothing_else_is_set(self):
        self.default_projects()

        result = await self.run_import(self.json_bytes(snapshot(title="")), filename="001 副本.json")

        self.assertEqual(result["canvas"]["title"], "001 副本")

    # --- ZIP import --------------------------------------------------------

    async def test_zip_import_reads_canvas_json(self):
        self.default_projects()

        result = await self.run_import(self.zip_bytes(snapshot(title="打包画布")), filename="pkg.zip")

        self.assertEqual(result["canvas"]["title"], "打包画布")
        self.assertEqual(result["canvas"]["node_count"], 2)
        self.assertEqual(len(self.stored_canvases()), 1)

    async def test_zip_with_traversal_member_is_rejected(self):
        """``..`` 成员整体拒收；包里任何东西都不会被写到盘上。"""
        self.default_projects()

        with self.assertRaises(HTTPException) as caught:
            await self.run_import(
                self.zip_bytes(snapshot(), extra={"resources/a.png": b"png", "../escape.txt": b"x"}),
                filename="pkg.zip",
            )

        self.assertEqual(caught.exception.status_code, 400)
        self.assertEqual(self.stored_canvases(), {})
        files = [p.relative_to(self.root).as_posix() for p in self.root.rglob("*") if p.is_file()]
        self.assertFalse(any("escape" in name for name in files))
        self.assertEqual(list(self.assets.iterdir()), [])

    async def test_zip_resource_members_are_never_stored_under_their_own_path(self):
        """搬运后的文件名由内容决定，包内路径只用于匹配，绝不参与落盘路径。"""
        self.default_projects()

        await self.run_import(self.zip_bytes(snapshot(), extra={"resources/a.png": b"png"}), filename="pkg.zip")

        self.assertEqual((self.assets / "imports").parent, self.assets)
        moved = [p for p in (self.assets / "imports").iterdir()]
        self.assertEqual(len(moved), 1)
        self.assertRegex(moved[0].name, r"^[0-9a-f]{32}\.png$")

    async def test_unreferenced_resource_members_are_moved_but_leave_the_canvas_alone(self):
        """包里的文件都会搬进站内（导出包即备份），只有被引用的才改写画布。"""
        self.default_projects()

        result = await self.run_import(self.zip_bytes(snapshot(), extra={"resources/unused.png": b"png"}), filename="pkg.zip")

        self.assertEqual(result["resources_imported"], 1)
        self.assertEqual(len(list((self.assets / "imports").iterdir())), 1)

    async def test_zip_without_canvas_json_is_rejected(self):
        self.default_projects()
        buffer = io.BytesIO()
        with zipfile.ZipFile(buffer, "w") as archive:
            archive.writestr("resources/a.png", b"png")

        with self.assertRaises(HTTPException) as caught:
            await self.run_import(buffer.getvalue(), filename="pkg.zip")

        self.assertEqual(caught.exception.status_code, 400)
        self.assertIn("canvas.json", caught.exception.detail)
        self.assertEqual(self.stored_canvases(), {})

    async def test_corrupt_zip_is_rejected(self):
        self.default_projects()
        with self.assertRaises(HTTPException) as caught:
            await self.run_import(b"PK\x03\x04broken", filename="pkg.zip")
        self.assertEqual(caught.exception.status_code, 400)

    # --- portable resources -------------------------------------------------

    async def test_bundle_resources_are_moved_into_the_site(self):
        """来自另一台部署的导出包：资源必须真的搬过来，而不是继续指向旧服务器。"""
        self.default_projects()
        png = b"\x89PNG\r\n\x1a\nfirst"
        nodes = [{"id": "a", "type": "smart-image-generation", "images": [
            {"url": "https://old-host/output/keep.png"}]}]
        package = self.zip_bytes(
            {"canvas": snapshot(nodes=nodes), "resources": [
                {"url": "https://old-host/output/keep.png", "file": "resources/keep.png", "size": len(png)},
            ]},
            extra={"resources/keep.png": png},
        )

        result = await self.run_import(package, filename="pkg.zip")

        stored = self.stored_canvases()[result["canvas"]["id"]]
        url = stored["nodes"][0]["images"][0]["url"]
        self.assertTrue(url.startswith("/assets/imports/"), url)
        moved = self.assets / url[len("/assets/"):]
        self.assertTrue(moved.is_file())
        self.assertEqual(moved.read_bytes(), png)
        self.assertEqual(stored["import_resource_report"]["saved"], 1)
        # 包内清单不是素材，计数为丢弃；拖进来的可渲染文件全部搬走。
        self.assertEqual(stored["import_resource_report"]["skipped"], 1)
        self.assertEqual(result["resources_imported"], 1)
        # 画布里的站内地址必须真的解析得到，缺失统计才会是 0。
        self.assertEqual(result["resource_missing"], 0)
        self.assertTrue(main.canvas_media_url_exists(url))

    async def test_resources_manifest_drives_the_url_rewrite(self):
        """工作台导出的包把清单放在独立成员里，画布本体没有 resources 字段。"""
        self.default_projects()
        jpg = b"\xff\xd8\xff\xe0jpeg"
        nodes = [{"id": "a", "type": "smart-image-upload", "url": "/assets/input/old.jpg"}]
        buffer = io.BytesIO()
        with zipfile.ZipFile(buffer, "w") as archive:
            archive.writestr("canvas.json", json.dumps(snapshot(nodes=nodes), ensure_ascii=False))
            archive.writestr("resources/a.jpg", jpg)
            archive.writestr("resources-manifest.json", json.dumps(
                {"canvas_id": "source-canvas", "resources": [
                    {"url": "/assets/input/old.jpg", "file": "resources/a.jpg", "size": len(jpg)}]}))

        result = await self.run_import(buffer.getvalue(), filename="pkg.zip")

        stored = self.stored_canvases()[result["canvas"]["id"]]
        url = stored["nodes"][0]["url"]
        self.assertRegex(url, r"^/assets/imports/[0-9a-f]{32}\.jpg$")
        self.assertEqual((self.assets / url[len("/assets/"):]).read_bytes(), jpg)

    async def test_duplicate_bytes_under_different_names_are_written_once(self):
        """导出端常把同一张图同时写进 input/ 与 output/：一个文件，多处引用都要改。

        早先的统计只按文件数算，于是包内 500 个成员只报“搬了 383 个”，看起来像丢了一半。
        """
        self.default_projects()
        png = b"\x89PNG\r\n\x1a\nsame-bytes"
        nodes = [{"id": "a", "type": "smart-image-generation", "images": [
            {"url": "/assets/output/x.png"},
            {"url": "/assets/input/x.png"},
        ]}]
        package = self.zip_bytes(
            {"canvas": snapshot(nodes=nodes), "resources": [
                {"url": "/assets/output/x.png", "file": "resources/out/x.png", "size": len(png)},
                {"url": "/assets/input/x.png", "file": "resources/in/x.png", "size": len(png)},
            ]},
            extra={"resources/out/x.png": png, "resources/in/x.png": png},
        )

        result = await self.run_import(package, filename="pkg.zip")

        stored = self.stored_canvases()[result["canvas"]["id"]]
        images = stored["nodes"][0]["images"]
        self.assertEqual(images[0]["url"], images[1]["url"])
        self.assertRegex(images[0]["url"], r"^/assets/imports/[0-9a-f]{32}\.png$")
        # 只有一份文件，另一处算作同一资源的重复引用。
        self.assertEqual(len(list((self.assets / "imports").iterdir())), 1)
        self.assertEqual(result["resources_imported"], 1)
        self.assertEqual(result["resources_reused"], 1)
        self.assertEqual(result["resource_missing"], 0)

    async def test_upstream_source_urls_are_rewritten_too(self):
        """节点里留着导出端的原始上游地址；搬完后它也该指向本站副本，否则画布仍连着外网。"""
        self.default_projects()
        png = b"\x89PNG\r\n\x1a\nremote"
        # 真实导出包里 source_url 是上游 CDN 地址（可能带一层容器路径前缀），与画布里的
        # 站内地址不是同一个字符串；两者都要落到同一份本机副本上。
        remote = "https://bucket.example.com/aa/assets/output/pic.png"
        nodes = [{"id": "a", "type": "smart-image-generation",
                  "images": [{"url": "/assets/output/pic.png", "source_url": remote}]}]
        package = self.zip_bytes(
            {"canvas": snapshot(nodes=nodes), "resources": [
                {"url": "/assets/output/pic.png", "file": "resources/pic.png", "size": len(png)},
            ]},
            extra={"resources/pic.png": png},
        )

        result = await self.run_import(package, filename="pkg.zip")

        stored = self.stored_canvases()[result["canvas"]["id"]]
        image = stored["nodes"][0]["images"][0]
        self.assertRegex(image["url"], r"^/assets/imports/[0-9a-f]{32}\.png$")
        self.assertEqual(image["source_url"], image["url"])
        self.assertEqual(result["resource_missing"], 0)

    async def test_manifest_urls_match_regardless_of_the_media_mount(self):
        """导出端把媒体目录平铺成 resources/ 后，manifest 与画布可能用不同的挂载点。

        真实包里 manifest 写 ``/assets/uploads/x.png``，画布引用 ``/assets/input/x.png``；
        只按 manifest 的 url 精确匹配会把这些引用留在本站不存在的路径上，报成一堆缺失。
        """
        self.default_projects()
        png = b"\x89PNG\r\n\x1a\ninput"
        nodes = [{"id": "a", "type": "smart-image-upload", "url": "/assets/input/pic.png"}]
        package = self.zip_bytes(
            {"canvas": snapshot(nodes=nodes), "resources": [
                {"url": "/assets/uploads/pic.png", "file": "resources/pic.png", "size": len(png)},
            ]},
            extra={"resources/pic.png": png},
        )

        result = await self.run_import(package, filename="pkg.zip")

        stored = self.stored_canvases()[result["canvas"]["id"]]
        self.assertRegex(stored["nodes"][0]["url"], r"^/assets/imports/[0-9a-f]{32}\.png$")
        self.assertEqual(result["resource_missing"], 0)

    async def test_cross_host_media_urls_fall_back_to_the_local_path(self):
        """没有对应成员时，至少把主机前缀去掉，让画布重新指向本站。"""
        self.default_projects()
        nodes = [{"id": "a", "type": "smart-image-upload", "url": "http://192.168.6.28:3000/output/kept.png"}]

        result = await self.run_import(self.zip_bytes(snapshot(nodes=nodes)), filename="pkg.zip")

        stored = self.stored_canvases()[result["canvas"]["id"]]
        self.assertEqual(stored["nodes"][0]["url"], "/output/kept.png")

    async def test_host_prefixed_media_mounts_keep_the_site_path(self):
        """上游 CDN 常在路径里带一层前缀：折回后必须保留 /assets/ 这一级。

        早先的截断从第一个斜杠开始找挂载点，``https://host/aa/assets/x.png`` 会被截成
        ``/pic/x.png`` 之类的坏地址（或直接漏掉挂载点），资源搬过来了却指向不存在的路径。
        """
        self.default_projects()
        nodes = [
            {"id": "a", "type": "smart-image-upload", "url": "https://bucket.example.com/aa/assets/kept.png"},
            {"id": "b", "type": "smart-image-upload", "url": "https://bucket.example.com/assets/kept2.png"},
            {"id": "c", "type": "smart-image-upload", "url": "//bucket.example.com/aa/output/kept3.png"},
        ]

        result = await self.run_import(self.zip_bytes(snapshot(nodes=nodes)), filename="pkg.zip")

        urls = [node["url"] for node in self.stored_canvases()[result["canvas"]["id"]]["nodes"]]
        self.assertEqual(urls, ["/assets/kept.png", "/assets/kept2.png", "/output/kept3.png"])

    async def test_non_media_members_are_never_written(self):
        """HTML/JS 之类成员不能进可访问目录，也不必搬运。"""
        self.default_projects()
        package = self.zip_bytes(
            snapshot(), extra={"resources/evil.svg": b"<svg onload=alert(1)>", "resources/a.exe": b"MZ"})

        result = await self.run_import(package, filename="pkg.zip")

        stored = self.stored_canvases()[result["canvas"]["id"]]
        self.assertEqual(stored["import_resource_report"]["saved"], 0)
        # canvas.json / resources-manifest.json 也不是素材，一并计数为丢弃。
        self.assertEqual(stored["import_resource_report"]["skipped"], 3)
        imports = self.assets / "imports"
        self.assertFalse(imports.exists() and any(imports.iterdir()))

    async def test_psd_exports_are_moved_along(self):
        """节点的 ``psd.exportedFile`` 指向真实文件；搬不过去，导入后的画布就少一整类文件。"""
        self.default_projects()
        psd = b"8BPS\x00\x01\x00\x00\x00\x00\x00\x00"
        nodes = [{"id": "a", "type": "smart-image-generation",
                  "psd": {"exportedFile": {"url": "/assets/output/pic.psd", "name": "pic.psd"}}}]
        package = self.zip_bytes(
            {"canvas": snapshot(nodes=nodes), "resources": [
                {"url": "/assets/output/pic.psd", "file": "resources/pic.psd", "size": len(psd)},
            ]},
            extra={"resources/pic.psd": psd},
        )

        result = await self.run_import(package, filename="pkg.zip")

        stored = self.stored_canvases()[result["canvas"]["id"]]
        url = stored["nodes"][0]["psd"]["exportedFile"]["url"]
        self.assertRegex(url, r"^/assets/imports/[0-9a-f]{32}\.psd$")
        self.assertTrue((self.assets / "imports" / url.rsplit("/", 1)[-1]).is_file())
        self.assertEqual(result["resource_missing"], 0)

    async def test_oversized_member_is_rejected_before_anything_is_written(self):
        self.default_projects()
        with patch.object(main, "CANVAS_IMPORT_MAX_MEMBER_BYTES", 4):
            with self.assertRaises(HTTPException) as caught:
                await self.run_import(self.zip_bytes(snapshot(), extra={"resources/big.png": b"0123456789"}), filename="pkg.zip")
        self.assertEqual(caught.exception.status_code, 413)
        self.assertEqual(self.stored_canvases(), {})
        self.assertFalse((self.assets / "imports").exists())

    # --- validation --------------------------------------------------------

    async def test_unsupported_extension_is_rejected(self):
        self.default_projects()
        with self.assertRaises(HTTPException) as caught:
            await self.run_import(self.json_bytes(snapshot()), filename="canvas.html")
        self.assertEqual(caught.exception.status_code, 400)

    async def test_empty_file_is_rejected(self):
        self.default_projects()
        with self.assertRaises(HTTPException) as caught:
            await self.run_import(b"", filename="canvas.json")
        self.assertEqual(caught.exception.status_code, 400)

    async def test_oversized_file_is_rejected(self):
        self.default_projects()
        with patch.object(main, "CANVAS_IMPORT_MAX_BYTES", 16):
            with self.assertRaises(HTTPException) as caught:
                await self.run_import(self.json_bytes(snapshot()), filename="canvas.json")
        self.assertEqual(caught.exception.status_code, 413)
        # 报错必须带上“上限”这个具体数字，而不是一句笼统的“过大”。
        self.assertIn("B 上限", caught.exception.detail)
        self.assertEqual(self.stored_canvases(), {})

    async def test_oversized_file_is_rejected_for_chunked_uploads(self):
        """上传是边读边累加的：超限要在流里就停下，不能先整包读进内存。"""
        self.default_projects()
        payload = self.json_bytes(snapshot())
        with patch.object(main, "CANVAS_IMPORT_MAX_BYTES", 16):
            file = SimpleNamespace(filename="canvas.json", read=self._chunked_reader(payload, 8), close=self._closer())
            with patch.object(main, "require_authenticated", return_value=self.user):
                with self.assertRaises(HTTPException) as caught:
                    await main.import_canvas(self.request, file=file, title="", project="proj-a")
            # 16 字节上限 + 每块 8 字节：最多 3 次读取就该停下，不可能读完整个包。
            self.assertLessEqual(file.read.reads(), 3)
        self.assertEqual(caught.exception.status_code, 413)
        self.assertEqual(self.stored_canvases(), {})

    async def test_chunked_upload_imports_cleanly(self):
        self.default_projects()
        result = await self.run_import_chunked(self.json_bytes(snapshot()), chunk=64)
        stored = self.stored_canvases()[result["canvas"]["id"]]
        self.assertEqual(len(stored["nodes"]), 2)
        self.assertEqual(result["canvas"]["project"], "proj-a")

    async def test_format_bytes_reports_readable_sizes(self):
        self.assertEqual(main.format_bytes_zh(0), "0 B")
        self.assertEqual(main.format_bytes_zh(512), "512 B")
        self.assertEqual(main.format_bytes_zh(2048), "2 KB")
        self.assertEqual(main.format_bytes_zh(1024 * 1024), "1 MB")
        self.assertEqual(main.format_bytes_zh(1024 * 1024 * 1024), "1 GB")
        self.assertEqual(main.format_bytes_zh(1536 * 1024 * 1024), "1.5 GB")
        self.assertEqual(main.format_speed_zh(1536 * 1024 * 1024), "1.5 GB/s")

    def test_upload_ceiling_matches_the_unpacked_ceiling(self):
        """素材压不动，导出包≈解压体积：上传上限低于解压上限时，后者永远轮不到。"""
        self.assertGreaterEqual(main.CANVAS_IMPORT_MAX_BYTES, main.CANVAS_IMPORT_MAX_TOTAL_BYTES)

    async def test_insufficient_disk_is_rejected_before_the_body_is_read(self):
        """空间不够就提前拒，而且是一块都没读——不要让用户上传几个 GB 才看到失败。"""
        self.default_projects()
        payload = self.json_bytes(snapshot())
        with patch.object(main, "CANVAS_IMPORT_MIN_FREE_BYTES", 4096), \
                patch.object(main, "canvas_import_free_bytes", lambda path=None: 1024):
            file = SimpleNamespace(filename="canvas.json", read=self._chunked_reader(payload, 8), close=self._closer())
            with patch.object(main, "require_authenticated", return_value=self.user):
                with self.assertRaises(HTTPException) as caught:
                    await main.import_canvas(
                        SimpleNamespace(state=SimpleNamespace(), headers={"content-length": "2048"}),
                        file=file, title="", project="proj-a")
        self.assertEqual(caught.exception.status_code, 413)
        self.assertIn("磁盘空间不足", caught.exception.detail)
        self.assertEqual(file.read.reads(), 0)
        self.assertEqual(self.stored_canvases(), {})

    async def test_insufficient_disk_is_rechecked_against_the_real_size(self):
        """content-length 可能缺失或不准，写盘前必须按真实体积再查一次。"""
        self.default_projects()
        payload = self.json_bytes(snapshot())
        with patch.object(main, "CANVAS_IMPORT_MIN_FREE_BYTES", 4096), \
                patch.object(main, "canvas_import_free_bytes", lambda path=None: 1024):
            with self.assertRaises(HTTPException) as caught:
                await self.run_import(payload, filename="canvas.json")
        self.assertEqual(caught.exception.status_code, 413)
        self.assertIn("磁盘空间不足", caught.exception.detail)
        self.assertEqual(self.stored_canvases(), {})

    async def test_healthy_disk_imports_normally(self):
        self.default_projects()
        with patch.object(main, "canvas_import_free_bytes", lambda path=None: 500 * 1024 ** 3):
            result = await self.run_import(self.json_bytes(snapshot()), filename="canvas.json")
        self.assertEqual(len(self.stored_canvases()), 1)
        self.assertEqual(result["canvas"]["title"], "源画布")

    async def test_oversized_unpacked_total_is_rejected(self):
        self.default_projects()
        with patch.object(main, "CANVAS_IMPORT_MAX_TOTAL_BYTES", 4):
            with self.assertRaises(HTTPException) as caught:
                await self.run_import(self.zip_bytes(snapshot(), extra={"resources/a.png": b"0123456789"}), filename="pkg.zip")
        self.assertEqual(caught.exception.status_code, 413)
        self.assertIn("上限", caught.exception.detail)
        self.assertEqual(self.stored_canvases(), {})

    async def test_resource_count_limit_is_enforced(self):
        self.default_projects()
        # 上限按“不同内容”的资源算：重复字节只占一份，别让同一张图的副本把额度吃光。
        extra = {f"resources/{i}.png": f"png-bytes-{i}".encode() for i in range(3)}
        with patch.object(main, "CANVAS_IMPORT_MAX_RESOURCES", 2):
            with self.assertRaises(HTTPException) as caught:
                await self.run_import(self.zip_bytes(snapshot(), extra=extra), filename="pkg.zip")
        self.assertEqual(caught.exception.status_code, 413)

    async def test_duplicate_bytes_do_not_consume_the_resource_quota(self):
        self.default_projects()
        extra = {f"resources/{i}.png": b"same-bytes" for i in range(3)}
        with patch.object(main, "CANVAS_IMPORT_MAX_RESOURCES", 2):
            result = await self.run_import(self.zip_bytes(snapshot(), extra=extra), filename="pkg.zip")
        self.assertEqual(result["resources_imported"], 1)
        self.assertEqual(result["resources_reused"], 2)

    async def test_invalid_json_is_rejected(self):
        self.default_projects()
        with self.assertRaises(HTTPException) as caught:
            await self.run_import(b"{not json", filename="canvas.json")
        self.assertEqual(caught.exception.status_code, 400)

    async def test_non_canvas_json_is_rejected(self):
        self.default_projects()
        with self.assertRaises(HTTPException) as caught:
            await self.run_import(self.json_bytes({"hello": "world"}), filename="canvas.json")
        self.assertEqual(caught.exception.status_code, 400)

    async def test_json_array_payload_is_rejected(self):
        self.default_projects()
        with self.assertRaises(HTTPException) as caught:
            await self.run_import(self.json_bytes([1, 2, 3]), filename="canvas.json")
        self.assertEqual(caught.exception.status_code, 400)

    async def test_only_smart_canvases_are_imported(self):
        self.default_projects()
        with self.assertRaises(HTTPException) as caught:
            await self.run_import(self.json_bytes(snapshot(kind="classic")), filename="canvas.json")
        self.assertEqual(caught.exception.status_code, 400)

    async def test_too_many_nodes_is_rejected(self):
        self.default_projects()
        nodes = [{"id": f"n{i}", "type": "smart-prompt"} for i in range(3)]
        with patch.object(main, "CANVAS_IMPORT_MAX_NODES", 2):
            with self.assertRaises(HTTPException) as caught:
                await self.run_import(self.json_bytes(snapshot(nodes=nodes)), filename="canvas.json")
        self.assertEqual(caught.exception.status_code, 400)
        self.assertEqual(self.stored_canvases(), {})

    async def test_non_object_node_is_rejected(self):
        self.default_projects()
        with self.assertRaises(HTTPException) as caught:
            await self.run_import(self.json_bytes(snapshot(nodes=["nope"])), filename="canvas.json")
        self.assertEqual(caught.exception.status_code, 400)

    # --- resource report ---------------------------------------------------

    async def test_missing_local_media_is_reported(self):
        self.default_projects()
        (self.output / "present.png").write_bytes(b"png")
        nodes = [
            {"id": "a", "type": "smart-image-upload", "url": "/output/present.png"},
            {"id": "b", "type": "smart-image-upload", "url": "/output/gone.png"},
            {"id": "c", "type": "smart-image-upload", "url": "/assets/nothing.png"},
        ]

        result = await self.run_import(self.json_bytes(snapshot(nodes=nodes)), filename="canvas.json")

        self.assertEqual(result["resource_total"], 3)
        self.assertEqual(result["resource_missing"], 2)

    def test_media_url_exists_never_escapes_the_media_roots(self):
        self.assertFalse(main.canvas_media_url_exists("/output/../../main.py"))
        self.assertFalse(main.canvas_media_url_exists("/assets/%2e%2e/%2e%2e/main.py"))
        self.assertFalse(main.canvas_media_url_exists("output/present.png"))
        (self.assets / "ok.png").write_bytes(b"png")
        self.assertTrue(main.canvas_media_url_exists("/assets/ok.png?v=1"))

    # --- frontend contract -------------------------------------------------

    def test_workbench_exposes_an_import_entry(self):
        self.assertIn('id="importCanvasBtn"', CANVAS_LIST_HTML)
        self.assertIn('id="importCanvasInput"', CANVAS_LIST_HTML)
        self.assertIn(".json,.zip", CANVAS_LIST_HTML)
        self.assertIn('id="importCanvasModal"', CANVAS_LIST_HTML)

    def test_frontend_posts_to_the_import_route_and_refreshes_the_board(self):
        # 上传走 XMLHttpRequest 才有进度百分比；请求地址仍是同一个路由。
        self.assertIn("xhr.open('POST', '/api/canvases/import')", CANVAS_LIST_JS)
        self.assertIn("xhr.upload.onprogress", CANVAS_LIST_JS)
        self.assertIn("form.append('file'", CANVAS_LIST_JS)
        self.assertIn("form.append('project', projectId)", CANVAS_LIST_JS)
        start = CANVAS_LIST_JS.index("async function submitImportCanvas(){")
        end = CANVAS_LIST_JS.index("function handleImportCanvasFile", start)
        body = CANVAS_LIST_JS[start:end]
        # 导入成功后必须让看板看到新卡片，而不是只弹一句提示。
        self.assertIn("canvases.push(", body)
        self.assertIn("adjustCanvasCounts(projectId, 1, 1)", body)
        self.assertIn("renderBoard();", body)
        self.assertIn("openCanvas(nc)", body)

    def test_frontend_switches_to_a_server_phase_after_the_upload(self):
        # 上传到 100% 不代表导入完成：服务端还要解包、搬几百个资源，按钮必须换文案，
        # 否则用户会以为卡死并刷新页面。
        self.assertIn("onProgress(done ? 1 : e.loaded / e.total, done ? 'server' : 'upload')", CANVAS_LIST_JS)
        self.assertIn("paintImportConfirm(ratio, phase)", CANVAS_LIST_JS)
        start = CANVAS_LIST_JS.index("function paintImportConfirm(ratio = 0, phase = 'upload'){")
        end = CANVAS_LIST_JS.index("function paintImportedCanvas", start)
        body = CANVAS_LIST_JS[start:end]
        self.assertIn("phase === 'server'", body)
        self.assertIn("服务端正在搬运资源", body)

    def test_frontend_rejects_unsupported_files_before_upload(self):
        start = CANVAS_LIST_JS.index("function openImportCanvasDialog(file){")
        end = CANVAS_LIST_JS.index("function paintImportConfirm", start)
        body = CANVAS_LIST_JS[start:end]
        self.assertIn("/\\.(json|zip)$/i.test(file.name", body)

    def test_import_route_serves_the_real_page_assets(self):
        """真正挂上 StaticFiles 走一遍：页面引用得到、脚本里也有导入入口。

        线上服务只在启动时改写 ``?v=``，旧进程不会刷新已加载的页面；而摘要戳
        是请求时现算的，所以浏览器拿到的一定是当前文件的内容。
        """
        from starlette.applications import Starlette
        from starlette.routing import Mount
        from starlette.staticfiles import StaticFiles
        from starlette.testclient import TestClient

        app = Starlette(routes=[Mount("/static", StaticFiles(directory=str(ROOT / "static")))])
        client = TestClient(app)
        page = client.get("/static/canvas-list.html")
        self.assertEqual(page.status_code, 200)
        self.assertIn('id="importCanvasBtn"', page.text)
        self.assertIn('id="importCanvasModal"', page.text)
        script = client.get("/static/js/canvas-list.js")
        self.assertEqual(script.status_code, 200)
        self.assertIn("/api/canvases/import", script.text)


if __name__ == "__main__":
    unittest.main()