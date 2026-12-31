import asyncio
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, patch

from PIL import Image, ImageDraw

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import main


class RunningHubMaskTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        root = Path(self.tmp.name)
        self.assets = root / "assets"
        self.output = root / "output"
        (self.assets / "input").mkdir(parents=True)
        self.output.mkdir()
        self.patches = [
            patch.object(main, "ASSETS_DIR", str(self.assets)),
            patch.object(main, "OUTPUT_DIR", str(self.output)),
        ]
        for item in self.patches:
            item.start()
        self.image_path = self.assets / "input" / "image.png"
        Image.new("RGB", (16, 12), (255, 0, 0)).save(self.image_path)
        self.mask_path = self.assets / "input" / "mask.png"
        mask = Image.new("RGBA", (8, 6), (0, 0, 0, 255))
        draw = ImageDraw.Draw(mask)
        draw.rectangle((2, 2, 5, 3), fill=(255, 255, 255, 255))
        mask.save(self.mask_path)

    def tearDown(self):
        for item in reversed(self.patches):
            item.stop()
        self.tmp.cleanup()

    def test_black_white_mask_keeps_mask_semantics_and_matches_reference_size(self):
        field = {"fieldKey": "maskUrl", "description": "黑白蒙版。白色区域允许修改，黑色区域保持原图。"}
        prepared = main.prepare_runninghub_mask(
            "/assets/input/mask.png", field, "/assets/input/image.png", "nano banana 3/image edit"
        )
        self.assertTrue(prepared and Path(prepared).exists())
        with Image.open(prepared) as result:
            self.assertEqual(result.size, (16, 12))
            self.assertEqual(result.mode, "RGB")
            self.assertEqual(result.getpixel((0, 0)), (0, 0, 0))
            self.assertEqual(result.getpixel((6, 4)), (255, 255, 255))

    def test_alpha_mask_turns_painted_area_transparent(self):
        field = {"fieldKey": "maskUrl", "description": "须与原图相同尺寸、带 alpha 通道；PNG 且小于 4MB"}
        prepared = main.prepare_runninghub_mask(
            "/assets/input/mask.png", field, "/assets/input/image.png", "rhart-image-g-2.6-official-token/edit"
        )
        self.assertTrue(prepared and Path(prepared).exists())
        with Image.open(prepared) as result:
            self.assertEqual(result.size, (16, 12))
            self.assertEqual(result.mode, "RGBA")
            self.assertEqual(result.getpixel((0, 0))[3], 255)
            self.assertEqual(result.getpixel((6, 4))[3], 0)

    def test_svg_reference_size_is_read_from_viewbox(self):
        svg = self.assets / "input" / "art.svg"
        svg.write_text('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 48"></svg>', encoding="utf-8")
        self.assertEqual(main.reference_media_size_for_mask("/assets/input/art.svg"), (64, 48))

    def test_mask_only_attached_for_first_reference_and_declared_field(self):
        field = {"fieldKey": "maskUrl", "type": "IMAGE", "description": "黑白蒙版"}
        params = [field, {"fieldKey": "imageUrls", "type": "IMAGE", "multiple": True}]
        upload = AsyncMock(return_value="https://rh.example/mask.png")
        with patch.object(main, "runninghub_upload_reference", upload):
            body = {"prompt": "x"}
            attached = asyncio.run(main.runninghub_attach_reference_mask(
                object(), {"id": "runninghub"}, body, params,
                [{"url": "/assets/input/image.png", "mask_url": "/assets/input/mask.png"}],
                "nano banana 3/image edit",
            ))
            self.assertTrue(attached)
            self.assertEqual(body["maskUrl"], "https://rh.example/mask.png")
            upload.assert_awaited_once()
            sent = upload.await_args.args[2]
            self.assertTrue(sent["url"].startswith("/output/.mask/rh_"))
            self.assertTrue(sent["name"].endswith(".png"))

            # 遮罩挂在第二张参考图上：单 maskUrl 无法表达，直接跳过，不能张冠李戴。
            body2 = {"prompt": "x"}
            attached2 = asyncio.run(main.runninghub_attach_reference_mask(
                object(), {"id": "runninghub"}, body2, params,
                [
                    {"url": "/assets/input/image.png"},
                    {"url": "/assets/input/image.png", "mask_url": "/assets/input/mask.png"},
                ],
                "nano banana 3/image edit",
            ))
            self.assertFalse(attached2)
            self.assertNotIn("maskUrl", body2)

            # 模型没有声明遮罩字段：不做任何事。
            body3 = {"prompt": "x"}
            self.assertFalse(asyncio.run(main.runninghub_attach_reference_mask(
                object(), {"id": "runninghub"}, body3,
                [{"fieldKey": "imageUrls", "type": "IMAGE"}],
                [{"url": "/assets/input/image.png", "mask_url": "/assets/input/mask.png"}],
                "example/text-to-image",
            )))
            self.assertNotIn("maskUrl", body3)

    def test_local_repair_blocks_submission_when_mask_upload_fails(self):
        provider = dict(id='runninghub',base_url='https://example.invalid')
        model = 'gpt-image-2.5/sunburst/image-to-image/stable-token'
        definition = dict(endpoint='test/edit',params=[dict(fieldKey='imageUrls',type='IMAGE'),
                                                        dict(fieldKey='maskUrl',type='IMAGE')])
        refs = [dict(role='local-repair',url='/assets/input/image.png',mask_url='/assets/input/mask.png')]
        with patch.object(main,'runninghub_model_definition',AsyncMock(return_value=definition)), \
             patch.object(main,'runninghub_upload_reference',AsyncMock(side_effect=['uploaded',''])), \
             patch.object(main.httpx.AsyncClient,'post',new_callable=AsyncMock) as post:
            with self.assertRaises(main.HTTPException) as error:
                asyncio.run(main.generate_runninghub_provider_image('repair','1024x1024',model,refs,provider))
            self.assertEqual(error.exception.status_code,422)
            post.assert_not_called()

    def test_economy_repair_never_reposts_ambiguous_response(self):
        provider = dict(id='runninghub', base_url='https://example.invalid')
        definition = dict(endpoint='google/nano-banana-3-economy/edit', params=[
            dict(fieldKey='imageUrls', type='IMAGE'), dict(fieldKey='maskUrl', type='IMAGE')])
        refs = [dict(role='local-repair', url='/assets/input/image.png', mask_url='/assets/input/mask.png')]
        for status, code, terminal in [(502, '9999', False), (200, '1007', True)]:
            response = main.httpx.Response(status, request=main.httpx.Request('POST', 'https://example.invalid'),
                                           json={'errorCode': code, 'message': 'image url expired private'})
            with patch.object(main, 'runninghub_model_definition', AsyncMock(return_value=definition)), \
                 patch.object(main, 'runninghub_upload_reference', AsyncMock(return_value='uploaded')), \
                 patch.object(main, 'runninghub_attach_reference_mask', AsyncMock(return_value=True)), \
                 patch.object(main, 'runninghub_json_headers', return_value={}), \
                 patch.object(main.httpx.AsyncClient, 'post', AsyncMock(return_value=response)) as post:
                with self.assertRaises(main.HTTPException) as caught:
                    asyncio.run(main.generate_runninghub_provider_image(
                        'repair', '1024x1024', 'Nano Banana 3 Edit Economy', refs, provider))
                post.assert_awaited_once()
                self.assertEqual(caught.exception.repair_terminal, terminal)
                self.assertEqual(caught.exception.repair_code, code)
                self.assertNotIn('private', str(caught.exception.detail))

    def test_generator_attaches_mask_before_submit(self):
        source = Path(main.__file__).read_text(encoding="utf-8")
        start = source.index("async def generate_runninghub_provider_image(")
        end = source.index("async def generate_runninghub_upscale_image(", start)
        body = source[start:end]
        self.assertIn("await runninghub_attach_reference_mask(client, provider, body, params, refs_to_upload, model)", body)


if __name__ == "__main__":
    unittest.main()
