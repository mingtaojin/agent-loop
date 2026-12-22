from __future__ import annotations

import argparse
import ctypes
from ctypes import wintypes
import hashlib
import json
import math
import os
from pathlib import Path
import shutil
import struct
import subprocess
import sys
import time
from typing import Any
import urllib.error
import urllib.parse
import urllib.request
import webbrowser
import zlib

REPO_ROOT = Path(__file__).resolve().parent.parent
CREATE_NO_WINDOW = 0x08000000
CREATE_NEW_PROCESS_GROUP = 0x00000200
DETACHED_PROCESS = 0x00000008
AUTOSTART_REG_PATH = r"Software\Microsoft\Windows\CurrentVersion\Run"
AUTOSTART_VALUE_NAME = "AgentLoopTray"
MAX_LOG_BYTES = 10 * 1024 * 1024
WM_CLOSE = 0x0010
_LOOPBACK_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def _load_json_file(path: Path) -> dict[str, Any]:
    if not path.is_file():
        return {}
    try:
        parsed = json.loads(path.read_text(encoding="utf-8"))
        return parsed if isinstance(parsed, dict) else {}
    except Exception:
        return {}


def data_dir_digest(data_dir: Path) -> str:
    return hashlib.sha256(os.path.normcase(str(data_dir.resolve())).encode("utf-8")).hexdigest()[:16]


def resolve_service_paths(config_path: Path) -> dict[str, Any]:
    cfg_abs = config_path.resolve()
    raw = _load_json_file(cfg_abs)
    raw_data_dir = str(raw.get("dataDir") or "./data")
    data_dir = Path(raw_data_dir)
    if not data_dir.is_absolute():
        data_dir = (cfg_abs.parent / data_dir).resolve()
    dashboard = raw.get("dashboard") if isinstance(raw.get("dashboard"), dict) else {}
    port = int(dashboard.get("port") or 8787)
    log_dir = data_dir / "logs"
    digest = data_dir_digest(data_dir)
    return {
        "config_path": cfg_abs,
        "data_dir": data_dir,
        "log_dir": log_dir,
        "log_file": log_dir / "agent-loop.log",
        "state_file": data_dir / "windows-service.json",
        "control_file": data_dir / "runtime-control.json",
        "tray_state_file": data_dir / "windows-tray.json",
        "icon_file": data_dir / "agent-loop.ico",
        "tray_class_name": f"AgentLoopTrayWnd_{digest}",
        "tray_mutex_name": f"Local\\AgentLoopTray_{digest}",
        "dashboard_url": f"http://127.0.0.1:{port}",
        "port": port,
    }


def _parse_positive_int(value: Any) -> int:
    if value is None or isinstance(value, bool):
        return 0
    try:
        parsed = int(value)
        return parsed if parsed > 0 else 0
    except (TypeError, ValueError):
        return 0


def _normalize_shutdown_mode(mode: str) -> str:
    if mode in ("drain_turns", "drain-turns"):
        return "drain_turns"
    if mode == "immediate":
        return "immediate"
    raise ValueError(f"Unsupported shutdown mode: {mode}")


def _validate_loopback_http_url(url: str) -> str | None:
    candidate = url.strip()
    if not candidate.lower().startswith(("http://127.0.0.1:", "http://localhost:")):
        return None
    try:
        parsed = urllib.parse.urlsplit(candidate)
    except ValueError:
        return None
    if (
        parsed.scheme.lower() != "http"
        or parsed.hostname not in ("127.0.0.1", "localhost")
        or parsed.port is None
        or not (1 <= parsed.port <= 65535)
        or parsed.username is not None
        or parsed.password is not None
        or parsed.path not in ("", "/")
        or parsed.query != ""
        or parsed.fragment != ""
    ):
        return None
    return f"http://{parsed.hostname}:{parsed.port}"


def _resolve_control_url(control: dict[str, Any], default_url: str) -> tuple[str | None, str | None]:
    raw_url = control.get("url")
    if raw_url is None or (isinstance(raw_url, str) and not raw_url.strip()):
        candidate = default_url
    elif isinstance(raw_url, str):
        candidate = raw_url.strip()
    else:
        return None, "invalid_control_url"
    validated = _validate_loopback_http_url(candidate)
    if not validated:
        return None, "invalid_control_url"
    return validated, None


