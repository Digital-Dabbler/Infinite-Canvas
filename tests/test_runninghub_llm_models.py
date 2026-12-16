"""RunningHub 对话模型实时拉取：区域网关、失败兜底与配置组缓存隔离。"""
import json
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import main


class FakeResponse:
    def __init__(self, payload=None, status_code=200, text=None):
        self.status_code = status_code
        self._payload = payload
        self.text = text if text is not None else (json.dumps(payload) if payload is not None else "")

    def json(self):
        return self._payload


class FakeAsyncClient:
    def __init__(self, responses):
        self.responses = list(responses)
        self.calls = []

    async def __aenter__(self):
        return self

    async def __aexit__(self, exc_type, exc, traceback):
        return False

    async def get(self, url, **kwargs):
        self.calls.append({"url": url, **kwargs})
        return self.responses.pop(0)


class RunningHubLlmModelsTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        main.RUNNINGHUB_MODEL_REGISTRY_CACHE.clear()

    def tearDown(self):
        main.RUNNINGHUB_MODEL_REGISTRY_CACHE.clear()

    async def test_fetch_llm_models_uses_regional_gateway(self):
        for base_url, expected_host in (
            ("https://www.runninghub.ai", "llm.runninghub.ai"),
            ("https://www.runninghub.cn", "llm.runninghub.cn"),
        ):
            with self.subTest(base_url=base_url):
                payload = {"data": [{"id": "openai/gpt-6.1-sol"}, {"id": "google/gemini-3.7-flash"}]}
                client = FakeAsyncClient([FakeResponse(payload)])
                provider = {"id": "runninghub", "base_url": base_url}
                with patch.object(main.httpx, "AsyncClient", return_value=client):
                    items, meta = await main.fetch_runninghub_llm_models(provider)
                self.assertEqual(len(items), 2)
                self.assertEqual(items[0]["output_type"], "chat")
                self.assertEqual(items[0]["name_en"], "openai/gpt-6.1-sol")
                self.assertIn(expected_host, meta["source"])
                self.assertEqual(client.calls[0]["url"], f"https://{expected_host}/v1/models")

    async def test_fetch_llm_models_returns_empty_on_http_error(self):
        client = FakeAsyncClient([FakeResponse(status_code=500, text="upstream error")])
        provider = {"id": "runninghub", "base_url": "https://www.runninghub.ai"}
        with patch.object(main.httpx, "AsyncClient", return_value=client):
            items, meta = await main.fetch_runninghub_llm_models(provider)
        self.assertEqual(items, [])
        self.assertTrue(meta["errors"])
        self.assertIn("HTTP 500", meta["errors"][0])

    async def test_fetch_llm_models_returns_empty_on_html_response(self):
        client = FakeAsyncClient([FakeResponse(text="<html>login</html>")])
        provider = {"id": "runninghub", "base_url": "https://www.runninghub.ai"}
        with patch.object(main.httpx, "AsyncClient", return_value=client):
            items, meta = await main.fetch_runninghub_llm_models(provider)
        self.assertEqual(items, [])
        self.assertTrue(meta["errors"])

    async def test_fetch_llm_models_returns_empty_on_empty_data(self):
        client = FakeAsyncClient([FakeResponse({"data": []})])
        provider = {"id": "runninghub", "base_url": "https://www.runninghub.ai"}
        with patch.object(main.httpx, "AsyncClient", return_value=client):
            items, meta = await main.fetch_runninghub_llm_models(provider)
        self.assertEqual(items, [])
        self.assertIn("empty", meta["errors"][0])

    async def test_registry_merges_live_llm_models(self):
        payload = {"data": [{"id": "openai/gpt-6.1-sol"}, {"id": "google/gemini-3.7-flash"}]}
        client = FakeAsyncClient([FakeResponse(payload)])
        provider = {"id": "runninghub", "base_url": "https://www.runninghub.ai", "_api_profile_id": "p1"}
        with patch.object(main.httpx, "AsyncClient", return_value=client):
            registry, meta = await main.fetch_runninghub_model_registry(provider, include_meta=True)
        chat = [main.runninghub_model_id(i) for i in registry if i.get("output_type") == "chat"]
        self.assertIn("openai/gpt-6.1-sol", chat)
        self.assertIn("google/gemini-3.7-flash", chat)
        self.assertEqual(meta["llm_count"], 2)

    async def test_cache_key_separates_regions(self):
        provider_ai = {"id": "runninghub", "base_url": "https://www.runninghub.ai", "_api_profile_id": "p1"}
        provider_cn = {"id": "runninghub", "base_url": "https://www.runninghub.cn", "_api_profile_id": "p2"}
        with patch.object(main.httpx, "AsyncClient", side_effect=[
            FakeAsyncClient([FakeResponse({"data": [{"id": "openai/gpt-6.1-sol"}]})]),
            FakeAsyncClient([FakeResponse({"data": [{"id": "deepseek/deepseek-v4-flash"}]})]),
        ]):
            ai_registry, _ = await main.fetch_runninghub_model_registry(provider_ai, include_meta=True)
            cn_registry, _ = await main.fetch_runninghub_model_registry(provider_cn, include_meta=True)
        ai_chat = [main.runninghub_model_id(i) for i in ai_registry if i.get("output_type") == "chat"]
        cn_chat = [main.runninghub_model_id(i) for i in cn_registry if i.get("output_type") == "chat"]
        self.assertIn("openai/gpt-6.1-sol", ai_chat)
        self.assertIn("deepseek/deepseek-v4-flash", cn_chat)
        self.assertNotIn("openai/gpt-6.1-sol", cn_chat)

    async def test_payload_uses_live_models_instead_of_fallback(self):
        ids = [f"vendor/model-{i}" for i in range(12)]
        client = FakeAsyncClient([FakeResponse({"data": [{"id": mid} for mid in ids]})])
        provider = {"id": "runninghub", "base_url": "https://www.runninghub.ai", "_api_profile_id": "p1"}
        with patch.object(main.httpx, "AsyncClient", return_value=client):
            result = await main.runninghub_models_payload(provider)
        self.assertEqual(len(result["chat_models"]), 12)
        self.assertEqual(set(result["chat_models"]), set(ids))
        for mid in main.RUNNINGHUB_FALLBACK_CHAT_MODELS:
            self.assertNotIn(mid, result["chat_models"])

    async def test_payload_falls_back_when_upstream_fails(self):
        client = FakeAsyncClient([FakeResponse(status_code=500, text="boom")])
        provider = {"id": "runninghub", "base_url": "https://www.runninghub.ai", "_api_profile_id": "p1"}
        with patch.object(main.httpx, "AsyncClient", return_value=client):
            result = await main.runninghub_models_payload(provider)
        self.assertEqual(set(result["chat_models"]), set(main.RUNNINGHUB_FALLBACK_CHAT_MODELS))


if __name__ == "__main__":
    unittest.main()
