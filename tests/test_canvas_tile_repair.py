import asyncio
import base64
import io
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch, AsyncMock, Mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from PIL import Image
from fastapi import Request, HTTPException
import main as a
import local_repair as local
from canvas_tile_repair import Repair, Source, Submission
from tile_sizing import Sizing


class RepairTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        root = Path(temp.name)
        (root/'canvases').mkdir()
        self.root = root
        self.user = dict(id='u', api_profile_id='group')
        self.req = Request({'type': 'http', 'headers': []})
        self.req.state.user = self.user
        self.running = self.peak = self.count = 0
        self.fail = False
        self.requests = []
        self.finished = Mock()
        self.build = a.build_online_image_result
        self.cap = {'fields': [{'type':'IMAGE'}]}
        def admit(*args):
            if self.count - self.finished.call_count >= 3:
                raise HTTPException(429, '并发')
            self.count += 1
            return {'id':str(self.count)}

        async def generate(payload, profile, uid, **kwargs):
            self.requests.append(payload)
            self.assertEqual((profile,uid), ('group','u'))
            self.running += 1
            self.peak = max(self.peak, self.running)
            await asyncio.sleep(0.03)
            self.running -= 1
            if self.fail:
                self.fail = False
                raise HTTPException(400, 'rejected')
            src = a.local_media_path_from_url(payload.reference_images[0].url)
            path = root / ('out_' + Path(src).name)
            path.write_bytes(Path(src).read_bytes())
            return {'images':['/assets/'+path.name]}

        settings = dict(DATA_DIR=str(root), CANVAS_DIR=str(root/'canvases'),
            CANVAS_TASKS_FILE=str(root/'tasks.json'), CANVAS_TASKS={}, CANVAS_TASKS_LOADED=False,
            ASSETS_DIR=str(root), OUTPUT_INPUT_DIR=str(root), OUTPUT_OUTPUT_DIR=str(root),
            authenticated_user=lambda req:self.user, request_api_profile=lambda req:{'id':self.user['api_profile_id']},
            provider_from_api_profile=lambda *args, **kw:{'image_models':['test']},
            resolve_upstream_context=Mock(),
            image_model_capabilities=AsyncMock(return_value=self.cap),
            ensure_runninghub_prompt_capability=AsyncMock(), begin_usage_event=admit,
            finish_usage_event=self.finished, build_online_image_result=generate,
            broadcast_bound_canvas_node=AsyncMock())
        context = patch.multiple(a, **settings)
        context.start()
        self.addCleanup(context.stop)
        self.im = Image.effect_noise((700, 420), 40).convert('RGB')
        self.im.save(root/'src.png')
        self.s = Source(canvas_id='c-repair', source_id='src',url='/assets/src.png', width=256,height=256,overlap=32,provider_id='mock',model='test')
        a.save_canvas(dict(id=self.s.canvas_id, owner_user_id='u', editor_user_ids=['u'], sharing_version=1, ownership_state='claimed', kind='smart', title='test',
            nodes=[dict(id='src',images=[dict(url=self.s.url,kind='image')]),
                   dict(id='dest',type='smart-image-generation',images=[])],logs=[],connections=[]))
        self.service = Repair(a)

    async def submit(self):
        preview = await self.service.preview(self.s,self.req)
        self.assertEqual(preview['count'],6)
        body = Submission(**self.s.model_dump(),node_id='dest',prompt='fix',version=preview['version'])
        return await self.service.submit(body,self.req)

    async def wait(self, job):
        for _ in range(600):
            item = a.canvas_task_get(job['id'])
            if a.canvas_task_is_terminal(item):
                return item
            await asyncio.sleep(.025)
        self.fail_timeout()

    def fail_timeout(self):
        raise AssertionError('Repair timed out')

    async def test_local_repair_uses_hard_mask_and_pastes_back(self):
        m = Image.new('L',self.im.size)
        m.paste(255,(0,100,80,160))
        stream = io.BytesIO()
        m.save(stream,'PNG')
        encoded = base64.b64encode(stream.getvalue()).decode()
        data = dict(canvas_id=self.s.canvas_id,source_id='src',url=self.s.url,
                    region=m.getbbox(),provider_id='runninghub',model=local.NANO,
                    resolution='1K',aspect_ratio='16:9',feather=16)
        preview = await self.service.preview(Source(**data),self.req)
        x,y,w,h = preview['boxes'][0]
        self.assertEqual(w*9,h*16)
        self.assertEqual(x,0)
        async def fake(payload,*args,**kwargs):
            self.assertEqual(payload.model_params,{'thinkingLevel':'medium','outputFormat':'png'})
            ref = payload.reference_images[0]
            self.assertEqual(ref.role,'local-repair')
            with Image.open(a.local_media_path_from_url(ref.mask_url)) as sent:
                self.assertEqual(sent.size,(w,h))
                self.assertEqual(sent.tobytes(),m.crop((x,y,x+w,y+h)).tobytes())
            Image.new('RGB',(1024,576),'red').save(self.root/'edit.png')
            return {'images':['/assets/edit.png']}
        body = Submission(**data,node_id='dest',prompt='fix',version=preview['version'],mask_png=encoded)
        with patch.object(a,'provider_from_api_profile',return_value={'image_models':[local.NANO]}), \
                patch.object(a,'build_online_image_result',side_effect=fake):
            job = await self.wait(await self.service.submit(body,self.req))
        self.assertEqual(job['status'],'succeeded',job['error'])
        self.assertEqual(self.count,1)
        # Publishing the result precedes asynchronous intermediate cleanup.
        for _ in range(100):
            if not (self.root/job['local_mask']).exists():
                break
            await asyncio.sleep(.01)
        self.assertFalse((self.root/job['local_mask']).exists())
        with Image.open(a.local_media_path_from_url(job['result']['images'][0])) as out:
            rgb = out.convert('RGB')
            self.assertEqual(rgb.size,self.im.size)
            self.assertEqual(rgb.getpixel((79,120)),(255,0,0))
            self.assertNotEqual(rgb.getpixel((87,120)),self.im.getpixel((87,120)))
            self.assertEqual(rgb.crop((95,0,700,420)).tobytes(),self.im.crop((95,0,700,420)).tobytes())

    def test_local_repair_has_no_capture_endpoint(self):
        self.assertNotIn('inspect_local', Submission.model_fields)
        self.assertFalse(any('/api/canvas-tile-repairs/' in route.path and '/debug/' in route.path
                             for route in a.app.routes if hasattr(route, 'path')))

    def test_repair_history_diagnostics_and_legacy_binding(self):
        from canvas_tile_repair import restore_repair_history
        raw = {"errorCode":"1007", "errorMessage":"field 'aspectRatio' length 4 is greater than the maximum length 3 https://example.invalid/private"}
        detail = a.local_repair_submission_error(200, raw).repair_detail
        self.assertIn("aspectRatio", detail)
        self.assertIn("3", detail)
        self.assertNotIn("private", detail)
        self.assertFalse(a.repair_validation_detail({"msg":"Bearer SECRET https://example.invalid/secret"}))
        row = dict(local_task_id='repair_old', nodeId='dest', error='Incomplete tile repair')
        canvas = dict(id='canvas',logs=[row])
        task = dict(type='tile-repair',user_id='u',canvas_binding=dict(canvas_id='canvas', node_id='dest'),
                    submission=dict(prompt='fix'), plan=dict(local=True),
                    blocks=[dict(state='failed',diagnostic=dict(issue='invalidParams',code='1007'))])
        restore_repair_history(canvas,'other',lambda _:task)
        self.assertNotIn('prompt', row)
        restore_repair_history(canvas,'u',lambda _:task)
        self.assertEqual(row['prompt'],'fix')
        self.assertIn('1007',row['error'])

    def test_local_submission_errors_are_sanitized(self):
        for status, raw, terminal in [
            (200, {"errorCode":"1007","message":"private content"}, True),
            (403, {}, True), (429, {}, True), (200, {"status":"REJECTED"}, True),
            (502, {}, False), (200, {"errorCode":"9999"}, False),
            (200, {"status":"RUNNING","code":1007}, False),
            (400, {"taskId":"pending"}, False),
        ]:
            err = a.local_repair_submission_error(status, raw)
            self.assertEqual(err.repair_terminal, terminal)
            self.assertNotIn("private content", err.detail)

    async def test_local_no_task_id_cannot_be_reposted(self):
        job = dict(status="failed", submission={}, plan={"local":True},
                   api_profile_id="group",blocks=[dict(state="unknown",child="missing")])
        self.assertFalse(self.service.public(job)["can_check"])
        with patch.object(self.service, "owned", return_value=job), patch.object(self.service, "start") as start:
            with self.assertRaises(HTTPException) as error:
                await self.service.retry("old",self.req)
            self.assertEqual(error.exception.status_code,409)
            start.assert_not_called()

    async def test_local_retry_reuses_mask_and_accept_never_regenerates(self):
        m = Image.new('L',self.im.size)
        m.paste(255,(650,380,700,420))
        stream = io.BytesIO()
        m.save(stream,'PNG')
        src = Source(canvas_id=self.s.canvas_id,source_id='src',url=self.s.url,
                     region=m.getbbox(),provider_id='runninghub',model=local.NANO,
                     resolution='2K',aspect_ratio='1:1',feather=0)
        preview = await self.service.preview(src,self.req)
        body = Submission(**src.model_dump(),node_id='dest',prompt='fix',version=preview['version'],
                          mask_png=base64.b64encode(stream.getvalue()).decode(),tolerance=True)
        Image.new('RGB',(128,256),'blue').save(self.root/'wrong.png')
        with patch.object(a,'provider_from_api_profile',return_value={'image_models':[local.NANO]}), \
                patch.object(a,'build_online_image_result',side_effect=[
                    a.local_repair_submission_error(200, {'errorCode':'1007','message':'private content'}),
                    {'images':['/assets/wrong.png']}]) as gen:
            first = await self.wait(await self.service.submit(body,self.req))
            self.assertEqual(first['status'],'failed')
            log = next(row for row in a.load_canvas(body.canvas_id)['logs'] if row['local_task_id']==first['id'])
            self.assertIn('1007', log['error'])
            self.assertNotIn('private content', log['error'])
            self.assertEqual(log['prompt'], body.prompt)
            self.assertEqual(log['runSettings']['repairMode'], 'local')
            self.assertEqual(log['runSettings']['resolution'], '2K')
            self.assertEqual(self.service.public(first)['diagnostic'],
                             {'issue':'invalidParams','http':200,'code':'1007'})
            second = await self.wait(await self.service.retry(first['id'],self.req))
            self.assertNotIn('diagnostic',self.service.public(second))
            self.assertEqual(second['blocks'][0]['state'],'mismatch')
            self.assertEqual(first['local_mask'],second['local_mask'])
            final = await self.wait(await self.service.accept(second['id'],self.req))
            self.assertEqual(final['status'],'succeeded')
            self.assertEqual(gen.await_count,2)
            self.assertEqual(self.count,2)
            with Image.open(a.local_media_path_from_url(final['result']['images'][0])) as out:
                self.assertEqual(out.getpixel((649,400))[:3],self.im.getpixel((649,400)))
                self.assertEqual(out.getpixel((699,419))[:3],(0,0,255))

    async def test_nano_8k_return_restores_with_no_change_to_regular_limit(self):
        src=Source(canvas_id=self.s.canvas_id,source_id='src',url=self.s.url,
                   provider_id='runninghub',model=local.NANO,region=(100,80,220,200),
                   feather=0,resolution='8K',thinking_level='high')
        preview=await self.service.preview(src,self.req)
        mask=Image.new('L',self.im.size)
        mask.paste(255,src.region)
        buf=io.BytesIO()
        mask.save(buf,'PNG')
        payload=Submission(**src.model_dump(),node_id='dest',prompt='fix',
                           version=preview['version'],mask_png=base64.b64encode(buf.getvalue()).decode())
        large=self.root/'8k.png'
        await asyncio.to_thread(lambda: Image.new('L',(8192,8192),255).save(large))
        import tile_repair
        with self.assertRaises(ValueError):
            tile_repair.inspect_output(large)
        with patch.object(a,'provider_from_api_profile',return_value={'image_models':[local.NANO]}), \
                patch.object(a,'build_online_image_result',AsyncMock(return_value={'images':['/assets/8k.png']})) as gen:
            job=await self.wait(await self.service.submit(payload,self.req))
        self.assertEqual(job['status'],'succeeded',job['error'])
        req=gen.await_args.args[0]
        self.assertEqual((req.resolution,req.aspect_ratio,req.model_params['thinkingLevel']),('8K','auto','high'))
        with Image.open(a.local_media_path_from_url(job['result']['images'][0])) as out:
            self.assertEqual(out.size,self.im.size)
            self.assertEqual(out.getpixel((100,80))[:3],(255,255,255))
            self.assertEqual(out.getpixel((99,80))[:3],self.im.getpixel((99,80)))

    def test_nano_crop_follows_natural_ratio_and_tier_does_not_change_geometry(self):
        body = Source(canvas_id='c',source_id='s',url='/assets/source.png',
                      provider_id='runninghub',model=local.NANO,region=(90,292,355,586),
                      resolution='1K',thinking_level='high')
        for tier in ('1K','2K','4K','8K'):
            body.resolution=tier
            p=local.plan((693,693),body)
            self.assertEqual(p['tile'],[398,441])
            self.assertEqual(p['aspect_ratio'],'auto')
            self.assertEqual(p['thinkingLevel'],'high')
            self.assertEqual(p['resolution'],tier)
        for ratio in local.NANO_RATIOS:
            body.aspect_ratio=ratio
            x,y,w,h=local.plan((693,693),body)['boxes'][0]
            a,b=local.parts(ratio)
            self.assertEqual(w*b,h*a)
            self.assertTrue(x<=74 and y<=276 and x+w>=371 and y+h>=602)

    def test_legacy_geometry_all_models_and_edge_padding(self):
        for model in local.LEGACY_MODELS:
            for ratio in (*local.LEGACY_RATIOS,'auto'):
                for tier in ('1k','2k','4k'):
                    body = self.auto_source(region=(2,1,350,401),feather=16,context=50,
                                            aspect_ratio=ratio,resolution=tier)
                    body.provider_id,body.model = 'runninghub',model
                    p = local.plan(self.im.size,body)
                    x,y,w,h = p['boxes'][0]
                    self.assertLessEqual(x,0)
                    self.assertLessEqual(y,0)
                    self.assertGreaterEqual(x+w,366)
                    self.assertGreaterEqual(y+h,417)
                    u,v = p['request_size']
                    self.assertEqual(w*v,h*u)
                    self.assertEqual((u%16,v%16),(0,0))
                    self.assertTrue(655360<=u*v<=8294400 and max(u,v)<=3840)
                    self.assertEqual(p['explicit'],model.startswith('gpt-image-2.6/'))

    def test_local_feather_and_protected_pixels(self):
        mask = Image.new('L',(300,3))
        mask.putpixel((140,1),255)
        for radius in (0,1,16,37,100,128):
            blend = local.fade(mask,radius)
            self.assertEqual(blend.getpixel((140,1)),255)
            self.assertEqual(blend.getpixel((140+max(1,radius),1)),0)
        result = local.fade(mask,16)
        self.assertEqual([result.getpixel((140+i,1)) for i in (0,4,8,12,16)],[255,191,127,63,0])

    def test_local_padded_crop_roundtrip_with_alpha(self):
        import tile_repair as tiles
        src = self.im.convert('RGBA')
        src.putalpha(73)
        src.save(self.root/'alpha.png')
        m = Image.new('L',src.size)
        m.paste(255,(650,0,700,420))
        body = Source(canvas_id='c',source_id='src',url='/assets/alpha.png',region=m.getbbox(),
                      provider_id='runninghub',model=local.LEGACY_MODELS[3],aspect_ratio='3:1',
                      resolution='4k',feather=0)
        p = local.plan(src.size,body)
        x,y,w,h = p['boxes'][0]
        self.assertLess(x,0)
        self.assertLess(y,0)
        m.crop((x,y,x+w,y+h)).save(self.root/'mask.png')
        crop = tiles.split(tiles.padded(self.im,p),p,0)
        out = local.compose(self.root/'alpha.png',self.root/'mask.png',crop,p)
        self.assertEqual(out.convert('RGB').tobytes(),self.im.tobytes())
        self.assertEqual(out.getpixel((649,30))[3],73)
        self.assertEqual(out.getpixel((650,30))[3],255)

    async def test_local_rejects_unsupported_model_and_bad_masks(self):
        body = self.auto_source(region=(1,1,3,3),resolution='1k')
        with self.assertRaises(HTTPException):
            await self.service.preview(body,self.req)
        body.provider_id,body.model = 'runninghub',local.LEGACY_MODELS[2]
        with self.assertRaises(HTTPException):
            await self.service.preview(body,self.req)
        body.model,body.resolution=local.NANO,'1K'
        p = await self.service.preview(body,self.req)
        with self.assertRaises(HTTPException):
            await self.service.submit(Submission(**body.model_dump(),node_id='dest',version=p['version'],
                                                 prompt='fix',mask_png='bad'),self.req)
        self.assertEqual(self.count,0)

    async def test_retry_only_failed_block(self):
        self.fail = True
        job = await self.wait(await self.submit())
        self.assertEqual(job['status'],'failed')
        self.assertEqual(sum(b['state']=='done' for b in job['blocks']),5)
        self.assertEqual(self.peak,3)
        a.load_canvas_tasks(force=True)
        job = await self.wait(await self.service.retry(job['id'],self.req))
        self.assertEqual(job['status'],'succeeded')
        self.assertEqual(self.count,7)
        self.assertEqual(self.finished.call_count,7)
        canvas = a.load_canvas(self.s.canvas_id)
        self.assertEqual(len(canvas['nodes']),2)
        self.assertEqual(len(canvas['nodes'][1]['images']),1)
        with Image.open(a.local_media_path_from_url(job['result']['images'][0])) as result:
            self.assertEqual(result.tobytes(),self.im.tobytes())

    async def test_cancel(self):
        job = await self.submit()
        await self.service.cancel(job['id'], self.req)
        self.assertTrue((await self.wait(job))['cancelled'])
        self.assertEqual(self.count,0)

    def auto_source(self, **kwargs):
        return Source(canvas_id=self.s.canvas_id, source_id='src', url=self.s.url,
                      provider_id='mock',model='test', **kwargs)

    async def test_count_controls_layout_at_every_resolution(self):
        self.cap['fields'].extend([dict(key='aspectRatio',options=['auto','16:9']),
                                   dict(key='resolution',options=['1K','2K','4K'])])
        for ratio,count in [('auto',6),('16:9',4)]:
            plans = [await self.service.preview(self.auto_source(count=count,columns=count//2,
                     overlap_percent=20,aspect_ratio=ratio,resolution=t),self.req) for t in ('1K','2K','4K')]
            for p in plans:
                self.assertEqual(p['boxes'],plans[0]['boxes'])
                self.assertEqual(p['count'],count)
                self.assertEqual(p['size'],list(self.im.size))
                self.assertEqual(p['aspect_ratio'],ratio)
        src = self.auto_source(count=4,columns=2,aspect_ratio='16:9',resolution='1K')
        job = await self.wait(await self.service.submit(Submission(**src.model_dump(),node_id='dest',
                            prompt='test',version=plans[0]['version']),self.req))
        self.assertEqual(job['status'],'succeeded')
        self.assertEqual(len(self.requests),4)
        self.assertTrue(all(r.aspect_ratio=='16:9' and r.resolution=='1K' for r in self.requests))
        with Image.open(a.local_media_path_from_url(job['result']['images'][0])) as result:
            self.assertEqual(result.tobytes(),self.im.tobytes())

    def test_tolerance_boundary(self):
        import tile_repair as tiles
        for w in (990, 1010):
            self.assertTrue(tiles.allowed((w,1000),(1000,1000),True))
            self.assertFalse(tiles.allowed((w,1000),(1000,1000)))
        self.assertFalse(tiles.allowed((1011,1000),(1000,1000),True))

    async def test_accept_without_regeneration(self):
        self.cap['fields'].extend([dict(key='aspectRatio',options=['auto','16:9']),
                                   dict(key='resolution',options=['1K'])])
        src = self.auto_source(count=2,columns=2,resolution='1K')
        preview = await self.service.preview(src,self.req)
        Image.new('RGB',(512,512)).save(self.root/'wrong.png')
        with patch.object(a,'build_online_image_result',AsyncMock(return_value={'images':['/assets/wrong.png']})) as gen:
            job = await self.wait(await self.service.submit(Submission(**src.model_dump(),node_id='dest',
                            prompt='test',tolerance=True,version=preview['version']),self.req))
            self.assertTrue(all(b['deviation'] > .03 for b in job['blocks']))
            gen.reset_mock()
            with patch.object(a,'begin_usage_event') as usage:
                merged = await self.wait(await self.service.accept(job['id'],self.req))
                self.assertEqual(merged['status'],'succeeded')
                gen.assert_not_called()
                usage.assert_not_called()

    async def test_wrong_ratio_rejected(self):
        self.cap['fields'].extend([dict(key='aspectRatio',options=['auto','16:9']),
                                   dict(key='resolution',options=['1K'])])
        src = self.auto_source(count=2,columns=2,resolution='1K')
        preview = await self.service.preview(src,self.req)
        Image.new('RGB',(512,512)).save(self.root/'wrong.png')
        with patch.object(a,'build_online_image_result',AsyncMock(return_value={'images':['/assets/wrong.png']})) as gen:
            job = await self.wait(await self.service.submit(Submission(**src.model_dump(),node_id='dest',
                            prompt='test',version=preview['version']),self.req))
            self.assertEqual(gen.await_args.args[0].aspect_ratio,'auto')
        self.assertEqual(job['status'],'failed')
        self.assertIsNone(job['result'])
        self.assertTrue(all(b['state']=='mismatch' for b in job['blocks']))

    async def test_model_drives_preview_and_actual_request(self):
        self.cap['fields'].extend([
            dict(key='aspectRatio',options=['auto','1:1','16:9']),
            dict(key='resolution',default='1k',options=[{'value':'1k'},{'value':'2k'},{'value':'4k'}])])
        src = self.auto_source(resolution='2k',aspect_ratio='16:9')
        preview = await self.service.preview(src,self.req)
        self.assertEqual(preview['tile'],[2048,1152])
        self.assertEqual(preview['overlap'],144)
        self.assertTrue(preview['estimated'])
        body = Submission(**src.model_dump(),node_id='dest',prompt='fix',version=preview['version'])
        job = await self.wait(await self.service.submit(body,self.req))
        self.assertEqual(job['status'],'succeeded')
        req, = self.requests
        self.assertEqual((req.aspect_ratio,req.resolution,req.size),('16:9','2k','2048x1152'))
        self.assertEqual(job['plan'],preview)

    async def test_resolution_only_and_stale_preview(self):
        self.cap['fields'].append(dict(key='resolution',default='1.5K',options=['1K','1.5K','2K']))
        settings = await self.service.choices('mock','test',self.req)
        self.assertEqual(settings,dict(ratios=[],resolutions=['1K','1.5K','2K'],default='1.5K'))
        p = await self.service.preview(self.auto_source(),self.req)
        self.assertEqual(p['aspect_ratio'],'')
        self.assertEqual(p['resolution'],'1.5K')
        self.assertEqual(max(p['tile']),1536)
        with self.assertRaises(HTTPException):
            await self.service.preview(self.auto_source(aspect_ratio='3:2'),self.req)
        with self.assertRaises(HTTPException):
            await self.service.preview(self.auto_source(resolution='4K'),self.req)
        body = Submission(**self.auto_source(resolution='2K').model_dump(),node_id='dest',
                          prompt='fix',version=p['version'])
        with self.assertRaises(HTTPException) as error:
            await self.service.submit(body,self.req)
        self.assertEqual(error.exception.status_code,409)
        self.assertEqual(self.count,0)

    def test_auto_cost_fixed_and_custom(self):
        def sizing(*fields):
            return Sizing(a,dict(fields=list(fields)))
        options = sizing(dict(key='ratio',options=['1:1','3:2','16:9']),
                         dict(key='resolution',options=['1k','4k']))
        p = options.plan((2556,1373),self.auto_source())
        self.assertEqual((p['tile'],p['count'],p['overlap']),([1536,1024],4,128))
        p = options.plan((2556,1373),self.auto_source(resolution='4k',aspect_ratio='1:1'))
        self.assertEqual((p['tile'],p['overlap']),([4096,4096],512))
        p = sizing(dict(key='size',options=['1024x768'])).plan((500,500),self.auto_source(overlap=77))
        self.assertEqual((p['tile'],p['overlap'],p['estimated']),([1024,768],77,False))
        p = sizing(dict(key='width',min=512,max=896,step=32),
                   dict(key='height',min=512,max=896,step=32)).plan((500,500),self.auto_source(aspect_ratio='1:1'))
        self.assertEqual(p['tile'],[896,896])
        fixed = sizing(dict(key='width',default=1152),dict(key='height',default=768))
        self.assertEqual(fixed.choices()['ratios'],[])
        self.assertEqual(fixed.plan((500,500),self.auto_source())['tile'],[1152,768])
        string_size = Sizing(a,{'display':{'size_string':{'multiple':16},'ratio_grid':['1:1']},
            'fields':[dict(key='size',type='STRING',default='1536x1536',description='multiple of 16')]})
        self.assertEqual(string_size.plan((500,500),self.auto_source())['tile'],[1536,1536])

    async def test_online_pipeline_with_stubbed_provider(self):
        self.s.width = self.s.height = 1024
        preview = await self.service.preview(self.s, self.req)
        self.assertEqual(preview['count'], 1)
        body = Submission(**self.s.model_dump(), node_id='dest', prompt='fix', version=preview['version'])
        refs = []

        async def echo(prompt, size, quality, model, inputs, *args):
            refs.extend(inputs)
            value = Path(a.local_media_path_from_url(inputs[0]['url'])).read_bytes()
            return {'type':'b64','value':base64.b64encode(value).decode()}, {}

        with patch.multiple(a, build_online_image_result=self.build,
                            get_api_provider=Mock(return_value={'id':'mock','image_models':['test']}),
                            generate_ai_image=echo, save_to_history=Mock()) as _:
            job = await self.wait(await self.service.submit(body, self.req))
            a.save_to_history.assert_not_called()
        self.assertEqual(len(refs), 1)
        self.assertEqual(job['status'], 'succeeded')
        self.assertEqual(self.count, 1)
        self.assertEqual(self.finished.call_args.args[1], 'succeeded')
        with Image.open(a.local_media_path_from_url(job['result']['images'][0])) as result:
            self.assertEqual(result.tobytes(),self.im.tobytes())

    async def test_acl_and_inputs(self):
        self.user['id']='viewer'
        with self.assertRaises(HTTPException):
            await self.submit()
        self.user['id']='u'
        self.cap['fields']=[]
        with self.assertRaises(HTTPException):
            await self.submit()
        self.assertEqual(self.count,0)

    async def test_deleted_target(self):
        job = await self.submit()
        canvas = a.load_canvas(self.s.canvas_id)
        canvas['nodes'].pop()
        a.save_canvas(canvas)
        await self.wait(job)
        self.assertEqual(len(a.load_canvas(self.s.canvas_id)['nodes']),1)
        self.assertEqual(self.count,0)

    async def test_recompose_no_new_calls(self):
        with patch('canvas_tile_repair.tiles.merge',side_effect=OSError('full disk')):
            job = await self.wait(await self.submit())
        self.assertEqual(job['status'],'failed')
        restored = await self.service.list_jobs(self.s.canvas_id, self.req)
        self.assertEqual(restored['dest']['id'],job['id'])
        self.user['api_profile_id']='different'
        with self.assertRaises(HTTPException):
            await self.service.retry(job['id'],self.req)
        self.user['api_profile_id']='group'
        new = await self.service.retry(job['id'],self.req)
        with self.assertRaises(HTTPException):
            await self.service.retry(job['id'],self.req)
        self.assertEqual((await self.wait(new))['status'],'succeeded')
        self.assertEqual(self.count,6)

    async def test_restart_marks_running_uncertain(self):
        import time
        a.canvas_task_create(dict(id='old',type='tile-repair',created_at=time.time(),
            status='running',blocks=[{'state':'done'},{'state':'running'},{'state':'queued'}]))
        with patch.object(a,'usage_events',return_value=[]):
            a.recover_canvas_tasks_after_restart()
        item = a.canvas_task_get('old')
        self.assertEqual([x['state'] for x in item['blocks']],['done','unknown','queued'])
        self.assertEqual(item['status'],'failed')
        self.assertEqual(self.count,0)

    async def test_ambiguous_timeout_is_not_reposted(self):
        async def timeout(*args, **kwargs):
            raise asyncio.TimeoutError()
        with patch.object(a,'build_online_image_result',timeout):
            job = await self.wait(await self.submit())
        self.assertTrue(all(b['state']=='unknown' for b in job['blocks']))
        second = await self.wait(await self.service.retry(job['id'],self.req))
        self.assertEqual(second['status'],'failed')
        self.assertEqual(self.count,6)

    async def test_recovery_queries_original_scope(self):
        a.canvas_task_create(dict(id='tile_a',user_id='u',api_profile_id='group',status='failed',
            upstream_task_id='up',usage_event_id='event'))
        block = dict(state='unknown',child='tile_a')
        scope = dict(api_profile_id='group',usage_event_id='event')
        with patch.object(a,'upstream_task_scope_for_request',return_value=scope), patch.object(
                a,'query_image_task',AsyncMock(return_value={'images':['/assets/src.png']})) as query:
            await self.service.recover(block,dict(user_id='u',api_profile_id='group',provider_id='mock'),self.req)
            self.assertEqual(query.await_count,1)
        self.assertEqual(block['state'],'done')
        self.assertEqual(self.count,0)