def _resolve_live_service_pid(paths: dict[str, Any]) -> tuple[int, dict[str, Any], dict[str, Any]]:
    state = _load_json_file(paths["state_file"])
    control = _load_json_file(paths["control_file"])
    state_pid = _parse_positive_int(state.get("pid"))
    if state_pid > 0 and is_pid_alive(state_pid):
        return state_pid, state, control
    control_pid = _parse_positive_int(control.get("pid"))
    if control_pid > 0 and is_pid_alive(control_pid):
        return control_pid, state, control
    return 0, state, control


def is_pid_alive(pid: int) -> bool:
    if pid <= 0:
        return False
    if sys.platform != "win32":
        try:
            os.kill(pid, 0)
            return True
        except OSError:
            return False
    process_query_limited_information = 0x1000
    still_active = 259
    kernel32 = ctypes.windll.kernel32
    kernel32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    kernel32.OpenProcess.restype = wintypes.HANDLE
    kernel32.GetExitCodeProcess.argtypes = [wintypes.HANDLE, ctypes.POINTER(wintypes.DWORD)]
    kernel32.GetExitCodeProcess.restype = wintypes.BOOL
    kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
    kernel32.CloseHandle.restype = wintypes.BOOL
    handle = kernel32.OpenProcess(process_query_limited_information, False, int(pid))
    if not handle:
        return False
    try:
        exit_code = wintypes.DWORD(0)
        if not kernel32.GetExitCodeProcess(handle, ctypes.byref(exit_code)):
            return False
        return int(exit_code.value) == still_active
    finally:
        kernel32.CloseHandle(handle)


def terminate_pid_tree(pid: int) -> None:
    if pid <= 0 or not is_pid_alive(pid):
        return
    if sys.platform == "win32":
        subprocess.run(
            ["taskkill.exe", "/T", "/F", "/PID", str(pid)],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            creationflags=CREATE_NO_WINDOW,
            timeout=10,
            check=False,
        )
    else:
        try:
            os.kill(pid, 15)
        except OSError:
            pass


def _rotate_log_if_needed(log_file: Path) -> None:
    try:
        if log_file.is_file() and log_file.stat().st_size >= MAX_LOG_BYTES:
            backup = log_file.with_suffix(".log.1")
            if backup.exists():
                backup.unlink()
            log_file.replace(backup)
    except OSError:
        pass


def _resolve_node_executable() -> str:
    found = shutil.which("node")
    if found:
        return found
    raise FileNotFoundError("未找到 node 可执行文件，请确认 Node.js 24+ 已加入 PATH。")


def _latest_mtime(root: Path, suffix: str) -> float:
    latest = 0.0
    if not root.is_dir():
        return latest
    for item in root.rglob(f"*{suffix}"):
        try:
            mtime = item.stat().st_mtime
            if mtime > latest:
                latest = mtime
        except OSError:
            continue
    return latest


def _build_node_command(config_path: Path, env_file: Path | None = None) -> list[str]:
    node = _resolve_node_executable()
    tsx_cli = REPO_ROOT / "node_modules" / "tsx" / "dist" / "cli.mjs"
    src_cli = REPO_ROOT / "src" / "cli.ts"

    dist_candidates = [REPO_ROOT / "dist" / "src" / "cli.js", REPO_ROOT / "dist" / "cli.js"]
    dist_cli = next((path for path in dist_candidates if path.is_file()), None)

    use_dist = False
    if dist_cli is not None:
        if not (tsx_cli.is_file() and src_cli.is_file()):
            use_dist = True
        else:
            latest_src = _latest_mtime(REPO_ROOT / "src", ".ts")
            try:
                use_dist = dist_cli.stat().st_mtime >= latest_src
            except OSError:
                use_dist = False

    if use_dist and dist_cli is not None:
        cmd = [node, str(dist_cli), "run", "--config", str(config_path)]
    elif tsx_cli.is_file() and src_cli.is_file():
        cmd = [node, str(tsx_cli), str(src_cli), "run", "--config", str(config_path)]
    else:
        raise FileNotFoundError("未找到构建产物 dist/src/cli.js 或 tsx 运行时，请先执行 npm ci && npm run build。")

    if env_file is not None:
        cmd.extend(["--env-file", str(env_file)])
    return cmd


