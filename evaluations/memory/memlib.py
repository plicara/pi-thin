#!/usr/bin/env python3
"""Shared helpers for pi-thin memory/compaction evaluation.

Everything runs in disposable HOME directories with only auth.json copied from
the real agent dirs. Seeded Pi sessions use Pi's own JSONL event format so
pi-thin's real session index (not a mock) is exercised.
"""
from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent
DATA_DIR = ROOT / "data"
RESULTS_DIR = ROOT / "results"
TRANSCRIPTS_DIR = ROOT / "transcripts"
LOGS_DIR = ROOT / "logs"

MODELS = {
    "glm-5.3-flash": {
        "provider": "opencode-go",
        "model_id": "glm-5.3-flash",
        "thinking": "max",
        "prices_per_m": {"input": 0.15, "cacheRead": 0.03, "cacheWrite": 0.0, "output": 0.50},
    },
    "deepseek-v4.1-flash": {
        "provider": "opencode-go",
        "model_id": "deepseek-v4.1-flash",
        "thinking": "max",
        "prices_per_m": {"input": 0.15, "cacheRead": 0.003, "cacheWrite": 0.0, "output": 0.60},
    },
}

PROFILES = {
    "pi_stock": {
        "exe": "pi",
        "auth_master": "~/.pi/agent/auth.json",
        "auth_dest": ".pi/agent/auth.json",
        "agent_dir_rel": ".pi/agent",
    },
    "pi_thin": {
        "exe": "pi-thin",
        "auth_master": "~/.pi-thin/agent/auth.json",
        "auth_dest": ".pi-thin/agent/auth.json",
        "agent_dir_rel": ".pi-thin/agent",
    },
}

SAFE_ENV_NAMES = (
    "PATH", "LANG", "LC_ALL", "LC_CTYPE", "TERM", "TMPDIR", "TMP", "TEMP",
    "SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS", "NO_PROXY", "no_proxy",
)


