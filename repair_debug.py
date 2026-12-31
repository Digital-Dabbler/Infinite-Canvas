"""Temporary opt-in local repair inspection. Never persist bytes, prompt or signed URLs."""
import asyncio
from pathlib import Path

from fastapi import HTTPException, Request
from fastapi.responses import JSONResponse, Response
from PIL import Image

# All changes run on the application event loop. Keep only a few short-lived runs.
_runs = {}
_LIMIT = 128 * 1024 * 1024
_HEADERS = {'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff'}
_KEYS = ('prompt', 'aspectRatio', 'resolution', 'size', 'quality', 'outputFormat',
         'background', 'complexity', 'thinkingLevel', 'width', 'height')


def begin(child):
    while len(_runs) >= 4:
        _runs.pop(next(iter(_runs)))
    _runs[child] = {'files': {}, 'params': {}, 'missing': []}
    asyncio.get_running_loop().call_later(1800, _runs.pop, child, None)


def _read(path):
    path = Path(path)
    if path.stat().st_size > _LIMIT:
        raise ValueError('Too large')
    with Image.open(path, formats=['PNG','JPEG','WEBP']) as im:
        mime = Image.MIME[im.format]
    return path.read_bytes(), mime


async def file(child, name, path):
    run = _runs.get(child)
    if not run:
        return
    try:
        data,mime = await asyncio.to_thread(_read,path)
        if _runs.get(child) is not run:
            return
        total = sum(len(blob) for r in _runs.values() for blob,_ in r['files'].values())
        if total+len(data) > _LIMIT:
            raise ValueError('Debug memory limit')
        run['files'][name] = data,mime
    except Exception:
        # A diagnostic failure must not turn an edit into a failed generation.
        run['missing'].append(name)


async def inputs(child, body, model, image, mask):
    run = _runs.get(child)
    if not run:
        return
    params = {k:body[k] for k in _KEYS if k in body}
    params.update(model=model, imageUrls=['[input]'] if body.get('imageUrls') else [],
                  maskUrl='[mask]' if body.get('maskUrl') else None)
    run['params'] = params
    await file(child,'input',image)
    await file(child,'mask',mask)


def install(service, root):
    api = service.api

    async def inspect(task_id: str, part: str, request: Request):
        job = service.owned(task_id,request)
        binding = job['canvas_binding']
        canvas = api.load_canvas(binding['canvas_id'])
        if (not job['plan'].get('local') or api.request_api_profile(request)['id'] != job['api_profile_id']
                or not any(n.get('id') == binding['node_id'] for n in canvas['nodes'])):
            raise HTTPException(404)
        child = job['blocks'][0].get('child')
        run = _runs.get(child)
        if part == 'info':
            if not run and not child and job['status'] in ('queued','running'):
                return JSONResponse({'status':job['status'],'files':[]},headers=_HEADERS)
            if run:
                return JSONResponse(dict(status=job['status'],files=list(run['files']),
                                         params=run['params'],missing=run['missing']),headers=_HEADERS)
        if not run or part not in run['files']:
            raise HTTPException(404)
        data,mime = run['files'][part]
        return Response(data, media_type=mime, headers=_HEADERS)

    api.app.get(root+'/{task_id}/debug/{part}')(inspect)
    return inspect