def probe_dashboard(dashboard_url: str, timeout: float = 2.0) -> dict[str, Any]:
    url = f"{dashboard_url.rstrip('/')}/api/snapshot"
    try:
        req = urllib.request.Request(url, headers={"Accept": "application/json"})
        with _LOOPBACK_OPENER.open(req, timeout=timeout) as resp:
            if resp.status != 200:
                return {"online": False, "status": resp.status}
            data = json.loads(resp.read().decode("utf-8", errors="replace"))
            tasks = data.get("tasks") if isinstance(data.get("tasks"), list) else []
            attention = sum(
                1
                for t in tasks
                if isinstance(t, dict)
                and (
                    t.get("operationalStatus") == "attention"
                    or (isinstance(t.get("operational"), dict) and t["operational"].get("status") == "attention")
                )
            )
            failed = sum(
                1
                for t in tasks
                if isinstance(t, dict)
                and (
                    t.get("operationalStatus") == "failed"
                    or (isinstance(t.get("operational"), dict) and t["operational"].get("status") == "failed")
                )
            )
            running = sum(
                1
                for t in tasks
                if isinstance(t, dict)
                and (
                    t.get("operationalStatus") == "running"
                    or (isinstance(t.get("operational"), dict) and t["operational"].get("status") == "running")
                )
            )
            return {
                "online": True,
                "runtime": data.get("runtime"),
                "task_count": len(tasks),
                "attention_count": attention,
                "failed_count": failed,
                "running_count": running,
            }
    except Exception as exc:
        return {"online": False, "error": str(exc)}


def probe_runtime_lifecycle(config_path: Path, *, timeout: float = 1.5) -> dict[str, Any]:
    paths = resolve_service_paths(config_path)
    control = _load_json_file(paths["control_file"])
    base_url, url_err = _resolve_control_url(control, paths["dashboard_url"])
    if url_err or not base_url:
        return {"online": False, "error": url_err or "invalid_control_url"}
    headers = {"Accept": "application/json"}
    raw_token = control.get("token")
    if isinstance(raw_token, str) and raw_token.strip():
        headers["X-AgentLoop-Token"] = raw_token.strip()
    url = f"{base_url}/api/v1/runtime/lifecycle"
    req = urllib.request.Request(url, headers=headers)
    try:
        with _LOOPBACK_OPENER.open(req, timeout=max(0.2, float(timeout))) as resp:
            if int(resp.status) != 200:
                return {"online": False, "status": int(resp.status)}
            data = json.loads(resp.read().decode("utf-8", errors="replace"))
            if not isinstance(data, dict):
                return {"online": False, "error": "invalid_payload_type"}
            return {
                "online": True,
                "pid": data.get("pid"),
                "phase": data.get("phase"),
                "activeRunningCount": data.get("activeRunningCount"),
                "waitingNativeRequestCount": data.get("waitingNativeRequestCount"),
                "shutdown": data.get("shutdown"),
            }
    except Exception as exc:
        return {"online": False, "error": str(exc)}


