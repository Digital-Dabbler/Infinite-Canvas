"""Canvas-bound tile batches. Only the aggregate task can publish a node."""
import asyncio
import hashlib
import os
import time
import uuid
from pathlib import Path
from typing import Literal, Optional

from fastapi import HTTPException, Request
from pydantic import BaseModel, Field
from PIL import Image

import tile_repair as tiles
import local_repair as local
from tile_sizing import Sizing


class Source(BaseModel):
    thinking_level: Literal['minimal','medium','high'] = 'medium'
    region: Optional[tuple[int,int,int,int]] = None
    context: int = Field(default=50, ge=0, le=200)
    feather: int = Field(default=16, ge=0, le=128)
    canvas_id: str = Field(min_length=1)
    source_id: str = Field(min_length=1)
    url: str = Field(min_length=1)
    mp: float = Field(default=4, ge=0, le=32)
    provider_id: str = ''
    model: str = ''
    aspect_ratio: str = 'auto'
    resolution: str = ''
    count: Optional[int] = Field(default=None,ge=1,le=64)
    columns: int = Field(default=0,ge=0,le=64)
    overlap_percent: float = Field(default=20.0,ge=0,le=50)
    overlap: Optional[int] = Field(default=None, ge=0, le=4095)
    # Only historical repair submissions contain explicit tile dimensions.
    width: Optional[int] = Field(default=None, ge=256, le=2048)
    height: Optional[int] = Field(default=None, ge=256, le=2048)


class Submission(Source):
    mask_png: str = Field(default='', max_length=24_000_000, exclude=True)
    node_id: str = Field(min_length=1)
    version: str
    restore: bool = True
    tolerance: bool = False
    model: str = Field(min_length=1)
    provider_id: str = Field(min_length=1)
    prompt: str = Field(min_length=1, max_length=16000)


def inspect_source(path, body, sizing=None):
    try:
        with Image.open(path) as image:
            size = image.size
            if image.getexif().get(274) in (5, 6, 7, 8):
                size = size[::-1]
            if body.region:
                plan = local.plan(size, body)
            elif sizing:
                plan = sizing.plan(size,body)
            else:
                plan = tiles.layout(size, body.mp, body.width, body.height, body.overlap)
        digest = hashlib.sha256(repr(plan).encode())
        if sizing:
            digest.update(repr((body.provider_id,body.model,body.aspect_ratio,body.resolution)).encode())
        with open(path, 'rb') as stream:
            for chunk in iter(lambda: stream.read(1024*1024), b''):
                digest.update(chunk)
        return dict(plan, version=digest.hexdigest())
    except (ValueError, OSError, Image.DecompressionBombError) as exc:
        if str(exc)=='empty_tile':
            raise HTTPException(422,'empty_tile')
        raise HTTPException(422, 'Invalid image or tile limits (64 tiles maximum)')


def model_options(capability, plan):
    fields = capability.get('fields') or []
    images = [f for f in fields if f.get('type') == 'IMAGE']
    if (not images or sum(bool(f.get('required')) for f in images) > 1
            or any(f.get('required') and f.get('type') in ('VIDEO', 'AUDIO') for f in fields)):
        raise HTTPException(422, 'Model requires different inputs')
    w, h = plan.get('request_size',plan['tile'])
    settings = dict(size=f'{w}x{h}', model_params={})
    for f in fields:
        key = f.get('key')
        options = [str(o.get('value') if isinstance(o, dict) else o) for o in (f.get('options') or [])]
        if key == 'resolution' and 'explicit' not in plan:
            settings['resolution'] = next((s for s in options if s.lower() == '1k'), str(f.get('default') or ''))
        if key in ('aspectRatio', 'aspect_ratio', 'ratio') and 'explicit' not in plan:
            ratios = [s for s in options if ':' in s and all(x.isdigit() and int(x) for x in s.split(':'))]
            if ratios:
                settings['aspect_ratio'] = min(ratios, key=lambda s: abs(int(s.split(':')[0])/int(s.split(':')[1])-w/h))
        if key == 'seed':
            settings['model_params']['seed'] = 123456
        if key in ('numImages', 'num_images', 'num_outputs', 'imageCount', 'n'):
            if (f.get('min') or 1) > 1 or (options and '1' not in options):
                raise HTTPException(422, 'Model cannot return a single image')
            settings['model_params'][key] = 1
    if 'explicit' in plan:
        settings['resolution'] = '__custom_dimensions__' if plan['explicit'] else plan['resolution']
        settings['aspect_ratio'] = plan['aspect_ratio']
    if 'thinkingLevel' in plan:
        settings['model_params'].update(thinkingLevel=plan['thinkingLevel'], outputFormat='png')
    return settings


