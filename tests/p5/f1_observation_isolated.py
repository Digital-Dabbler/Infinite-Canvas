# -*- coding: utf-8 -*-
"""P5 F1 隔离观察夹具：只供本地合成测试，不接入生产任务路径。

本模块不访问网络、配置、画布、数据库或密钥。它只把调用方注入的请求构造
结果在指定的一次模拟任务上开启识别，并在普通解析前返回脱敏结构摘要。
它不代表真实上游字段、真实调用或真实任务服务已经存在。
"""

from __future__ import annotations

from typing import Any, Callable, Dict, Sequence

from tools.psd_text_probe_offline import summarize_result_structure


class ObservationRefused(RuntimeError):
    """只用固定错误码拒绝；不携带原始请求、响应、地址或异常正文。"""


class F1Observer:
    """一次性、单任务的隔离观察开关与内存摘要器。"""

    def __init__(
        self,
        *,
        approved_task_id: str,
        target_task_id: str | None = None,
        text_keys: Sequence[str] = ("text",),
        url_keys: Sequence[str] = ("url", "fileUrl", "imageUrl"),
        description_keys: Sequence[str] = ("description",),
        max_depth: int = 16,
    ) -> None:
        if not isinstance(approved_task_id, str) or not approved_task_id:
            raise ValueError("approved_task_id_required")
        if target_task_id is not None and target_task_id != approved_task_id:
            raise ObservationRefused("target_mismatch")
        self._approved_task_id = approved_task_id
        self._text_keys = tuple(text_keys)
        self._url_keys = tuple(url_keys)
        self._description_keys = tuple(description_keys)
        self._max_depth = max_depth
        self._active = True
        self._request_claimed = False
        self._observed = False
        self._error_observed = False

    def _is_target(self, task_id: Any) -> bool:
        return isinstance(task_id, str) and task_id == self._approved_task_id

    def snapshot(self) -> Dict[str, bool]:
        """仅返回状态布尔，不返回任务标识、原响应或异常信息。"""
        return {
            "enabled": self._active,
            "request_claimed": self._request_claimed,
            "observed": self._observed,
            "error_observed": self._error_observed,
        }

    def deactivate(self) -> None:
        """永久停用本观察器；幂等。停用后请求回到关闭，拒绝任何观察。"""
        self._active = False

    def build_body(
        self,
        base_builder: Callable[..., Dict[str, Any]],
        *,
        task_id: Any,
        image_url: str,
        prompt: str = "",
        resolution: str = "auto",
        max_images: int = 30,
        safety_identifier: str = "",
    ) -> Dict[str, Any]:
        """调用真实纯构造函数取得关闭基线；只在获批单任务上复制并改开关。"""
        try:
            baseline = base_builder(
                image_url,
                prompt=prompt,
                resolution=resolution,
                max_images=max_images,
                safety_identifier=safety_identifier,
            )
        except Exception:
            raise ObservationRefused("base_builder_failed") from None
        if not isinstance(baseline, dict) or baseline.get("textRecognition") != "false":
            raise ObservationRefused("baseline_not_closed")
        if not self._active:
            return baseline
        if not self._is_target(task_id):
            return baseline
        if self._request_claimed:
            raise ObservationRefused("duplicate_request")
        experimental = dict(baseline)
        experimental["textRecognition"] = "true"
        self._request_claimed = True
        return experimental

    def _ensure_can_observe(self, task_id: Any) -> None:
        if not self._active:
            raise ObservationRefused("observer_disabled")
        if not self._is_target(task_id):
            raise ObservationRefused("task_not_approved")
        if not self._request_claimed:
            raise ObservationRefused("request_not_claimed")
        if self._observed or self._error_observed:
            raise ObservationRefused("already_observed")

    def observe_success(self, task_id: Any, raw_payload: Any) -> Dict[str, Any]:
        """在普通解析前观察脱敏结构；原值不存储、不打印、不返回。"""
        self._ensure_can_observe(task_id)
        self._observed = True
        try:
            structure = summarize_result_structure(
                raw_payload,
                text_keys=self._text_keys,
                url_keys=self._url_keys,
                description_keys=self._description_keys,
                max_depth=self._max_depth,
            )
        except Exception:
            return {"observed": False, "error_type": "ObservationSanitizeFailed", "message": "<redacted>"}
        return {"observed": True, "structure": structure}

    def observe_error(self, task_id: Any, error: Any) -> Dict[str, Any]:
        """观察失败也仅留异常类型；不返回异常消息、堆栈或原始回包。"""
        self._ensure_can_observe(task_id)
        self._error_observed = True
        error_type = type(error).__name__ if isinstance(error, BaseException) else "Unknown"
        return {"observed": True, "error_type": error_type, "message": "<redacted>"}