def request_graceful_shutdown(
    config_path: Path,
    *,
    pid: int | None = None,
    intent: str = "restart",
    mode: str = "immediate",
    wait_turn_seconds: float = 60.0,
    critical_drain_seconds: float = 5.0,
    reason: str = "windows_service",
    timeout: float = 3.0,
) -> dict[str, Any]:
    normalized_mode = _normalize_shutdown_mode(mode)
    if intent not in ("restart", "stop"):
        raise ValueError(f"Unsupported shutdown intent: {intent}")

    paths = resolve_service_paths(config_path)
    control = _load_json_file(paths["control_file"])
    if not control:
        return {"accepted": False, "status": None, "payload": None, "error": "control_unavailable"}

    raw_control_pid = control.get("pid")
    if raw_control_pid is not None and raw_control_pid != "":
        if isinstance(raw_control_pid, bool):
            return {"accepted": False, "status": None, "payload": None, "error": "invalid_control_pid"}
        try:
            control_pid = int(raw_control_pid)
        except (TypeError, ValueError):
            return {"accepted": False, "status": None, "payload": None, "error": "invalid_control_pid"}
        if pid is not None and control_pid != int(pid):
            return {"accepted": False, "status": None, "payload": None, "error": "control_pid_mismatch"}

    raw_token = control.get("token")
    token = raw_token.strip() if isinstance(raw_token, str) else ""
    if not token:
        return {"accepted": False, "status": None, "payload": None, "error": "missing_control_token"}

    base_url, url_err = _resolve_control_url(control, paths["dashboard_url"])
    if url_err or not base_url:
        return {"accepted": False, "status": None, "payload": None, "error": url_err or "invalid_control_url"}

    wait_turn_ms = max(0, int(round(float(wait_turn_seconds) * 1000))) if normalized_mode == "drain_turns" else 0
    critical_drain_ms = max(0, int(round(float(critical_drain_seconds) * 1000)))
    request_payload = {
        "intent": intent,
        "mode": normalized_mode,
        "waitTurnTimeoutMs": wait_turn_ms,
        "criticalDrainTimeoutMs": critical_drain_ms,
        "reason": str(reason or "windows_service"),
    }
    endpoint = f"{base_url}/api/v1/runtime/shutdown"
    req = urllib.request.Request(
        endpoint,
        data=json.dumps(request_payload).encode("utf-8"),
        method="POST",
        headers={
            "Content-Type": "application/json",
            "Accept": "application/json",
            "X-AgentLoop-Token": token,
        },
    )
    try:
        with _LOOPBACK_OPENER.open(req, timeout=max(0.2, float(timeout))) as resp:
            status = int(resp.status)
            raw_body = resp.read().decode("utf-8", errors="replace")
            try:
                parsed = json.loads(raw_body) if raw_body.strip() else {}
            except json.JSONDecodeError as exc:
                return {"accepted": False, "status": status, "payload": None, "error": f"invalid_json:{exc}"}
            if not isinstance(parsed, dict):
                return {"accepted": False, "status": status, "payload": None, "error": "invalid_payload_type"}
            if status not in (200, 202):
                return {"accepted": False, "status": status, "payload": parsed, "error": f"http_{status}"}
            accepted = bool(parsed.get("accepted")) if "accepted" in parsed else True
            err = None if accepted else (str(parsed.get("error")) if parsed.get("error") else "shutdown_rejected")
            return {"accepted": accepted, "status": status, "payload": parsed, "error": err}
    except urllib.error.HTTPError as exc:
        err_payload: dict[str, Any] | None = None
        try:
            raw_err = exc.read().decode("utf-8", errors="replace")
            decoded = json.loads(raw_err) if raw_err.strip() else None
            if isinstance(decoded, dict):
                err_payload = decoded
        except Exception:
            err_payload = None
        return {
            "accepted": False,
            "status": int(exc.code),
            "payload": err_payload,
            "error": f"http_{int(exc.code)}",
        }
    except Exception as exc:
        return {
            "accepted": False,
            "status": None,
            "payload": None,
            "error": str(exc) or exc.__class__.__name__,
        }


def get_tray_status(config_path: Path) -> dict[str, Any]:
    paths = resolve_service_paths(config_path)
    state = _load_json_file(paths["tray_state_file"])
    pid = _parse_positive_int(state.get("pid"))
    alive = is_pid_alive(pid)
    return {
        "running": alive,
        "pid": pid if alive else None,
        "state_file": str(paths["tray_state_file"]),
    }


def get_service_status(config_path: Path) -> dict[str, Any]:
    paths = resolve_service_paths(config_path)
    pid, _, control = _resolve_live_service_pid(paths)
    alive = pid > 0
    probe_url = paths["dashboard_url"]
    if alive and _parse_positive_int(control.get("pid")) == pid:
        control_url, url_err = _resolve_control_url(control, paths["dashboard_url"])
        if not url_err and control_url:
            probe_url = control_url
    dash = probe_dashboard(probe_url)
    lifecycle = probe_runtime_lifecycle(config_path, timeout=1.0) if (alive or dash.get("online")) else {"online": False}
    tray = get_tray_status(config_path)
    return {
        "running": alive,
        "pid": pid if alive else None,
        "tray_running": tray["running"],
        "tray_pid": tray["pid"],
        "autostart_enabled": is_autostart_enabled(),
        "config_path": str(paths["config_path"]),
        "data_dir": str(paths["data_dir"]),
        "log_file": str(paths["log_file"]),
        "dashboard_url": paths["dashboard_url"],
        "dashboard": dash,
        "lifecycle": lifecycle,
    }


