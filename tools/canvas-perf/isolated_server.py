"""在 127.0.0.1 随机端口起一份隔离源码副本，并建四张合成画布。

源码来自 `git archive HEAD`（不是工作区），因此不会带上未提交的本地改动；
数据、素材、凭据全部现生成，不复制仓库里的真实内容。
"""
import argparse
import json
import os
import pathlib
import secrets
import shutil
import socket
import subprocess
import sys
import time

import requests

HERE = pathlib.Path(__file__).resolve().parent
REPO = HERE.parent.parent


def free_port():
    sock = socket.socket()
    sock.bind(("127.0.0.1", 0))
    port = sock.getsockname()[1]
    sock.close()
    return port


def wait_http(url, timeout=120):
    end = time.time() + timeout
    last = None
    while time.time() < end:
        try:
            resp = requests.get(url, timeout=2)
            if resp.status_code < 500:
                return
        except Exception as exc:  # noqa: BLE001 - 只用于等待
            last = exc
        time.sleep(0.3)
    raise RuntimeError(f"隔离服务未就绪: {last}")


def export_source(workdir: pathlib.Path, ref: str = "HEAD"):
    code = workdir / "code"
    stamp = workdir / "source_commit.txt"
    if (code / "main.py").exists() and stamp.exists():
        return stamp.read_text(encoding="utf-8").strip()
    commit = subprocess.run(
        ["git", "rev-parse", ref], cwd=REPO, capture_output=True, text=True, check=True
    ).stdout.strip()
    archive = workdir / "source.tar"
    subprocess.run(["git", "archive", "--format=tar", "-o", str(archive), commit], cwd=REPO, check=True)
    code.mkdir(parents=True, exist_ok=True)
    subprocess.run(["tar", "-xf", str(archive), "-C", str(code)], check=True)
    archive.unlink()
    stamp.write_text(commit + "\n", encoding="utf-8")
    return commit


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--workdir", default=".tmp/canvas-perf")
    parser.add_argument("--ref", default="HEAD", help="git archive 的来源（分支/提交），便于双份对照")
    parser.add_argument("--assets", default="", help="合成素材目录；留空则用 <workdir>/synthetic-assets")
    parser.add_argument("--template", default="", help="大板模板；留空则用 <workdir>/large_canvas_template.json")
    args = parser.parse_args()
    workdir = pathlib.Path(args.workdir).resolve()
    workdir.mkdir(parents=True, exist_ok=True)
    state_path = workdir / "server_state.json"
    if state_path.exists():
        state = json.loads(state_path.read_text(encoding="utf-8"))
        try:
            if requests.get(state["base_url"] + "/static/login.html", timeout=2).status_code == 200:
                print(json.dumps({"already_running": True, "port": state["port"]}, ensure_ascii=False))
                return
        except Exception:  # noqa: BLE001
            pass
        raise SystemExit("发现旧的状态文件但服务不可用；先人工确认再删除，避免误杀进程。")

    commit = export_source(workdir, args.ref)
    code = workdir / "code"
    # 每次全新启动都从干净的运行时数据开始：上一次中断留下的账号/画布会让随机口令登录失败。
    if (code / "data").exists():
        shutil.rmtree(code / "data")
    if (code / "assets").exists():
        shutil.rmtree(code / "assets")
    assets_src = pathlib.Path(args.assets) if args.assets else workdir / "synthetic-assets"
    assets_dst = code / "assets" / "input"
    if assets_src.exists():
        shutil.copytree(assets_src, assets_dst, dirs_exist_ok=True)

    port = free_port()
    password = secrets.token_urlsafe(18)
    env = {
        key: value
        for key, value in os.environ.items()
        if key.upper() not in {"HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY"}
    }
    env.update({
        "ADMIN_USERNAME": "perfadmin",
        "ADMIN_PASSWORD": password,
        "PYTHONDONTWRITEBYTECODE": "1",
        "PYTHONUNBUFFERED": "1",
    })
    log_path = workdir / "server.log"
    log = open(log_path, "w", encoding="utf-8")
    cmd = [
        sys.executable, "-B", "-c",
        "import os,sys; sys.path.insert(0,os.getcwd()); import uvicorn, main; "
        f"uvicorn.run(main.app, host='127.0.0.1', port={port}, log_level='warning', access_log=False)",
    ]
    proc = subprocess.Popen(
        cmd, cwd=code, env=env, stdout=log, stderr=subprocess.STDOUT,
        creationflags=subprocess.CREATE_NEW_PROCESS_GROUP | subprocess.DETACHED_PROCESS,
    )
    base = f"http://127.0.0.1:{port}"
    try:
        wait_http(base + "/static/login.html")
        session = requests.Session()
        session.trust_env = False
        resp = session.post(base + "/api/auth/login", json={"username": "perfadmin", "password": password})
        resp.raise_for_status()
        token = session.cookies.get("studio_session")
        if not token:
            raise RuntimeError("登录后没有拿到会话")
        user = session.get(base + "/api/auth/me").json()["user"]

        def create(title):
            rr = session.post(base + "/api/canvases", json={"title": title, "kind": "smart"})
            rr.raise_for_status()
            return rr.json()["canvas"]["id"]

        ids = {
            "empty": create("测速-空画布"),
            "large": create("测速-300节点800媒体"),
            "download_empty": create("测速-单图下载基线"),
            "download_large": create("测速-大画布单图下载"),
        }
        canvas_dir = code / "data" / "canvases"
        template_path = pathlib.Path(args.template) if args.template else workdir / "large_canvas_template.json"
        template = json.loads(template_path.read_text(encoding="utf-8"))

        def write_canvas(canvas_id, payload):
            path = canvas_dir / f"{canvas_id}.json"
            # 保留 API 建出来的基础字段（id/kind/owner/created_at 等），只覆盖内容键；
            # 整份替换会让服务端读不出这张画布。
            base_payload = json.loads(path.read_text(encoding="utf-8"))
            base_payload.update(payload)
            base_payload.setdefault("logs", [])
            tmp = path.with_suffix(".json.tmp")
            tmp.write_text(json.dumps(base_payload, ensure_ascii=False), encoding="utf-8")
            os.replace(tmp, path)

        for key, title in (("large", "性能实测-大型合成画布"), ("download_large", "性能实测-大画布单图下载")):
            payload = {
                "title": title,
                "viewport": template["viewport"],
                "nodes": template["nodes"],
                "connections": template["connections"],
                "media_catalog": template["media_catalog"],
                "settings": template["settings"],
                "generationSettingsMemory": template["generationSettingsMemory"],
            }
            write_canvas(ids[key], payload)
        write_canvas(ids["download_empty"], {
            "title": "性能实测-单图下载基线",
            "viewport": {"x": 0, "y": 0, "scale": 1},
            "nodes": [{
                "id": "dl-target",
                "type": "smart-image-upload",
                "title": "测速下载目标",
                "x": 300,
                "y": 160,
                "scale": 1,
                "activeImageIndex": 0,
                "images": [{
                    "url": "/assets/input/perf_paste_source.png",
                    "name": "perf_paste_source.png",
                    "kind": "image",
                    "natural_w": 1920,
                    "natural_h": 1080,
                }],
                "created_at": 1760000000000,
            }],
            "connections": [],
            "media_catalog": [{
                "url": "/assets/input/perf_paste_source.png",
                "kind": "image",
                "name": "perf_paste_source.png",
            }],
        })
        for canvas_id in ids.values():
            session.get(base + f"/api/canvases/{canvas_id}").raise_for_status()

        state = {
            "pid": proc.pid,
            "port": port,
            "base_url": base,
            "source_commit": commit,
            "source_commit_note": "git archive HEAD；工作区未提交改动不在副本文内",
            "user_id": user["id"],
            "session_token": token,
            "canvases": ids,
            "code": str(code),
            "log": str(log_path),
            "paste_source": str(code / "assets" / "input" / "perf_paste_source.png"),
        }
        state_path.write_text(json.dumps(state, ensure_ascii=False, indent=2), encoding="utf-8")
        print(json.dumps({
            "pid": proc.pid,
            "port": port,
            "base_url": base,
            "source_commit": commit,
            "canvases": ids,
        }, ensure_ascii=False))
    except Exception:
        proc.kill()
        raise


if __name__ == "__main__":
    main()
