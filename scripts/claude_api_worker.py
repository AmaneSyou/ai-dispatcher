"""调度器的 Claude（API）worker：用 Claude Agent SDK 跑一轮任务，把消息转成和 `claude -p --output-format stream-json`
一样格式的逐行 JSON 打到标准输出，调度器沿用 Claude 适配器的解析（审计、用量、花费、报错分类）。

为什么不用 Claude Code 命令行：Anthropic API Key 的 Max 促销额度适用于 Agent SDK / API，不适用于 Claude Code（2026-11-30 用户 Console 查实）。

输入（标准输入，一个 JSON）：
  prompt, cwd, sessionId, resume(bool), model, effort, tools(list), allowedTools(list), maxBudgetUsd
API Key 从环境变量 ANTHROPIC_API_KEY 读（调度器从 key 文件读出后传进来，这里不打印）。

参数依据：claude-agent-sdk 0.2.189 源码（types.py 的 ClaudeAgentOptions、_internal/transport/subprocess_cli.py 的命令行拼法）：
- setting_sources=[] → --setting-sources= ：不读用户 / 项目设置、CLAUDE.md、记忆（调度器的 worker 是临时工）
- system_prompt 不写时 SDK 传空的系统提示；写 {"type":"preset","preset":"claude_code"} 才是 Claude Code 自带的
- extra_args 原样变成命令行参数：--restricted、--permission-prompts none（和调度器的 Claude 适配器一致）
"""

from __future__ import annotations

import asyncio
import json
import sys
from typing import Any

try:
    from claude_agent_sdk import (
        AssistantMessage,
        ClaudeAgentOptions,
        ResultMessage,
        SystemMessage,
        TextBlock,
        ThinkingBlock,
        ToolResultBlock,
        ToolUseBlock,
        UserMessage,
        query,
    )
except Exception as e:  # 没装 SDK：按“环境问题”报出去，不算 AI 的轮数
    print(json.dumps({"type": "result", "subtype": "error_during_execution", "is_error": True,
                      "result": f"SPAWN_FAILED 找不到 claude-agent-sdk：{e}", "errors": [str(e)]}), flush=True)
    sys.exit(2)


def emit(obj: dict[str, Any]) -> None:
    print(json.dumps(obj, ensure_ascii=True, default=str), flush=True)


def block_json(b: Any) -> dict[str, Any]:
    if isinstance(b, ToolUseBlock):
        return {"type": "tool_use", "id": b.id, "name": b.name, "input": b.input}
    if isinstance(b, TextBlock):
        return {"type": "text", "text": b.text}
    if isinstance(b, ThinkingBlock):
        return {"type": "thinking", "thinking": b.thinking}
    if isinstance(b, ToolResultBlock):
        content = b.content if isinstance(b.content, (str, type(None))) else json.loads(json.dumps(b.content, default=str))
        return {"type": "tool_result", "tool_use_id": b.tool_use_id, "content": content, "is_error": b.is_error}
    return {"type": type(b).__name__}


def message_json(m: Any) -> dict[str, Any] | None:
    if isinstance(m, AssistantMessage):
        return {"type": "assistant", "session_id": m.session_id, "parent_tool_use_id": m.parent_tool_use_id,
                # id：一条回答拆成几条消息、每条带同一份 usage，调度器按 id 去重估算实时用量
                "message": {"id": getattr(m, "message_id", None), "model": m.model,
                            "content": [block_json(b) for b in m.content], "usage": m.usage},
                "error": m.error}
    if isinstance(m, UserMessage):
        content = m.content if isinstance(m.content, str) else [block_json(b) for b in m.content]
        return {"type": "user", "parent_tool_use_id": m.parent_tool_use_id, "message": {"content": content}}
    if isinstance(m, SystemMessage):
        # data 是原始事件（含 type / subtype / session_id / task_id），原样转发
        data = dict(m.data or {})
        data.setdefault("type", "system")
        data.setdefault("subtype", m.subtype)
        return data
    if isinstance(m, ResultMessage):
        return {"type": "result", "subtype": m.subtype, "is_error": m.is_error, "session_id": m.session_id,
                "num_turns": m.num_turns, "duration_ms": m.duration_ms, "total_cost_usd": m.total_cost_usd,
                "usage": m.usage, "modelUsage": m.model_usage, "result": m.result, "errors": m.errors or [],
                "stop_reason": m.stop_reason, "api_error_status": m.api_error_status}
    # 额度事件、流式片段等：API Key 计费用不到，不转发（免得被当成订阅额度窗口）
    return None


async def main() -> int:
    job = json.loads(sys.stdin.read())
    session_id = job["sessionId"]
    opts = ClaudeAgentOptions(
        cwd=job["cwd"],
        system_prompt={"type": "preset", "preset": "claude_code"},
        setting_sources=[],
        tools=list(job["tools"]),
        allowed_tools=list(job.get("allowedTools") or []),
        permission_mode="acceptEdits",
        strict_mcp_config=True,
        # 第 5d 步：本机工具（只含调度器授权的服务；没打开就是空的）
        mcp_servers=job.get("mcpServers") or {},
        max_budget_usd=float(job["maxBudgetUsd"]),
        model=job.get("model") or None,
        effort=job.get("effort") or None,
        extra_args={"restricted": None, "permission-prompts": "none"},
        **({"resume": session_id} if job.get("resume") else {"session_id": session_id}),
    )
    async for m in query(prompt=job["prompt"], options=opts):
        out = message_json(m)
        if out is not None:
            emit(out)
    return 0


if __name__ == "__main__":
    try:
        sys.exit(asyncio.run(main()))
    except Exception as e:  # SDK / CLI 报错：转成 result 事件，调度器按文字归类（余额不足、认证失败等）
        emit({"type": "result", "subtype": "error_during_execution", "is_error": True,
              "result": f"{type(e).__name__}: {e}", "errors": [f"{type(e).__name__}: {e}"]})
        sys.exit(1)