def ensure_service_running(
    config_path: Path,
    env_file: Path | None = None,
    wait_seconds: float = 8.0,
    open_browser: bool = False,
) -> dict[str, Any]:
    paths = resolve_service_paths(config_path)
    if not paths["config_path"].is_file():
        raise FileNotFoundError(f"配置文件不存在: {paths['config_path']}")

    current = get_service_status(config_path)
    if current["running"]:
        if open_browser:
            webbrowser.open(paths["dashboard_url"])
        return current

    paths["data_dir"].mkdir(parents=True, exist_ok=True)
    paths["log_dir"].mkdir(parents=True, exist_ok=True)
    _rotate_log_if_needed(paths["log_file"])

    cmd = _build_node_command(paths["config_path"], env_file=env_file)
    creationflags = (CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP) if sys.platform == "win32" else 0
    with open(paths["log_file"], "ab") as log_stream:
        header = f"\n--- Agent Loop starting at {time.strftime('%Y-%m-%d %H:%M:%S')} ---\n".encode("utf-8")
        log_stream.write(header)
        log_stream.flush()
        proc = subprocess.Popen(
            cmd,
            cwd=str(REPO_ROOT),
            stdin=subprocess.DEVNULL,
            stdout=log_stream,
            stderr=subprocess.STDOUT,
            creationflags=creationflags,
            close_fds=True,
        )

    state_payload = {
        "pid": proc.pid,
        "config_path": str(paths["config_path"]),
        "dashboard_url": paths["dashboard_url"],
        "started_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
    }
    paths["state_file"].write_text(json.dumps(state_payload, ensure_ascii=False, indent=2), encoding="utf-8")

    deadline = time.monotonic() + max(1.0, wait_seconds)
    while time.monotonic() < deadline:
        if not is_pid_alive(proc.pid):
            break
        if probe_dashboard(paths["dashboard_url"], timeout=0.6).get("online"):
            break
        time.sleep(0.25)

    status = get_service_status(config_path)
    if open_browser and status.get("running"):
        webbrowser.open(paths["dashboard_url"])
    return status


def stop_tray_shell(config_path: Path, timeout: float = 3.0) -> bool:
    paths = resolve_service_paths(config_path)
    state = _load_json_file(paths["tray_state_file"])
    tray_pid = int(state.get("pid") or 0)
    current_pid = os.getpid()

    closed_window = False
    if sys.platform == "win32":
        user32 = ctypes.windll.user32
        user32.FindWindowW.argtypes = [wintypes.LPCWSTR, wintypes.LPCWSTR]
        user32.FindWindowW.restype = wintypes.HWND
        user32.PostMessageW.argtypes = [wintypes.HWND, wintypes.UINT, ctypes.c_size_t, ctypes.c_ssize_t]
        user32.PostMessageW.restype = wintypes.BOOL
        for cls_name in (paths["tray_class_name"], "AgentLoopTrayWindowV4"):
            hwnd = int(user32.FindWindowW(cls_name, None) or 0)
            if hwnd:
                user32.PostMessageW(hwnd, WM_CLOSE, 0, 0)
                closed_window = True

    if tray_pid > 0 and tray_pid != current_pid and is_pid_alive(tray_pid):
        deadline = time.monotonic() + max(0.5, timeout)
        while time.monotonic() < deadline and is_pid_alive(tray_pid):
            time.sleep(0.1)
        if is_pid_alive(tray_pid):
            terminate_pid_tree(tray_pid)

    if tray_pid != current_pid:
        try:
            if paths["tray_state_file"].exists():
                paths["tray_state_file"].unlink()
        except OSError:
            pass
    return closed_window or tray_pid > 0


def stop_service(
    config_path: Path,
    *,
    stop_tray: bool = False,
    intent: str = "stop",
    mode: str = "immediate",
    wait_turn_seconds: float = 60.0,
    graceful_timeout: float = 15.0,
    reason: str = "windows_service_stop",
) -> dict[str, Any]:
    normalized_mode = _normalize_shutdown_mode(mode)
    if intent not in ("restart", "stop"):
        raise ValueError(f"Unsupported shutdown intent: {intent}")

    paths = resolve_service_paths(config_path)
    if stop_tray:
        stop_tray_shell(config_path)

    pid, _, _ = _resolve_live_service_pid(paths)
    graceful_response: dict[str, Any] | None = None
    fallback_reason: str | None = None

    if pid > 0 and is_pid_alive(pid):
        graceful_response = request_graceful_shutdown(
            config_path,
            pid=pid,
            intent=intent,
            mode=normalized_mode,
            wait_turn_seconds=wait_turn_seconds,
            reason=reason,
        )
        exited_gracefully = False
        if graceful_response.get("accepted"):
            wait_window = max(0.0, float(wait_turn_seconds)) if normalized_mode == "drain_turns" else 0.0
            deadline = time.monotonic() + max(0.0, float(graceful_timeout)) + wait_window
            while is_pid_alive(pid):
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    break
                time.sleep(min(0.2, remaining))
            exited_gracefully = not is_pid_alive(pid)
            if not exited_gracefully:
                fallback_reason = "graceful_timeout"
        else:
            fallback_reason = str(graceful_response.get("error") or "control_unavailable")

        if exited_gracefully:
            shutdown_method = "graceful"
        else:
            shutdown_method = "forced_fallback"
            terminate_pid_tree(pid)
            kill_deadline = time.monotonic() + 5.0
            while time.monotonic() < kill_deadline and is_pid_alive(pid):
                time.sleep(0.15)
    else:
        shutdown_method = "already_stopped"

    try:
        if paths["state_file"].exists():
            paths["state_file"].unlink()
    except OSError:
        pass

    if paths["control_file"].exists():
        latest_control = _load_json_file(paths["control_file"])
        latest_control_pid = _parse_positive_int(latest_control.get("pid"))
        should_unlink_control = False
        if shutdown_method == "forced_fallback":
            should_unlink_control = (
                latest_control_pid <= 0
                or latest_control_pid == pid
                or not is_pid_alive(latest_control_pid)
            )
        elif pid > 0 and latest_control_pid == pid and not is_pid_alive(pid):
            should_unlink_control = True
        elif pid == 0 and (latest_control_pid <= 0 or not is_pid_alive(latest_control_pid)):
            should_unlink_control = True
        if should_unlink_control:
            try:
                paths["control_file"].unlink()
            except OSError:
                pass

    status = get_service_status(config_path)
    status["shutdown"] = {
        "method": shutdown_method,
        "intent": intent,
        "mode": normalized_mode,
        "graceful_response": graceful_response,
        "fallback_reason": fallback_reason,
    }
    return status