async def dispatch(indices, work, stopped, limit=6):
    pending = iter(indices)

    async def worker():
        while not stopped():
            index = next(pending, None)
            if index is None:
                break
            await work(index)

    results = await asyncio.gather(*(worker() for _ in range(limit)), return_exceptions=True)
    for result in results:
        if isinstance(result, BaseException):
            raise result


def repair_history_settings(submission, plan):
    local_mode = plan.get('local')
    keys = ('context', 'feather', 'thinking_level') if local_mode else ('overlap_percent', 'restore')
    data = {k: submission[k] for k in (*keys, 'provider_id', 'model', 'tolerance') if k in submission}
    data.update(apiKind='image', repairMode='local' if local_mode else 'tiles',
                aspect_ratio=plan.get('aspect_ratio') or submission.get('aspect_ratio'),
                resolution=plan.get('resolution') or submission.get('resolution'),
                tile=plan.get('tile'), count=plan.get('count'))
    if not local_mode:
        data.update(columns=len(plan.get('xs', [])), rows=len(plan.get('ys', [])))
    return data


def repair_error(blocks):
    labels = {'invalidParams': '参数校验失败', 'maskUpload': '遮罩处理或上传失败',
              'inputUpload': '底图上传失败', 'upstreamFailed': '平台生成失败',
              'unconfirmed': '提交结果待核对，请勿重复提交', 'rejected': '提交被拒绝',
              'rateLimited': '请求过于频繁', 'tooLarge': '上传内容过大',
              'endpointMissing': '找不到模型接口', 'authDenied': '平台拒绝访问'}
    for block in blocks:
        diag = block.get('diagnostic') or {}
        if diag and block.get('state') in ('unknown', 'failed'):
            parts = [labels.get(diag.get('issue'), '修复失败'), diag.get('detail')]
            if diag.get('code'):
                parts.append('RunningHub ' + str(diag['code']))
            if diag.get('http', 200) >= 400:
                parts.append('HTTP ' + str(diag['http']))
            return ' · '.join(filter(None, parts))
    return 'Incomplete tile repair'


def restore_repair_history(canvas, user_id, lookup):
    # Read-only enrichment for older failed runs still held in the task store.
    for log in canvas.get('logs') or []:
        if not isinstance(log, dict) or log.get('error') != 'Incomplete tile repair':
            continue
        tid = str(log.get('local_task_id') or '')
        if not tid.startswith('repair_'):
            continue
        task = lookup(tid) or {}
        binding = task.get('canvas_binding') or {}
        if (task.get('type') != 'tile-repair' or task.get('user_id') != user_id
                or binding.get('canvas_id') != canvas.get('id') or binding.get('node_id') != log.get('nodeId')):
            continue
        submission = task.get('submission') or {}
        log['error'] = repair_error(task.get('blocks') or [])
        if submission:
            log['prompt'] = submission.get('prompt', '')
            log['runSettings'] = repair_history_settings(submission, task.get('plan') or {})


