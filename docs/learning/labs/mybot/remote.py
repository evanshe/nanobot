"""OpenAI Chat Completions 非流式适配器，只发送到用户指定的服务。"""
import http.client
import ipaddress
import json
import math
from contextlib import closing
from urllib.parse import urlsplit

from .core import Call, Reply


def _parse_reply(raw: bytes) -> Reply:
    try:
        choice = json.loads(raw)["choices"][0]
        message = choice["message"]
        if choice.get("finish_reason") not in (None, "stop", "tool_calls"):
            raise ValueError
        text = message.get("content")
        text = "" if text is None else text
        calls = []
        for item in message.get("tool_calls") or []:
            if item["type"] != "function":
                raise ValueError
            function = item["function"]
            arguments = json.loads(function["arguments"])
            if not isinstance(arguments, dict):
                raise ValueError
            if not all(isinstance(s, str) and s.strip() for s in (item["id"], function["name"])):
                raise ValueError
            calls.append(Call(item["id"], function["name"], arguments))
        if not isinstance(text, str) or not (text.strip() or calls):
            raise ValueError
        return Reply(text=text, calls=calls)
    except (AttributeError, IndexError, KeyError, TypeError, ValueError):
        raise ValueError("模型未返回完整的文本或有效的工具请求") from None


class RemoteProvider:
    def __init__(self, endpoint: str, model: str, api_key: str, timeout: float = 30):
        url = urlsplit(endpoint)
        host = url.hostname
        if not host or url.username is not None or url.fragment or not url.path:
            raise ValueError("请提供完整的模型端点，不含用户信息或片段")
        if url.scheme == "http":
            host = "127.0.0.1" if host == "localhost" else host
            try:
                local = ipaddress.ip_address(host).is_loopback
            except ValueError:
                local = False
            if not local:
                raise ValueError("明文 HTTP 只能用于回环地址")
        elif url.scheme != "https":
            raise ValueError("远程模型需要 HTTPS")
        if not model.strip() or not api_key or not all("!" <= ch <= "~" for ch in api_key):
            raise ValueError("请检查模型名和 API 密钥")
        if not math.isfinite(timeout) or timeout <= 0:
            raise ValueError("超时时间必须为有限正数")
        self._secure = url.scheme == "https"
        self._host, self._port = host, url.port
        self._target = url.path + ("?" + url.query if url.query else "")
        self._model, self._key, self._timeout = model, api_key, timeout

    def complete(self, messages: list[dict], tools: list[dict]) -> Reply:
        payload = {"model": self._model, "messages": messages, "stream": False}
        if tools:
            payload["tools"] = tools
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        headers = {"Content-Type": "application/json", "Authorization": f"Bearer {self._key}"}
        connection = http.client.HTTPSConnection if self._secure else http.client.HTTPConnection
        try:
            with closing(connection(self._host, self._port, timeout=self._timeout)) as client:
                client.request("POST", self._target, body, headers)
                response = client.getresponse()
                if response.status != 200:
                    raise RuntimeError(f"模型服务返回 HTTP {response.status}")
                return _parse_reply(response.read())
        except (OSError, http.client.HTTPException):
            raise RuntimeError("模型连接失败，请检查地址、证书和超时时间") from None