def restart_service(
    config_path: Path,
    env_file: Path | None = None,
    *,
    mode: str = "immediate",
    wait_turn_seconds: float = 60.0,
    graceful_timeout: float = 15.0,
    reason: str = "windows_service_restart",
) -> dict[str, Any]:
    stop_res = stop_service(
        config_path,
        stop_tray=False,
        intent="restart",
        mode=mode,
        wait_turn_seconds=wait_turn_seconds,
        graceful_timeout=graceful_timeout,
        reason=reason,
    )
    start_res = ensure_service_running(config_path, env_file=env_file, wait_seconds=12.0)
    start_res["shutdown"] = stop_res.get("shutdown")
    return start_res


def find_pythonw() -> str:
    exe = Path(sys.executable)
    if exe.name.lower() == "pythonw.exe":
        return str(exe)
    sibling = exe.with_name("pythonw.exe")
    if sibling.is_file():
        return str(sibling)
    found = shutil.which("pythonw")
    return found or str(exe)


def launch_tray(
    config_path: Path,
    *,
    env_file: Path | None = None,
    silent: bool = False,
) -> dict[str, Any]:
    cfg_abs = config_path.resolve()
    if not cfg_abs.is_file():
        raise FileNotFoundError(f"配置文件不存在: {cfg_abs}")
    tray_script = Path(__file__).resolve().with_name("windows_tray.py")
    cmd = [find_pythonw(), str(tray_script), "--config", str(cfg_abs)]
    if env_file is not None:
        cmd.extend(["--env-file", str(env_file.resolve())])
    if silent:
        cmd.append("--silent")
    creationflags = (CREATE_NO_WINDOW | DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP) if sys.platform == "win32" else 0
    proc = subprocess.Popen(
        cmd,
        cwd=str(REPO_ROOT),
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        creationflags=creationflags,
        close_fds=True,
    )
    return {
        "launched": True,
        "tray_pid": proc.pid,
        "config_path": str(cfg_abs),
        "silent": silent,
    }


def is_autostart_enabled() -> bool:
    if sys.platform != "win32":
        return False
    import winreg

    try:
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, AUTOSTART_REG_PATH, 0, winreg.KEY_READ) as key:
            val, _ = winreg.QueryValueEx(key, AUTOSTART_VALUE_NAME)
            return bool(str(val).strip())
    except OSError:
        return False


def build_autostart_command(config_path: Path, env_file: Path | None = None) -> str:
    tray_script = Path(__file__).resolve().with_name("windows_tray.py")
    parts = [f'"{find_pythonw()}"', f'"{tray_script}"', "--config", f'"{config_path.resolve()}"']
    if env_file is not None:
        parts.extend(["--env-file", f'"{env_file.resolve()}"'])
    parts.append("--silent")
    return " ".join(parts)