def iso(dt: datetime) -> str:
    return dt.astimezone(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def local_tz():
    """Real local tz with DST (a fixed offset shifts summer dates by an hour)."""
    from zoneinfo import ZoneInfo
    candidates = []
    if os.environ.get("TZ"):
        candidates.append(os.environ["TZ"].lstrip(":"))
    try:
        real = os.path.realpath("/etc/localtime")
        marker = "/zoneinfo/"
        if marker in real:
            candidates.append(real.split(marker, 1)[1])
    except OSError:
        pass
    for key in candidates:
        try:
            return ZoneInfo(key)
        except Exception:
            continue
    return datetime.now().astimezone().tzinfo


def parse_lme_datetime(value: str) -> datetime:
    """Parse LongMemEval's '2023/04/10 (Mon) 17:50' as local time."""
    m = re.match(r"\s*(\d{4})/(\d{2})/(\d{2})\s*\([^)]*\)\s*(\d{1,2}):(\d{2})", value or "")
    if not m:
        raise ValueError(f"unrecognized LongMemEval date: {value!r}")
    y, mo, d, hh, mm = map(int, m.groups())
    return datetime(y, mo, d, hh, mm, tzinfo=local_tz())


def format_lme_date(value: str) -> str:
    dt = parse_lme_datetime(value)
    return dt.strftime("%Y-%m-%d %H:%M (%a)")


def safe_name(value: str) -> str:
    return re.sub(r"[^A-Za-z0-9_.-]+", "_", value).strip("_") or "session"


def write_seeded_session(
    path: Path,
    session_id: str,
    cwd: str,
    start_dt: datetime,
    messages: list[dict],
    name: str | None = None,
) -> Path:
    """Write a Pi v3 JSONL session that pi-thin's index can parse."""
    path.parent.mkdir(parents=True, exist_ok=True)
    lines = [json.dumps({
        "type": "session",
        "version": 3,
        "id": session_id,
        "timestamp": iso(start_dt),
        "cwd": str(cwd),
    }, ensure_ascii=False)]
    if name:
        lines.append(json.dumps({
            "type": "session_info",
            "id": hashlib.sha1(f"{session_id}:name".encode()).hexdigest()[:8],
            "parentId": None,
            "timestamp": iso(start_dt),
            "name": name,
        }, ensure_ascii=False))
    parent_id = None
    for i, msg in enumerate(messages):
        role = msg.get("role")
        if role not in ("user", "assistant"):
            continue
        text = msg.get("content")
        if not isinstance(text, str):
            text = json.dumps(text, ensure_ascii=False)
        ts = start_dt + timedelta(seconds=i * 5)
        entry_id = hashlib.sha1(f"{session_id}:{i}".encode()).hexdigest()[:8]
        message = {
            "role": role,
            "content": [{"type": "text", "text": text}],
            "timestamp": int(ts.timestamp() * 1000),
        }
        if role == "assistant":
            # Pi reads usage totals when rebuilding context; omit and resume fails
            # with "Cannot read properties of undefined (reading 'totalTokens')".
            message.update({
                "api": "openai-completions",
                "provider": "opencode-go",
                "model": "deepseek-v4.1-flash",
                "usage": {
                    "input": 1, "output": 1, "cacheRead": 0, "cacheWrite": 0,
                    "reasoning": 0, "totalTokens": 2,
                    "cost": {"input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0, "total": 0},
                },
                "stopReason": "stop",
                "durationMs": 1,
            })
        lines.append(json.dumps({
            "type": "message",
            "id": entry_id,
            "parentId": parent_id,
            "timestamp": iso(ts),
            "message": message,
        }, ensure_ascii=False))
        parent_id = entry_id
    path.write_text("\n".join(lines) + "\n", encoding="utf-8")
    return path


def make_home(profile_name: str):
    """Create disposable HOME + project dir with auth copied, return (home, workdir, env)."""
    profile = PROFILES[profile_name]
    home = Path(tempfile.mkdtemp(prefix=f"memeval_{profile_name}_"))
    workdir = home / "project"
    workdir.mkdir(parents=True, exist_ok=True)
    env = {k: os.environ[k] for k in SAFE_ENV_NAMES if k in os.environ}
    env["HOME"] = str(home)
    env["PI_SKIP_VERSION_CHECK"] = "1"
    env.pop("PI_THIN_DIR", None)
    env.pop("PI_CODING_AGENT_DIR", None)
    env.pop("PI_CODING_AGENT_SESSION_DIR", None)
    if profile_name == "pi_stock":
        env["PI_CODING_AGENT_DIR"] = str(home / ".pi" / "agent")
    auth_master = os.path.expanduser(profile["auth_master"])
    if not os.path.isfile(auth_master):
        raise RuntimeError(f"SETUP-NEEDED: missing auth file {auth_master}")
    auth_dest = home / profile["auth_dest"]
    auth_dest.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(auth_master, auth_dest)
    return home, workdir, env


def seed_root(home: Path, profile_name: str) -> Path:
    profile = PROFILES[profile_name]
    return home / profile["agent_dir_rel"] / "sessions" / "seeded"


def events_to_text(event: dict) -> str:
    """Extract human-readable assistant text from a message like object."""
    content = event.get("content")
    if isinstance(content, str):
        return content
    if not isinstance(content, list):
        return ""
    parts = []
    for block in content:
        if isinstance(block, dict) and block.get("type") == "text" and block.get("text"):
            parts.append(block["text"])
    return "\n".join(parts)


def run_pi(
    profile_name: str,
    prompt: str,
    cwd: Path,
    home: Path,
    env: dict,
    model: str,
    timeout_s: int = 300,
    session_path: Path | None = None,
    extra_args: list[str] | None = None,
    debug_path: Path | None = None,
    live: bool = True,
    label: str = "",
    use_sandbox: bool = True,
    fake_now: datetime | None = None,
) -> dict:
    """Run pi/pi-thin headless with JSON events; stream key events to stderr/log."""
    spec = MODELS[model]
    profile = PROFILES[profile_name]
    run_env = dict(env)
    if fake_now is not None:
        # Make Pi/Node's Date.now() match the replayed scenario date, so
        # log_search's "Now:" and relative ages agree with the prompt while
        # bash/system time stays real. The script must live inside the
        # sandbox-readable HOME.
        fake_script = home / ".pi-eval-fake-now.cjs"
        fake_script.write_text(
            "const RealDate = Date;\n"
            "const fixed = Number(process.env.PI_EVAL_FAKE_NOW_MS);\n"
            "if (Number.isFinite(fixed)) {\n"
            "  class FakeDate extends RealDate {\n"
            "    constructor(...args) { if (args.length === 0) super(fixed); else super(...args); }\n"
            "    static now() { return fixed; }\n"
            "  }\n"
            "  Object.setPrototypeOf(FakeDate, RealDate);\n"
            "  globalThis.Date = FakeDate;\n"
            "}\n",
            encoding="utf-8",
        )
        run_env["PI_EVAL_FAKE_NOW_MS"] = str(int(fake_now.timestamp() * 1000))
        existing = run_env.get("NODE_OPTIONS", "")
        run_env["NODE_OPTIONS"] = (existing + " " if existing else "") + f"--require {fake_script}"
    cmd = [
        profile["exe"], "-p", "--no-approve",
        "--provider", spec["provider"],
        "--model", spec["model_id"],
        "--thinking", spec["thinking"],
        "--mode", "json",
    ]
    if session_path is not None:
        cmd += ["--session", str(session_path)]
    else:
        cmd += ["--no-session"]
    if extra_args:
        cmd += list(extra_args)
    cmd += [prompt]
    if use_sandbox:
        user_home = str(Path.home())
        sandbox_profile = (
            "(version 1)"
            "(allow default)"
            f'(deny file-read* (subpath "{user_home}"))'
            f'(deny file-write* (subpath "{user_home}"))'
        )
        cmd = ["sandbox-exec", "-p", sandbox_profile] + cmd

    t0 = time.monotonic()
    proc = subprocess.Popen(
        cmd, cwd=str(cwd), stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        text=True, stdin=subprocess.DEVNULL, env=run_env, start_new_session=True,
    )
    out_lines: list[str] = []
    err_chunks: list[str] = []
    events: list[dict] = []
    tool_calls: list[dict] = []
    notices: list[str] = []

    def emit(msg: str):
        line = f"[{time.strftime('%H:%M:%S')}] {label} {msg}"
        if live:
            print(line, file=sys.stderr, flush=True)
        if debug_path is not None:
            try:
                with open(debug_path, "a", encoding="utf-8") as fh:
                    fh.write(line + "\n")
            except OSError:
                pass

    def drain_stdout():
        for raw in proc.stdout:
            out_lines.append(raw)
            line = raw.strip()
            if not line:
                continue
            try:
                ev = json.loads(line)
            except json.JSONDecodeError:
                emit(f"stdout(non-json): {line[:160]}")
                continue
            if ev.get("type") == "message_update":
                continue
            events.append(ev)
            t = ev.get("type")
            if t == "tool_execution_start":
                tool_calls.append({"name": ev.get("toolName"), "args": ev.get("args")})
                args = json.dumps(ev.get("args"), ensure_ascii=False)
                emit(f"tool {ev.get('toolName')} {args[:220]}")
            elif t == "tool_execution_end":
                if ev.get("isError"):
                    emit(f"tool error {ev.get('toolName')}: {str(ev.get('result'))[:200]}")
            elif t == "message_end":
                m = ev.get("message") or {}
                role = m.get("role")
                if role == "assistant":
                    txt = events_to_text(m).replace("\n", " ").strip()
                    if txt:
                        emit(f"assistant: {txt[:220]}")
                elif role == "toolResult" and m.get("toolName") in ("log_search", "log_read", "log_list"):
                    txt = events_to_text(m).replace("\n", " ")
                    emit(f"{m.get('toolName')} result: {txt[:260]}")
            elif t == "turn_end":
                m = ev.get("message") or {}
                if m.get("role") == "assistant":
                    usage = m.get("usage") or {}
                    emit(f"turn_end usage in={usage.get('input')} cacheRead={usage.get('cacheRead')} out={usage.get('output')}")
            elif t in ("agent_end", "agent_settled"):
                emit(f"{t}")
            elif t == "notification":
                notices.append(str(ev))
                emit(f"notification: {str(ev)[:220]}")
            else:
                # Keep surprising events visible.
                if t not in ("session", "agent_start", "turn_start", "message_start", "tool_execution_update"):
                    emit(f"event {t}: {str(ev)[:160]}")
        proc.stdout.close()

    def drain_stderr():
        for chunk in proc.stderr:
            err_chunks.append(chunk)
        proc.stderr.close()

    t_out = threading.Thread(target=drain_stdout, daemon=True)
    t_err = threading.Thread(target=drain_stderr, daemon=True)
    t_out.start(); t_err.start()
    timed_out = False
    try:
        proc.wait(timeout=timeout_s)
    except subprocess.TimeoutExpired:
        timed_out = True
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except Exception:
            proc.kill()
        proc.wait()
    t_out.join(timeout=10); t_err.join(timeout=10)
    elapsed = time.monotonic() - t0
    stdout_text = "".join(out_lines)
    stderr_text = "".join(err_chunks)

    # Parse usage/cost from all assistant messages seen in turn_end or agent_end.
    messages = []
    for ev in events:
        if ev.get("type") == "agent_end" and isinstance(ev.get("messages"), list):
            messages = ev["messages"]
            break
    final_text = ""
    answer_messages = []
    for m in messages:
        if not isinstance(m, dict) or m.get("role") != "assistant":
            continue
        txt = events_to_text(m).strip()
        if txt:
            answer_messages.append((m, txt))
    if answer_messages:
        # Last assistant message with text; usually the final answer.
        final_text = answer_messages[-1][1]

    usage_totals = {
        "input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0,
        "reasoning": 0, "cost": 0.0, "assistant_messages": 0,
    }
    for m in messages:
        if not isinstance(m, dict) or m.get("role") != "assistant":
            continue
        u = m.get("usage") or {}
        usage_totals["assistant_messages"] += 1
        usage_totals["input"] += int(u.get("input") or 0)
        usage_totals["output"] += int(u.get("output") or 0)
        usage_totals["cacheRead"] += int(u.get("cacheRead") or 0)
        usage_totals["cacheWrite"] += int(u.get("cacheWrite") or 0)
        usage_totals["reasoning"] += int(u.get("reasoning") or 0)
        cost = u.get("cost")
        if isinstance(cost, dict):
            usage_totals["cost"] += float(cost.get("total") or 0.0)

    # Fallback tool calls from assistant message content if no execution events.
    if not tool_calls:
        for m in messages:
            if not isinstance(m, dict) or m.get("role") != "assistant":
                continue
            for block in m.get("content") or []:
                if isinstance(block, dict) and block.get("type") == "toolCall":
                    tool_calls.append({"name": block.get("name"), "args": block.get("arguments")})

    # Tool-specific extraction from message_end and tool events.
    log_tool_calls = [c for c in tool_calls if c.get("name") in ("log_search", "log_read", "log_list")]
    return {
        "completed": (not timed_out) and proc.returncode == 0,
        "returncode": proc.returncode,
        "timed_out": timed_out,
        "error": None if (not timed_out and proc.returncode == 0) else (
            f"timeout after {timeout_s}s" if timed_out else f"exit {proc.returncode}"
        ),
        "elapsed_s": round(elapsed, 2),
        "final_text": final_text,
        "tool_calls": tool_calls,
        "log_tool_calls": log_tool_calls,
        "notices": notices,
        "usage": usage_totals,
        "events": events,
        "stdout": stdout_text,
        "stderr": stderr_text,
        "cmd": cmd,
    }


def write_transcript(path: Path, header_lines: list[str], events: list[dict], extra: dict | None = None):
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, "w", encoding="utf-8") as fh:
        for h in header_lines:
            fh.write(f"# {h}\n")
        if extra:
            fh.write("# " + json.dumps(extra, ensure_ascii=False) + "\n")
        for ev in events:
            fh.write(json.dumps(ev, ensure_ascii=False) + "\n")


def score_text(text: str, accept_patterns: list[str], reject_patterns: list[str] | tuple = ()) -> tuple[bool, str | None]:
    if not text:
        return False, None
    # A wrong answer can still mention the right one.
    if any(re.search(pat, text, re.IGNORECASE) for pat in reject_patterns):
        return False, None
    for pat in accept_patterns:
        try:
            if re.search(pat, text, re.IGNORECASE | re.DOTALL):
                return True, pat
        except re.error:
            continue
    return False, None


def load_jsonl(path: Path) -> list[dict]:
    if not path.exists():
        return []
    rows = []
    for line in path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            rows.append(json.loads(line))
        except json.JSONDecodeError:
            pass
    return rows
