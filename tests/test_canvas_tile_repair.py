import asyncio
import base64
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch, AsyncMock, Mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from PIL import Image
from fastapi import Request, HTTPException
import main as a
from canvas_tile_repair import Repair, Source, Submission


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
        self.finished = Mock()
        self.build = a.build_online_image_result
        self.cap = {'fields': [{'type':'IMAGE'}]}
        def admit(*args):
            if self.count - self.finished.call_count >= 3:
                raise HTTPException(429, '并发')
            self.count += 1
            return {'id':str(self.count)}

        async def generate(payload, profile, uid, **kwargs):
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
        self.s = Source(canvas_id='c-repair', source_id='src',url='/assets/src.png', width=256,height=256,overlap=32)
        a.save_canvas(dict(id=self.s.canvas_id, owner_user_id='u', editor_user_ids=['u'], sharing_version=1, ownership_state='claimed', kind='smart', title='test',
            nodes=[dict(id='src',images=[dict(url=self.s.url,kind='image')]),
                   dict(id='dest',type='smart-image-generation',images=[])],logs=[],connections=[]))
        self.service = Repair(a)

    async def submit(self):
        preview = await self.service.preview(self.s,self.req)
        self.assertEqual(preview['count'],6)
        body = Submission(**self.s.model_dump(),node_id='dest',provider_id='mock',model='test',prompt='fix',version=preview['version'])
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

    async def test_online_pipeline_with_stubbed_provider(self):
        self.s.width = self.s.height = 1024
        preview = await self.service.preview(self.s, self.req)
        self.assertEqual(preview['count'], 1)
        body = Submission(**self.s.model_dump(), node_id='dest', provider_id='mock',
                          model='test', prompt='fix', version=preview['version'])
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