def set_autostart_enabled(enabled: bool, config_path: Path, env_file: Path | None = None) -> bool:
    if sys.platform != "win32":
        return False
    import winreg

    with winreg.CreateKey(winreg.HKEY_CURRENT_USER, AUTOSTART_REG_PATH) as key:
        if enabled:
            cmd = build_autostart_command(config_path, env_file=env_file)
            winreg.SetValueEx(key, AUTOSTART_VALUE_NAME, 0, winreg.REG_SZ, cmd)
            return True
        try:
            winreg.DeleteValue(key, AUTOSTART_VALUE_NAME)
        except FileNotFoundError:
            pass
        return False


def _png_chunk(chunk_type: bytes, data: bytes) -> bytes:
    crc = zlib.crc32(chunk_type + data) & 0xFFFFFFFF
    return struct.pack(">I", len(data)) + chunk_type + data + struct.pack(">I", crc)


def _encode_rgba_png(width: int, height: int, pixels: bytes) -> bytes:
    rows = bytearray()
    stride = width * 4
    for y in range(height):
        rows.append(0)
        rows.extend(pixels[y * stride : (y + 1) * stride])
    ihdr = struct.pack(">IIBBBBB", width, height, 8, 6, 0, 0, 0)
    idat = zlib.compress(bytes(rows), level=9)
    return b"\x89PNG\r\n\x1a\n" + _png_chunk(b"IHDR", ihdr) + _png_chunk(b"IDAT", idat) + _png_chunk(b"IEND", b"")


def _blend(dst: tuple[int, int, int, int], src: tuple[int, int, int, int]) -> tuple[int, int, int, int]:
    sa = src[3] / 255.0
    da = dst[3] / 255.0
    out_a = sa + da * (1.0 - sa)
    if out_a <= 1e-6:
        return (0, 0, 0, 0)
    r = int(round((src[0] * sa + dst[0] * da * (1.0 - sa)) / out_a))
    g = int(round((src[1] * sa + dst[1] * da * (1.0 - sa)) / out_a))
    b = int(round((src[2] * sa + dst[2] * da * (1.0 - sa)) / out_a))
    return (min(255, r), min(255, g), min(255, b), min(255, int(round(out_a * 255.0))))


def _render_icon_rgba(size: int) -> bytes:
    buf = bytearray(size * size * 4)
    half = (size - 1) / 2.0
    corner_r = size * 0.24
    inner_half = half - corner_r
    ring_r = size * 0.285
    ring_thick = max(1.3, size * 0.095)
    node_r = max(1.4, size * 0.085)
    for y in range(size):
        ny = (y - half) / max(1.0, half)
        t = max(0.0, min(1.0, (ny + 1.0) * 0.5))
        for x in range(size):
            qx = max(abs(x - half) - inner_half, 0.0)
            qy = max(abs(y - half) - inner_half, 0.0)
            dist = math.hypot(qx, qy) - corner_r
            if dist > 0.9:
                pixel = (0, 0, 0, 0)
            else:
                alpha = 255 if dist <= -0.5 else int(round(255.0 * max(0.0, min(1.0, (0.9 - dist) / 1.4))))
                bg_r = int(round(24 + t * 20))
                bg_g = int(round(46 + t * 44))
                bg_b = int(round(126 + t * 62))
                pixel = (bg_r, bg_g, bg_b, alpha)
                if -2.2 <= dist <= -0.4:
                    pixel = _blend(pixel, (96, 210, 255, 75))
                dx = x - half
                dy = y - half
                rad = math.hypot(dx, dy)
                ring_dist = abs(rad - ring_r)
                angle = math.atan2(dy, dx)
                in_gap = (abs(angle) < 0.24) or (abs(abs(angle) - math.pi) < 0.24)
                if not in_gap and ring_dist <= ring_thick * 0.65:
                    edge = max(0.0, min(1.0, (ring_thick * 0.65 - ring_dist) / 0.85))
                    fg = (240, 250, 255, int(round(255 * edge))) if dy < 0 else (110, 231, 255, int(round(255 * edge)))
                    pixel = _blend(pixel, fg)
                for node_x, node_y, color in (
                    (half - ring_r, half, (255, 255, 255)),
                    (half + ring_r, half, (125, 245, 215)),
                ):
                    nd = math.hypot(x - node_x, y - node_y)
                    if nd <= node_r + 0.6:
                        edge = max(0.0, min(1.0, (node_r + 0.6 - nd) / 0.9))
                        pixel = _blend(pixel, (color[0], color[1], color[2], int(round(255 * edge))))
            idx = (y * size + x) * 4
            buf[idx : idx + 4] = bytes(pixel)
    return bytes(buf)


