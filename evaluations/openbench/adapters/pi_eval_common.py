"""Shared OpenBench adapters for stock Pi and pi-thin on opencode-go.

Two profiles differ only in executable, isolated agent directory, and auth file:
  * pi_stock: `pi` with ~/.pi/agent/auth.json
  * pi_thin:  `pi-thin` (standalone, thin by default) with ~/.pi-thin/agent/auth.json

Both run headless with the same canonical model, provider, reasoning effort,
JSON event stream, timeout, and disposable HOME. Only the listed auth file is
copied; nothing is written back to the real HOME.
"""

import json
import os
import shutil
import signal
import subprocess
import tempfile
import threading
import time

ADAPTER_API_VERSION = 2
DEFAULT_THINKING = "max"

MODELS = {
    "glm-5.3-flash": {"provider": "opencode-go", "model_id": "glm-5.3-flash", "thinking": DEFAULT_THINKING},
    "deepseek-v4.1-flash": {"provider": "opencode-go", "model_id": "deepseek-v4.1-flash", "thinking": DEFAULT_THINKING},
}

PROFILES = {
    "pi_stock": {
        "exe": "pi",
        "auth_master": "~/.pi/agent/auth.json",
        "auth_dest": ".pi/agent/auth.json",
        "setup_agent_dir": True,
    },
    "pi_thin": {
        "exe": "pi-thin",
        "auth_master": "~/.pi-thin/agent/auth.json",
        "auth_dest": ".pi-thin/agent/auth.json",
        "setup_agent_dir": False,
    },
}

_SAFE_ENV_NAMES = (
    "PATH", "LANG", "LC_ALL", "LC_CTYPE", "TERM", "TMPDIR", "TMP", "TEMP",
    "SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS", "NO_PROXY", "no_proxy",
)


def _empty_token_usage():
    return {
        "tokens_input_uncached": None,
        "tokens_cache_read": None,
        "tokens_cache_write": None,
        "tokens_output": None,
        "tokens_reasoning": None,
        "usage_raw": None,
        "token_basis": None,
        "replies_ok": None,
        "replies_throttled": None,
    }


def _num(value):
    return int(value) if isinstance(value, (int, float)) and not isinstance(value, bool) else None


def _legacy_tokens(token_usage):
    inp = token_usage.get("tokens_input_uncached")
    out = token_usage.get("tokens_output")
    if isinstance(inp, int) and isinstance(out, int):
        return inp + out
    return None


def doctor_auth(profile_name):
    profile = PROFILES[profile_name]

    def _check(probes):
        path = profile["auth_master"]
        if not probes.exists(path):
            return False, f"missing {os.path.expanduser(path)}"
        data = probes.read_json(path)
        if not isinstance(data, dict):
            return False, f"unreadable JSON at {os.path.expanduser(path)}"
        if "opencode-go" in data:
            return True, "entry: opencode-go"
        return False, "no opencode-go entry in auth.json"

    return _check


def version(profile_name):
    exe = PROFILES[profile_name]["exe"]
    try:
        proc = subprocess.run(
            [exe, "--version"], capture_output=True, text=True, timeout=10,
            stdin=subprocess.DEVNULL,
        )
    except Exception:
        return None
    out = (proc.stdout or proc.stderr or "").strip()
    if not out:
        return None
    path = shutil.which(exe)
    return f"{out} ({path})" if path else out


def _parse_json_with_usage(stdout):
    events = []
    for line in stdout.splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            events.append(json.loads(line))
        except json.JSONDecodeError:
            continue
    if not events:
        return None, None, "", _empty_token_usage()

    turns = sum(1 for e in events if e.get("type") == "turn_end") or None

    def _split_from_usages(usages):
        usage_raw = []
        invariant_ok = True
        totals = {
            "tokens_input_uncached": 0,
            "tokens_cache_read": 0,
            "tokens_cache_write": 0,
            "tokens_output": 0,
            "tokens_reasoning": 0,
        }
        for usage in usages:
            if not isinstance(usage, dict):
                continue
            inp = _num(usage.get("input"))
            cache_read = _num(usage.get("cacheRead"))
            cache_write = _num(usage.get("cacheWrite"))
            out = _num(usage.get("output"))
            reasoning = _num(usage.get("reasoning"))
            total = _num(usage.get("totalTokens"))
            if None in (inp, cache_read, cache_write, out):
                invariant_ok = False
                continue
            if total is None or inp + cache_read + cache_write + out != total:
                invariant_ok = False
            if reasoning is None or reasoning > out:
                invariant_ok = False
                reasoning = 0 if reasoning is None else reasoning
            usage_raw.append(usage)
            totals["tokens_input_uncached"] += inp
            totals["tokens_cache_read"] += cache_read
            totals["tokens_cache_write"] += cache_write
            totals["tokens_output"] += out
            totals["tokens_reasoning"] += reasoning
        if not usage_raw:
            return _empty_token_usage()
        out = _empty_token_usage()
        out.update(totals)
        out["usage_raw"] = usage_raw
        out["token_basis"] = "vendor_split" if invariant_ok else "estimated"
        return out

    token_usage = _split_from_usages(
        (ev.get("message") or {}).get("usage")
        for ev in events
        if ev.get("type") == "turn_end"
    )

    messages = None
    for e in events:
        if e.get("type") == "agent_end" and isinstance(e.get("messages"), list):
            messages = e["messages"]
    if messages is None:
        messages = [e.get("message") for e in events if e.get("type") == "message_end"]

    if token_usage.get("token_basis") is None:
        token_usage = _split_from_usages(
            msg.get("usage")
            for msg in messages
            if isinstance(msg, dict) and msg.get("role") == "assistant"
        )

    transcript = []
    for msg in messages:
        if not isinstance(msg, dict) or msg.get("role") != "assistant":
            continue
        for part in (msg.get("content") or []):
            if isinstance(part, dict) and part.get("type") == "text" and part.get("text"):
                transcript.append(part["text"])
    tail = "\n".join(transcript)[-2000:]

    ok = throttled = 0
    for msg in messages:
        if not isinstance(msg, dict) or msg.get("role") != "assistant":
            continue
        if msg.get("stopReason") == "error":
            err = str(msg.get("errorMessage") or "")
            if "429" in err or "rate limit" in err.lower() or "rate-limit" in err.lower():
                throttled += 1
        else:
            ok += 1
    token_usage["replies_ok"] = ok
    token_usage["replies_throttled"] = throttled
    return _legacy_tokens(token_usage), turns, tail, token_usage


