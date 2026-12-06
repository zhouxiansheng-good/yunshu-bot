"""Expose the installed Yunshu Gemini desktop bridge to a local MCP client."""
import asyncio
import hashlib
import json
from pathlib import Path
import sys
from typing import Literal

from mcp.server.fastmcp import FastMCP

server = FastMCP("yunshu-gemini-desktop")
bridge = Path(sys.argv[1]).resolve(strict=True)
interpreter = Path(sys.argv[2]).resolve(strict=True)


async def call_bridge(request: dict) -> dict:
    process = await asyncio.create_subprocess_exec(
        str(interpreter), "-I", "-B", "-X", "utf8", str(bridge),
        stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.DEVNULL, creationflags=0x08000000,
    )
    try:
        stdout, _ = await asyncio.wait_for(
            process.communicate(json.dumps(request, ensure_ascii=False).encode("utf-8")),
            timeout=50,
        )
    except asyncio.TimeoutError:
        return {"ok": False, "state": "unknown", "artifacts": [],
                "summary": "桌面操作尚未交回结果。请先用同一工作区和 job_key 查询，再核对原窗口的发送状态。"}
    finally:
        if process.returncode is None:
            process.kill()
            await process.wait()
    if not stdout:
        raise ValueError("桌面桥没有返回结果。若已经提交，请用同一任务编号查询。")
    return json.loads(stdout)


@server.tool()
async def gemini_desktop_probe() -> dict:
    """检查本机 Gemini Windows 客户端的可见状态和能力，不提交生成。"""
    return await call_bridge({"action": "probe"})


@server.tool()
async def gemini_desktop(
    action: Literal["text", "image", "video", "status"],
    workspace: str, job_key: str, prompt: str = "",
    reference_paths: list[str] | None = None, output_path: str = "",
) -> dict:
    """用已登录的 Gemini 桌面端咨询或生成。workspace 传当前工作区绝对路径。
    提交会使用账号额度。参考图和输出文件限工作区相对路径。每项任务使用唯一
    job_key。等待时用 status 和原 workspace、job_key 取回，避免重复生成。
    """
    root = Path(workspace)
    if not root.is_absolute() or not root.is_dir() or not job_key.strip() or len(job_key) > 128:
        raise ValueError("请提供当前工作区的绝对目录和有效任务标识。")
    root = root.resolve()
    identity = json.dumps(["codex-mcp", str(root).casefold(), job_key], ensure_ascii=False)
    request = dict(action=action, workspace=str(root), timeoutSeconds=15,
                   requestId=hashlib.sha256(identity.encode("utf-8")).hexdigest())
    if action != "status":
        request.update(prompt=prompt, referencePaths=reference_paths or [])
        if action in ("image", "video"):
            if not output_path:
                raise ValueError("媒体任务需要工作区内的输出文件名。")
            request["outputPath"] = output_path
    return await call_bridge(request)


if __name__ == "__main__":
    server.run(transport="stdio")