class Repair:
    def __init__(self, api):
        self.api = api
        self.active = set()
        self.cancelled = set()
        self.capacity = asyncio.Semaphore(2)

    def source(self, body, request):
        a = self.api
        user = a.require_authenticated(request)
        canvas = a.load_canvas(body.canvas_id)
        a.require_canvas_access(canvas, user, 'editor')
        if not a.canvas_node_contains_media(canvas, body.url, body.source_id):
            raise HTTPException(404, 'Source unavailable')
        path = a.local_media_path_from_url(body.url)
        if not path or not os.path.isfile(path) or Path(path).suffix.lower() not in {
                '.png', '.jpeg', '.jpg', '.webp', '.bmp', '.gif', '.tif', '.tiff', '.avif'}:
            raise HTTPException(422, 'Local image required')
        return path, canvas

    async def choices(self, provider_id: str, model: str, request: Request):
        cap = await self.api.image_model_capabilities(request, provider_id, model)
        return Sizing(self.api, cap).choices()

    async def preview(self, body: Source, request: Request):
        path, _ = self.source(body, request)
        if body.region and body.model not in local.NANO_EDIT_MODELS:
            raise HTTPException(422, 'Unsupported local repair model')
        sizing = None
        if body.count is not None or body.width is None or body.height is None or body.overlap is None:
            if not body.provider_id or not body.model:
                raise HTTPException(422, 'Model required')
            cap = await self.api.image_model_capabilities(request, body.provider_id, body.model)
            sizing = Sizing(self.api, cap)
        return await asyncio.to_thread(inspect_source, path, body, sizing)

    def latest(self, canvas_id, user_id):
        a = self.api
        with a.CANVAS_TASK_LOCK:
            items = list(a.load_canvas_tasks().values())
        return {t['canvas_binding']['node_id']: t for t in items
                if t.get('type') == 'tile-repair' and t.get('user_id') == user_id
                and t['canvas_binding']['canvas_id'] == canvas_id}

    def public(self, job):
        data = {k: job.get(k) for k in ('id', 'status', 'plan', 'error', 'result', 'cancelled')}
        data['tolerance'] = job['submission'].get('tolerance', False)
        data['blocks'] = [{k: b[k] for k in ('state', 'url', 'actual', 'deviation') if k in b} for b in job['blocks']]
        if job['plan'].get('local') and job['status'] == 'failed':
            block = job['blocks'][0]
            if block.get('diagnostic'):
                data['diagnostic'] = block['diagnostic']
            if block['state'] == 'unknown':
                child = self.api.canvas_task_get(block.get('child'))
                data['can_check'] = bool(child and (child.get('upstream_task_id') or child.get('status') == 'succeeded'))
        return data

    async def list_jobs(self, canvas_id: str, request: Request):
        a = self.api
        user = a.require_authenticated(request)
        canvas = a.load_canvas(canvas_id)
        a.require_canvas_access(canvas, user, 'editor')
        present = {n['id'] for n in canvas.get('nodes', [])}
        return {node: self.public(job) for node, job in self.latest(canvas_id, user['id']).items()
                if node in present and job['status'] != 'succeeded' and not job.get('cancelled')}

    def owned(self, task_id, request):
        a = self.api
        item = a.canvas_task_get(task_id)
        user = a.require_authenticated(request)
        if item.get('type') != 'tile-repair' or item.get('user_id') != user['id']:
            raise HTTPException(404, 'Unknown repair')
        b = item['canvas_binding']
        a.require_canvas_access(a.load_canvas(b['canvas_id']), user, 'editor')
        if self.latest(b['canvas_id'], user['id'])[b['node_id']]['id'] != task_id:
            raise HTTPException(409, 'Superseded')
        return item

    async def status(self, task_id: str, request: Request):
        return self.public(self.owned(task_id, request))

    async def cancel(self, task_id: str, request: Request):
        job = self.owned(task_id, request)
        if job['status'] in ('queued', 'running'):
            self.cancelled.add(task_id)
            self.api.canvas_task_update(task_id, {'cancelled': True})
        return {'ok': True}

    async def submit(self, body: Submission, request: Request):
        return await self.start(body, request)

    async def retry(self, task_id: str, request: Request):
        job = self.owned(task_id, request)
        if job['status'] != 'failed' or job.get('cancelled'):
            raise HTTPException(409, 'Not retryable')
        if self.api.request_api_profile(request)['id'] != job['api_profile_id']:
            raise HTTPException(403, 'Profile changed')
        if self.public(job).get('can_check') is False:
            raise HTTPException(409, 'No upstream task ID; do not resubmit')
        return await self.start(Submission(**job['submission']), request, job)

    async def accept(self, task_id: str, request: Request):
        job = self.owned(task_id, request)
        if self.api.request_api_profile(request)['id'] != job['api_profile_id']:
            raise HTTPException(403, 'Profile changed')
        states = {b['state'] for b in job['blocks']}
        if (job['status'] != 'failed' or job.get('cancelled') or not job['submission'].get('tolerance')
                or 'mismatch' not in states or states - {'done', 'mismatch'}):
            raise HTTPException(409, 'Cannot merge')
        return await self.start(Submission(**job['submission']), request, job, accept=True)

    async def start(self, body, request, prior=None, accept=False):
        a = self.api
        user = a.require_authenticated(request)
        profile = a.request_api_profile(request)
        path, _ = self.source(body, request)
        if body.region and not prior and body.model not in local.NANO_EDIT_MODELS:
            raise HTTPException(422, 'Unsupported local repair model')
        cap = await a.image_model_capabilities(request, body.provider_id, body.model)
        legacy = body.count is None and body.width is not None and body.height is not None and body.overlap is not None
        sizing = None if legacy else Sizing(a, cap)
        plan = await asyncio.to_thread(inspect_source, path, body, sizing)
        if body.version != plan['version']:
            raise HTTPException(409, 'Preview changed')
        options = model_options(cap, plan)
        mask = None
        if body.region:
            if prior:
                if not Path(a.output_path_for(prior['local_mask'], 'input')).is_file():
                    raise HTTPException(409, 'Mask unavailable')
            else:
                try:
                    mask = await asyncio.to_thread(local.decode_mask, body.mask_png, plan)
                except (OSError, ValueError, Image.DecompressionBombError):
                    raise HTTPException(422, 'Invalid mask')
                body.mask_png = ''
        provider = a.resolve_upstream_context(request, body.provider_id).provider
        await a.ensure_runninghub_prompt_capability(provider, body.model, body.prompt)
        if not body.prompt.strip() or len(body.prompt) > a.ONLINE_IMAGE_PROMPT_MAX_LENGTH:
            raise HTTPException(422, 'Invalid prompt')
        _, canvas = self.source(body, request)
        target = next((n for n in canvas['nodes'] if n.get('id') == body.node_id), None)
        existing = self.latest(body.canvas_id, user['id']).get(body.node_id)
        key = (body.canvas_id, body.node_id)
        if (not target or target.get('type') != 'smart-image-generation'
                or target.get('images') or target.get('pendingTasks') or key in self.active
                or body.node_id == body.source_id or (existing or {}).get('id') != (prior or {}).get('id')):
            raise HTTPException(409, 'Target changed')
        tid = 'repair_' + uuid.uuid4().hex
        mask_name = (prior or {}).get('local_mask', '')
        if mask is not None:
            mask_name = tid + '_mask.png'
        binding = dict(canvas_id=body.canvas_id, node_id=body.node_id, batch_id=tid, batch_index=0)
        blocks = [dict(x) for x in prior['blocks']] if prior else [dict(state='queued') for _ in range(plan['count'])]
        if accept:
            for block in blocks:
                if block['state'] == 'mismatch':
                    block.update(state='done', accepted=True)
            if len(blocks) != plan['count'] or any(b['state'] != 'done' or not b.get('url') for b in blocks):
                raise HTTPException(409, 'Incomplete tiles')
        job = a.canvas_task_create(dict(id=tid, type='tile-repair', canvas_binding=binding,
            user_id=user['id'], api_profile_id=profile['id'], provider_id=body.provider_id,
            model=body.model, status='queued', created_at=time.time(), updated_at=time.time(),
            submission=body.model_dump(), blocks=blocks, plan=plan, error='', local_mask=mask_name))
        bound = a.register_bound_canvas_task(job, {
            'nodeType': 'smart-image-generation',
            'refs': [{'url':body.url, 'kind':'image', 'nodeId':body.source_id}],
            'prompt': body.prompt,
            'settings': repair_history_settings(job['submission'], plan)
        })
        if not bound:
            a.canvas_task_update(tid, dict(status='failed', error='Binding failed'))
            raise HTTPException(409, 'Binding failed')
        self.active.add(key)
        asyncio.create_task(self.run(job, body, path, request, options, sizing, mask))
        await a.broadcast_bound_canvas_node(tid, bound)
        return self.public(job)

    def authorize(self, job, request):
        a = self.api
        user = a.authenticated_user(request)
        if not user or user['id'] != job['user_id']:
            raise HTTPException(403, 'Session expired')
        request.state.user = user
        profile = a.request_api_profile(request)
        if profile['id'] != job['api_profile_id']:
            raise HTTPException(403, 'Profile changed')
        provider = a.provider_from_api_profile(profile, job['provider_id'], allow_default=False)
        if job['model'] not in a.model_list_from_values(provider.get('image_models') or []):
            raise HTTPException(403, 'Model unavailable')
        b = job['canvas_binding']
        canvas = a.load_canvas(b['canvas_id'])
        a.require_canvas_access(canvas, user, 'editor')
        if not any(n.get('id') == b['node_id'] and any(p.get('taskId') == job['id']
                   for p in n.get('pendingTasks', [])) for n in canvas.get('nodes', [])):
            raise HTTPException(409, 'Target removed')

    def output(self, result):
        a = self.api
        items = a.canvas_task_output_items({}, result)
        if len(items) != 1 or not a.local_media_path_from_url(items[0]['url']):
            raise ValueError('Expected one local image')
        return items[0]['url']

    async def recover(self, block, job, request):
        a = self.api
        child = a.canvas_task_get(block.get('child'))
        if (not child or child.get('api_profile_id') != job['api_profile_id']
                or child.get('user_id') != job['user_id']):
            return
        if child.get('status') == 'succeeded':
            block.update(state='done', url=self.output(child['result']))
            return
        upstream = child.get('upstream_task_id')
        if not upstream:
            return
        scope = a.upstream_task_scope_for_request(request, upstream, provider_id=job['provider_id'])
        if scope.get('api_profile_id') != job['api_profile_id'] or scope.get('usage_event_id') != child['usage_event_id']:
            raise HTTPException(409, 'Upstream context changed')
        token = a.ACTIVE_CANVAS_TASK_ID.set(child['id'])
        try:
            if child.get('jimeng'):
                result = await a.jimeng_query_media(a.JimengQueryMediaRequest(submit_id=upstream), request)
                if result.get('status') in ('succeeded', 'failed'):
                    a.finish_scoped_usage_event(scope, result['status'])
                result['images'] = result.get('urls', [])
            else:
                result = await a.query_image_task(a.ImageTaskQueryRequest(
                    task_id=upstream, provider_id=job['provider_id']), request)
        finally:
            a.ACTIVE_CANVAS_TASK_ID.reset(token)
        if result.get('status') == 'failed':
            block.update(state='failed')
            if job.get('plan', {}).get('local'):
                block['diagnostic'] = {'issue': 'upstreamFailed'}
        elif result.get('images') or result.get('image_items'):
            block.update(state='done', url=self.output(result))
            a.canvas_task_update(child['id'], dict(status='succeeded', result={'images':[block['url']]}))

    async def generate(self, job, block, body, request, options, url, stopped, save):
        a = self.api
        payload = a.OnlineImageRequest(prompt=body.prompt, model=body.model, provider_id=body.provider_id,
            reference_images=[a.AIReference(url=url, kind='image', name='tile.png',
                role='local-repair' if body.region else '',
                mask_url=a.output_url_for(job['local_mask'],'input') if body.region else '')], n=1, **options)
        for attempt in range(181):
            if stopped():
                return
            self.authorize(job, request)
            try:
                event = a.begin_usage_event(request, 'image', body.provider_id, body.model,
                    dict(size=payload.size, entry='tile-repair', count=1, quantity=1,
                         resolution=payload.resolution or payload.size, promptChars=len(body.prompt)))
                break
            except HTTPException as exc:
                if exc.status_code != 429 or '并发' not in str(exc.detail) or attempt == 180:
                    raise
                await asyncio.sleep(2)
        cid = 'tile_' + uuid.uuid4().hex
        token = a.ACTIVE_CANVAS_TASK_ID.set(cid)
        try:
            a.canvas_task_create(dict(id=cid, type='tile-child', status='running', created_at=time.time(),
                updated_at=time.time(), user_id=job['user_id'], api_profile_id=job['api_profile_id'],
                provider_id=body.provider_id, model=body.model, usage_event_id=event['id']))
            block.pop('url',None)
            block.pop('diagnostic', None)
            block.update(state='running', child=cid)
            save()
            result = await asyncio.wait_for(a.build_online_image_result(payload, job['api_profile_id'], job['user_id'], intermediate=True), 1800)
            output = self.output(result)
            a.canvas_task_update(cid, dict(status='succeeded', result={'images': [output]}))
            block.update(state='done', url=output)
            a.finish_usage_event(event, 'succeeded', raw_usage=result.get('raw_usage'))
        except Exception as exc:
            code = getattr(exc, 'status_code', 0)
            unknown = (not isinstance(exc, HTTPException) or code in (408, 502, 504)
                       or getattr(exc, 'recovery_available', False))
            if body.region:
                child = a.canvas_task_get(cid) or {}
                has_id = bool(child.get('upstream_task_id') or getattr(exc, 'upstream_task_id', ''))
                unknown = not getattr(exc, 'repair_terminal', False) and (
                    has_id or unknown or code >= 500 or code == 409
                )
                issue = getattr(exc, 'repair_issue', None)
                if not issue:
                    issue = 'unconfirmed' if unknown else 'rejected'
                diagnostic = {'issue': issue}
                if getattr(exc, 'repair_detail', ''):
                    diagnostic['detail'] = exc.repair_detail
                if getattr(exc, 'repair_http', None):
                    diagnostic['http'] = exc.repair_http
                if getattr(exc, 'repair_code', None):
                    diagnostic['code'] = exc.repair_code
                block['diagnostic'] = diagnostic
            block.update(state='unknown' if unknown else 'failed')
            if isinstance(exc, a.JimengPendingError):
                a.capture_canvas_upstream_task(a.get_api_provider(body.provider_id, job['api_profile_id']), exc.submit_id)
                a.canvas_task_update(cid, {'jimeng': True})
            elif getattr(exc, 'upstream_task_id', '') and not a.canvas_task_get(cid).get('upstream_task_id'):
                provider = a.get_api_provider(body.provider_id, job['api_profile_id'])
                wallet = (body.provider_id == 'runninghub'
                          and not a.runninghub_entry_config_from_model(provider, body.model))
                a.capture_canvas_upstream_task(provider, exc.upstream_task_id,
                                               'runninghub_wallet' if wallet else 'api_key',
                                               {'use_wallet': wallet, 'model': body.model})
            reason = 'Pending verification' if unknown else 'Generation failed'
            if body.region:
                reason += ': ' + ' '.join(f'{k}={v}' for k, v in diagnostic.items())
            a.canvas_task_update(cid, dict(status='failed', error=reason))
            a.finish_usage_event(event, 'pending_verification' if unknown else 'failed', reason)
        finally:
            a.ACTIVE_CANVAS_TASK_ID.reset(token)
            save()

    async def run(self, job, body, path, request, options, sizing, mask=None):
        a = self.api
        tid = job['id']
        plan, blocks = job['plan'], job['blocks']
        mask_path = Path(a.output_path_for(job['local_mask'],'input')) if body.region else None
        output_limit = 8192**2 if body.region and body.model in local.NANO_EDIT_MODELS and body.resolution == '8K' else 48_000_000
        error, result = '', None
        halted = False

        def stopped():
            return halted or tid in self.cancelled

        def save():
            a.canvas_task_update(tid, {'blocks': [dict(b) for b in blocks]})

        def compose():
            def load(i):
                output = a.local_media_path_from_url(blocks[i]['url'])
                if 'boxes' in plan:
                    return tiles.restore(output, plan['tile'], body.tolerance, blocks[i].get('accepted', False), output_limit)
                return tiles.read(output, plan['tile'])
            if body.region:
                if inspect_source(path,body,sizing)['version'] != body.version:
                    raise ValueError('Source changed')
                out = local.compose(path,mask_path,load(0),plan)
            else:
                out = tiles.merge(plan, load)
            if body.restore and out.size != tuple(plan['original']):
                out = out.resize(plan['original'], Image.Resampling.LANCZOS)
            name = tid + '.png'
            out.save(a.output_path_for(name))
            return {'images': [a.output_url_for(name)]}

        async def work(i):
            nonlocal halted, error
            block = blocks[i]
            name = f'{tid}_{i}.png'
            temp = Path(a.output_path_for(name, 'input'))
            try:
                self.authorize(job, request)
                if block['state'] in ('unknown', 'running'):
                    block.update(state='unknown')
                    await self.recover(block, job, request)
                    return
                def write_crop():
                    tiles.split(image, plan, i).save(temp)
                    return temp.stat().st_size
                crop_bytes = await asyncio.to_thread(write_crop)
                if body.region and body.model in local.NANO_EDIT_MODELS and crop_bytes > 15*1024**2:
                    error = 'Local crop exceeds 15 MB'
                    block.update(state='failed')
                    return
                await self.generate(job, block, body, request, options, a.output_url_for(name, 'input'), stopped, save)
            except HTTPException as exc:
                halted = True
                error = 'Repair paused: ' + str(exc.status_code)
            except Exception:
                if block['state'] != 'unknown':
                    block.update(state='failed')
            finally:
                if 'boxes' in plan and block['state']=='done':
                    try:
                        path_out = a.local_media_path_from_url(block['url'])
                        actual = await asyncio.to_thread(tiles.inspect_output, path_out, output_limit)
                        block.update(actual=actual, deviation=tiles.deviation(actual, plan['tile']))
                        if not tiles.allowed(actual, plan['tile'], body.tolerance):
                            block.update(state='mismatch')
                    except (OSError, ValueError, TypeError, Image.DecompressionBombError):
                        block.update(state='failed')
                await asyncio.to_thread(temp.unlink, missing_ok=True)
                save()

        try:
            async with self.capacity:
                if mask is not None:
                    await asyncio.to_thread(mask.save,mask_path)
                    mask.close()
                a.canvas_task_update(tid, {'status': 'running'})
                self.authorize(job, request)
                verify = [i for i, b in enumerate(blocks) if b['state'] in ('unknown', 'running')]
                pending = [i for i, b in enumerate(blocks) if b['state'] in ('queued', 'failed', 'mismatch')]
                if verify:
                    # The check-status action never submits a new billable request.
                    await dispatch(verify, work, stopped)
                elif pending and not stopped():
                    image = await asyncio.to_thread(tiles.read, path, plan['size'])
                    image = await asyncio.to_thread(tiles.padded, image, plan)
                    if (await asyncio.to_thread(inspect_source, path, body, sizing))['version'] != body.version:
                        raise ValueError('Source changed')
                    limit = max(1, min(6, (32*1024**2) // (plan['tile'][0]*plan['tile'][1])))
                    await dispatch(pending, work, stopped, limit)
                    del image
                if not stopped() and all(b['state'] == 'done' for b in blocks):
                    result = await asyncio.to_thread(compose)
                    self.authorize(job, request)
                elif any(b['state']=='mismatch' for b in blocks):
                    error = 'Tile aspect mismatch'
                elif not error:
                    error = repair_error(blocks)
        except Exception:
            error = 'Repair interrupted'
        finally:
            if tid in self.cancelled:
                error = 'Cancelled'
            if error:
                result = None
            self.active.discard((body.canvas_id, body.node_id))
            self.cancelled.discard(tid)
            a.canvas_task_update(tid, dict(status='failed' if error else 'succeeded', error=error,
                                          result=result, submission=job['submission'] if error else {}))
            canvas = a.finalize_bound_canvas_task(tid, result, error)
            if canvas:
                await a.broadcast_bound_canvas_node(tid, canvas)
            if not error or job.get('cancelled') or error == 'Cancelled':
                await asyncio.to_thread(self.cleanup, blocks)
                if mask_path:
                    await asyncio.to_thread(mask_path.unlink,missing_ok=True)

    def cleanup(self, blocks):
        # Never delete an adapter's existing asset or a user's source.
        root = Path(self.api.OUTPUT_OUTPUT_DIR).resolve()
        for block in blocks:
            path = self.api.local_media_path_from_url(block.get('url', ''))
            if not path:
                continue
            file = Path(path)
            if file.parent.resolve() == root and file.name.startswith('repairpart_' + block['child'] + '_'):
                file.unlink(missing_ok=True)


def install(api):
    service = Repair(api)
    root = '/api/canvas-tile-repairs'
    api.app.post(root + '/preview')(service.preview)
    api.app.get(root + '/options')(service.choices)
    api.app.post(root)(service.submit)
    api.app.get(root)(service.list_jobs)
    api.app.get(root + '/{task_id}')(service.status)
    api.app.post(root + '/{task_id}/accept')(service.accept)
    api.app.post(root + '/{task_id}/retry')(service.retry)
    api.app.post(root + '/{task_id}/cancel')(service.cancel)