def _run_streaming(cmd, cwd, timeout_s, env, debug_path=None):
    proc = subprocess.Popen(
        cmd, cwd=cwd, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        text=True, stdin=subprocess.DEVNULL, env=env, start_new_session=True,
    )
    out_lines, err_chunks = [], []
    delta_marker = '"type":"message_update"'
    debug_fh = None
    if debug_path:
        try:
            debug_fh = open(debug_path, "a", encoding="utf-8")
        except OSError:
            debug_fh = None

    def _drain_stdout():
        for line in proc.stdout:
            if delta_marker not in line:
                out_lines.append(line)
                if debug_fh is not None:
                    try:
                        debug_fh.write(line)
                        debug_fh.flush()
                    except OSError:
                        pass
        proc.stdout.close()

    def _drain_stderr():
        for chunk in proc.stderr:
            err_chunks.append(chunk)
        proc.stderr.close()

    t_out = threading.Thread(target=_drain_stdout, daemon=True)
    t_err = threading.Thread(target=_drain_stderr, daemon=True)
    t_out.start()
    t_err.start()
    timed_out = False
    try:
        proc.wait(timeout=timeout_s)
    except subprocess.TimeoutExpired:
        timed_out = True
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except (AttributeError, OSError):
            proc.kill()
        proc.wait()
    t_out.join(timeout=10)
    t_err.join(timeout=10)
    if debug_fh is not None:
        try:
            debug_fh.close()
        except OSError:
            pass
    return "".join(out_lines), "".join(err_chunks), proc.returncode, timed_out


def run(profile_name, instruction, workdir, model, timeout_s):
    profile = PROFILES[profile_name]
    if model not in MODELS:
        return {
            "completed": False,
            "error": f"unsupported-model: {model!r} (have {list(MODELS)})",
            "output_tail": "", "tokens": None, "turns": None, "cmd": None,
            **_empty_token_usage(),
        }
    spec = MODELS[model]
    master_auth = os.path.expanduser(profile["auth_master"])
    if not os.path.isfile(master_auth):
        return {
            "completed": False,
            "error": f"SETUP-NEEDED: missing auth file {master_auth}",
            "output_tail": "", "tokens": None, "turns": None, "cmd": None,
            **_empty_token_usage(),
        }

    iso_home = tempfile.mkdtemp(prefix=f"{profile_name}_home_")
    try:
        env = {name: os.environ[name] for name in _SAFE_ENV_NAMES if name in os.environ}
        env["HOME"] = iso_home
        env["PI_SKIP_VERSION_CHECK"] = "1"
        if profile["setup_agent_dir"]:
            env["PI_CODING_AGENT_DIR"] = os.path.join(iso_home, ".pi", "agent")
        auth_dest = os.path.join(iso_home, profile["auth_dest"])
        os.makedirs(os.path.dirname(auth_dest), exist_ok=True)
        shutil.copy2(master_auth, auth_dest)

        cmd = [
            profile["exe"], "-p", "--no-approve", "--no-session",
            "--provider", spec["provider"],
            "--model", spec["model_id"],
            "--thinking", spec["thinking"],
            "--mode", "json",
            instruction,
        ]
        debug_path = os.environ.get("PI_EVAL_DEBUG_LOG")
        if debug_path:
            try:
                with open(debug_path, "a", encoding="utf-8") as df:
                    df.write(f"# START {time.strftime('%Y-%m-%dT%H:%M:%S')} profile={profile_name} model={model} workdir={workdir}\n")
                    df.flush()
            except OSError:
                pass
        stdout_text, stderr_text, returncode, timed_out = _run_streaming(
            cmd, workdir, timeout_s, env, debug_path=debug_path)
        combined = stdout_text + stderr_text
        if timed_out:
            return {
                "completed": False,
                "error": f"timeout after {timeout_s}s",
                "output_tail": combined[-2000:],
                "full_output": combined,
                "tokens": None,
                "turns": None,
                "cmd": cmd,
                **_empty_token_usage(),
            }
        try:
            tokens, turns, tail, token_usage = _parse_json_with_usage(stdout_text)
        except Exception:
            tokens, turns, tail, token_usage = None, None, "", _empty_token_usage()
        if not tail:
            tail = combined[-2000:]
        return {
            "completed": returncode == 0,
            "error": None if returncode == 0 else f"exit {returncode}",
            "output_tail": tail,
            "full_output": combined,
            "tokens": tokens,
            "turns": turns,
            "cmd": cmd,
            **token_usage,
        }
    finally:
        shutil.rmtree(iso_home, ignore_errors=True)
