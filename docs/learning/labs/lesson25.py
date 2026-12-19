"""保留真实的编码、解析和执行循环，只替换网络传输。"""
import json
from unittest.mock import Mock, patch

from .mybot.core import Registry, Tool
from .mybot.loop import run
from .mybot.remote import RemoteProvider


def response(message: dict) -> Mock:
    body = {"choices": [{"message": message}]}
    result = Mock(status=200)
    result.read.return_value = json.dumps(body).encode("utf-8")
    return result


def main() -> None:
    endpoint = "https://model.invalid/v1/chat/completions"
    provider = RemoteProvider(endpoint, "demo", "fake-key", timeout=5)
    registry = Registry([Tool("git_snapshot", "查询分支", lambda: '{"branch":"main"}')])
    request = {
        "content": None,
        "tool_calls": [{
            "id": "git_1", "type": "function",
            "function": {"name": "git_snapshot", "arguments": "{}"},
        }],
    }
    redirect = Mock(status=307, headers={"Location": "https://other.invalid/"})
    with patch("http.client.HTTPSConnection") as connect:
        client = connect.return_value
        client.getresponse.side_effect = [
            response(request), response({"content": "当前分支为 main"}), redirect,
        ]
        result = run(provider, registry, "我在哪个分支？")
        assert (result.requests, result.executions) == (2, 1)
        assert result.reason == "completed" and result.text == "当前分支为 main"
        print(f"{result.text}。模拟模型请求 2 次，工具执行 1 次。")

        method, target, body, headers = client.request.call_args_list[0].args
        assert (method, target) == ("POST", "/v1/chat/completions")
        assert headers["Authorization"] == "Bearer fake-key"
        assert json.loads(body)["tools"] == registry.schemas()
        followup = json.loads(client.request.call_args_list[1].args[2])
        assert followup["messages"][-1] == {
            "role": "tool", "tool_call_id": "git_1", "content": '{"branch":"main"}',
        }
        print("第二次请求已携带 git_1 的分支查询结果。")

        try:
            provider.complete([{"role": "user", "content": "测试跳转"}], [])
        except RuntimeError as exc:
            assert "307" in str(exc) and "fake-key" not in str(exc)
        else:
            raise AssertionError("应拒绝重定向")
        assert connect.call_count == client.request.call_count == client.close.call_count == 3
        assert all(call.args[0] == "model.invalid" for call in connect.call_args_list)
        print("已拒绝 HTTP 307，未向跳转地址发送请求。")