def build_ico_bytes(sizes: tuple[int, ...] = (16, 32, 48)) -> bytes:
    frames = [(sz, _encode_rgba_png(sz, sz, _render_icon_rgba(sz))) for sz in sizes]
    header = struct.pack("<HHH", 0, 1, len(frames))
    entries = bytearray()
    payload = bytearray()
    offset = 6 + 16 * len(frames)
    for sz, png in frames:
        dim = 0 if sz >= 256 else sz
        entries.extend(struct.pack("<BBBBHHII", dim, dim, 0, 0, 1, 32, len(png), offset))
        payload.extend(png)
        offset += len(png)
    return header + bytes(entries) + bytes(payload)


def ensure_tray_icon(data_dir: Path, *, overwrite: bool = False) -> Path:
    icon_path = data_dir / "agent-loop.ico"
    if not overwrite and icon_path.is_file() and icon_path.stat().st_size > 100:
        return icon_path
    data_dir.mkdir(parents=True, exist_ok=True)
    icon_path.write_bytes(build_ico_bytes((16, 32, 48)))
    return icon_path


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Windowless service supervisor for Agent Loop on Windows")
    parser.add_argument(
        "action",
        choices=("up", "start", "down", "stop", "restart", "status", "tray", "shortcut", "autostart"),
    )
    parser.add_argument("--config", default=str(REPO_ROOT / "config.json"))
    parser.add_argument("--env-file", default=None)
    parser.add_argument("--open", dest="open_browser", action="store_true", help="Open read-only dashboard after start")
    parser.add_argument("--silent", action="store_true", help="Launch tray silently without opening browser")
    parser.add_argument("--keep-tray", action="store_true", help="When stopping, keep tray shell alive")
    parser.add_argument(
        "--mode",
        choices=("immediate", "drain-turns"),
        default="immediate",
        help="Graceful shutdown mode for stop/restart (immediate / drain-turns)",
    )
    parser.add_argument(
        "--wait-turns-seconds",
        type=float,
        default=60.0,
        help="Maximum seconds to wait for active turns in drain-turns mode",
    )
    parser.add_argument("--name", default="Agent Loop", help="Shortcut display name for shortcut action")
    parser.add_argument("--no-desktop", action="store_true", help="Skip creating Desktop shortcut")
    parser.add_argument("--no-start-menu", action="store_true", help="Skip creating Start Menu shortcuts")
    parser.add_argument("--desktop-dir", default=None, help="Override Desktop folder for shortcut creation")
    parser.add_argument("--start-menu-dir", default=None, help="Override Start Menu folder for shortcut creation")
    parser.add_argument(
        "--state",
        choices=("status", "enable", "disable"),
        default="status",
        help="Autostart action mode (status / enable / disable)",
    )
    args = parser.parse_args(argv)

    cfg = Path(args.config)
    env_file = Path(args.env_file) if args.env_file else None
    shutdown_mode = "drain_turns" if args.mode == "drain-turns" else "immediate"
    if args.action in ("up", "start"):
        res = ensure_service_running(cfg, env_file=env_file, open_browser=args.open_browser)
    elif args.action in ("down", "stop"):
        res = stop_service(
            cfg,
            stop_tray=not args.keep_tray,
            intent="stop",
            mode=shutdown_mode,
            wait_turn_seconds=args.wait_turns_seconds,
        )
    elif args.action == "restart":
        res = restart_service(
            cfg,
            env_file=env_file,
            mode=shutdown_mode,
            wait_turn_seconds=args.wait_turns_seconds,
        )
    elif args.action == "tray":
        res = launch_tray(cfg, env_file=env_file, silent=args.silent)
    elif args.action == "shortcut":
        from windows_shortcuts import create_windows_shortcuts

        res = create_windows_shortcuts(
            config_path=cfg,
            env_file=env_file,
            name=args.name,
            desktop=not args.no_desktop,
            start_menu=not args.no_start_menu,
            desktop_dir=args.desktop_dir,
            start_menu_dir=args.start_menu_dir,
        )
    elif args.action == "autostart":
        if args.state == "enable":
            enabled = set_autostart_enabled(True, cfg, env_file=env_file)
        elif args.state == "disable":
            enabled = set_autostart_enabled(False, cfg, env_file=env_file)
        else:
            enabled = is_autostart_enabled()
        res = {
            "autostart_enabled": enabled,
            "config_path": str(cfg.resolve()),
            "command": build_autostart_command(cfg, env_file=env_file) if enabled else None,
        }
    else:
        res = get_service_status(cfg)

    print(json.dumps(res, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
