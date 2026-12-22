from __future__ import annotations

import contextlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import io
import json
from pathlib import Path
import socket
import struct
import subprocess
import sys
import tempfile
import threading
import time
from typing import Any
import unittest
from unittest import mock

SCRIPTS_DIR = Path(__file__).resolve().parent.parent / "scripts"
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

import windows_service  # noqa: E402
import windows_shortcuts  # noqa: E402
import windows_tray  # noqa: E402


def _find_unused_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


class _ControlServerHandle:
    def __init__(self, server: ThreadingHTTPServer, thread: threading.Thread, state: dict[str, Any]) -> None:
        self.server = server
        self.thread = thread
        self.state = state
        self.port = int(server.server_address[1])
        self.url = f"http://127.0.0.1:{self.port}"

    def close(self) -> None:
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=2.0)


@contextlib.contextmanager
def _run_mock_control_server(
    *,
    expected_token: str = "a" * 64,
    shutdown_status: int = 202,
    shutdown_payload: dict[str, Any] | None = None,
    lifecycle_payload: dict[str, Any] | None = None,
    on_shutdown: Any = None,
):
    state: dict[str, Any] = {"requests": []}

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
            return

        def _send_json(self, status: int, body: dict[str, Any]) -> None:
            raw = json.dumps(body).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def do_GET(self) -> None:  # noqa: N802
            if self.path == "/api/snapshot":
                self._send_json(200, {"runtime": {"status": "running"}, "tasks": []})
                return
            if self.path == "/api/v1/runtime/lifecycle":
                self._send_json(
                    200,
                    lifecycle_payload
                    or {
                        "pid": 12345,
                        "phase": "running",
                        "activeRunningCount": 1,
                        "waitingNativeRequestCount": 0,
                        "shutdown": None,
                    },
                )
                return
            self._send_json(404, {"error": "not_found"})

        def do_POST(self) -> None:  # noqa: N802
            length = int(self.headers.get("Content-Length") or 0)
            raw_body = self.rfile.read(length) if length > 0 else b""
            decoded_body: Any = None
            if raw_body:
                decoded_body = json.loads(raw_body.decode("utf-8"))
            token_header = self.headers.get("X-AgentLoop-Token")
            state["requests"].append(
                {
                    "path": self.path,
                    "token": token_header,
                    "content_type": self.headers.get("Content-Type"),
                    "accept": self.headers.get("Accept"),
                    "body": decoded_body,
                }
            )
            if self.path != "/api/v1/runtime/shutdown":
                self._send_json(404, {"error": "not_found"})
                return
            if token_header != expected_token:
                self._send_json(401, {"accepted": False, "error": "unauthorized"})
                return
            if on_shutdown is not None:
                on_shutdown(decoded_body)
            payload = (
                dict(shutdown_payload)
                if shutdown_payload is not None
                else {
                    "accepted": True,
                    "alreadyStopping": False,
                    "pid": 12345,
                    "intent": decoded_body.get("intent") if isinstance(decoded_body, dict) else "restart",
                    "mode": decoded_body.get("mode") if isinstance(decoded_body, dict) else "immediate",
                    "phase": "draining_critical",
                    "activeRunningCount": 0,
                    "waitingNativeRequestCount": 0,
                    "restartId": "test-restart-id",
                }
            )
            self._send_json(shutdown_status, payload)

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    handle = _ControlServerHandle(server, thread, state)
    try:
        yield handle
    finally:
        handle.close()


def _read_lnk_properties(lnk_path: Path) -> dict[str, str]:
    escaped = str(lnk_path).replace("'", "''")
    script = (
        "$ws = New-Object -ComObject WScript.Shell; "
        f"$sc = $ws.CreateShortcut('{escaped}'); "
        "[ordered]@{ TargetPath=$sc.TargetPath; Arguments=$sc.Arguments; "
        "WorkingDirectory=$sc.WorkingDirectory; IconLocation=$sc.IconLocation } | ConvertTo-Json"
    )
    res = subprocess.run(
        ["powershell", "-NoProfile", "-NonInteractive", "-Command", script],
        capture_output=True,
        text=True,
        encoding="utf-8",
        creationflags=windows_service.CREATE_NO_WINDOW if sys.platform == "win32" else 0,
        check=True,
    )
    return json.loads(res.stdout)


class WindowsLauncherTests(unittest.TestCase):
    def test_build_ico_contains_three_png_frames(self) -> None:
        raw = windows_service.build_ico_bytes((16, 32, 48))
        reserved, image_type, count = struct.unpack_from("<HHH", raw, 0)
        self.assertEqual((reserved, image_type, count), (0, 1, 3))
        sizes = [struct.unpack_from("<BB", raw, 6 + idx * 16) for idx in range(count)]
        self.assertEqual(sizes, [(16, 16), (32, 32), (48, 48)])

    def test_resolve_paths_and_autostart_command_include_silent_flag(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            cfg = Path(tmp) / "config.json"
            cfg.write_text(json.dumps({"dataDir": "./custom-data", "dashboard": {"port": 9876}}), encoding="utf-8")
            paths = windows_service.resolve_service_paths(cfg)
            self.assertEqual(paths["port"], 9876)
            self.assertEqual(paths["data_dir"], (Path(tmp) / "custom-data").resolve())
            self.assertTrue(paths["tray_class_name"].startswith("AgentLoopTrayWnd_"))
            self.assertTrue(paths["tray_mutex_name"].startswith("Local\\AgentLoopTray_"))

            cmd = windows_service.build_autostart_command(cfg)
            self.assertIn("windows_tray.py", cmd)
            self.assertIn("--silent", cmd)
            self.assertIn(str(cfg.resolve()), cmd)

    @unittest.skipUnless(sys.platform == "win32", "Windows-only shortcut test")
    def test_create_windows_shortcuts_in_isolated_temp_dirs(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            cfg = root / "config.json"
            cfg.write_text(json.dumps({"dataDir": "./data"}), encoding="utf-8")
            desk_dir = root / "Desktop"
            menu_dir = root / "StartMenu"

            res = windows_shortcuts.create_windows_shortcuts(
                config_path=cfg,
                name="Agent Loop Test",
                desktop=True,
                start_menu=True,
                desktop_dir=desk_dir,
                start_menu_dir=menu_dir,
            )
            self.assertTrue(res["ok"])
            icon_path = Path(res["icon_path"])
            self.assertTrue(icon_path.is_file())

            desktop_lnk = Path(res["shortcuts"]["desktop_launch"])
            menu_launch_lnk = Path(res["shortcuts"]["start_menu_launch"])
            menu_stop_lnk = Path(res["shortcuts"]["start_menu_stop"])
            self.assertTrue(desktop_lnk.is_file())
            self.assertTrue(menu_launch_lnk.is_file())
            self.assertTrue(menu_stop_lnk.is_file())

            launch_props = _read_lnk_properties(desktop_lnk)
            self.assertTrue(launch_props["TargetPath"].lower().endswith("pythonw.exe"))
            self.assertIn("windows_tray.py", launch_props["Arguments"])
            self.assertIn(str(cfg.resolve()), launch_props["Arguments"])
            self.assertNotIn("--silent", launch_props["Arguments"])

            stop_props = _read_lnk_properties(menu_stop_lnk)
            self.assertTrue(stop_props["TargetPath"].lower().endswith("pythonw.exe"))
            self.assertIn("windows_service.py", stop_props["Arguments"])
            self.assertIn("down", stop_props["Arguments"])

    def test_resolve_service_paths_includes_runtime_control_file(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            cfg = Path(tmp) / "config.json"
            cfg.write_text(json.dumps({"dataDir": "./isolated-data", "dashboard": {"port": _find_unused_port()}}), encoding="utf-8")
            paths = windows_service.resolve_service_paths(cfg)
            self.assertEqual(paths["control_file"], paths["data_dir"] / "runtime-control.json")

    def test_graceful_stop_sends_http_request_and_skips_force_kill(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            token = "f" * 64
            live_pids = {41001}
            killed_pids: list[int] = []

            def on_shutdown(_body: Any) -> None:
                threading.Timer(0.05, lambda: live_pids.discard(41001)).start()

            with _run_mock_control_server(expected_token=token, shutdown_status=202, on_shutdown=on_shutdown) as srv:
                cfg = root / "config.json"
                cfg.write_text(json.dumps({"dataDir": "./data", "dashboard": {"port": srv.port}}), encoding="utf-8")
                paths = windows_service.resolve_service_paths(cfg)
                paths["data_dir"].mkdir(parents=True, exist_ok=True)
                paths["state_file"].write_text(json.dumps({"pid": 41001}), encoding="utf-8")
                paths["control_file"].write_text(
                    json.dumps({"version": 1, "pid": 41001, "port": srv.port, "url": srv.url, "token": token}),
                    encoding="utf-8",
                )

                with (
                    mock.patch.object(windows_service, "is_pid_alive", side_effect=lambda p: p in live_pids),
                    mock.patch.object(windows_service, "terminate_pid_tree", side_effect=lambda p: killed_pids.append(p)),
                ):
                    res = windows_service.stop_service(cfg, stop_tray=False, graceful_timeout=2.0)

            self.assertEqual(killed_pids, [])
            self.assertEqual(len(srv.state["requests"]), 1)
            req = srv.state["requests"][0]
            self.assertEqual(req["path"], "/api/v1/runtime/shutdown")
            self.assertEqual(req["token"], token)
            self.assertEqual(
                req["body"],
                {
                    "intent": "stop",
                    "mode": "immediate",
                    "waitTurnTimeoutMs": 0,
                    "criticalDrainTimeoutMs": 5000,
                    "reason": "windows_service_stop",
                },
            )
            self.assertFalse(res["running"])
            self.assertEqual(res["shutdown"]["method"], "graceful")
            self.assertEqual(res["shutdown"]["intent"], "stop")
            self.assertEqual(res["shutdown"]["mode"], "immediate")
            self.assertIsNone(res["shutdown"]["fallback_reason"])
            self.assertTrue(res["shutdown"]["graceful_response"]["accepted"])
            self.assertEqual(res["shutdown"]["graceful_response"]["status"], 202)
            self.assertFalse(paths["state_file"].exists())
            self.assertFalse(paths["control_file"].exists())

    def test_graceful_restart_drain_turns_and_cli_flags(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            token = "c" * 64
            live_pids = {42002}
            killed_pids: list[int] = []

            def on_shutdown(_body: Any) -> None:
                live_pids.discard(42002)

            with _run_mock_control_server(expected_token=token, shutdown_status=200, on_shutdown=on_shutdown) as srv:
                cfg = root / "config.json"
                cfg.write_text(json.dumps({"dataDir": "./data", "dashboard": {"port": srv.port}}), encoding="utf-8")
                paths = windows_service.resolve_service_paths(cfg)
                paths["data_dir"].mkdir(parents=True, exist_ok=True)
                paths["state_file"].write_text(json.dumps({"pid": 42002}), encoding="utf-8")
                paths["control_file"].write_text(
                    json.dumps({"version": 1, "pid": 42002, "port": srv.port, "url": srv.url, "token": token}),
                    encoding="utf-8",
                )

                fake_start = {"running": True, "pid": 42099, "dashboard": {"online": True}}
                with (
                    mock.patch.object(windows_service, "is_pid_alive", side_effect=lambda p: p in live_pids),
                    mock.patch.object(windows_service, "terminate_pid_tree", side_effect=lambda p: killed_pids.append(p)),
                    mock.patch.object(windows_service, "ensure_service_running", return_value=dict(fake_start)) as ensure_mock,
                ):
                    res = windows_service.restart_service(
                        cfg,
                        mode="drain_turns",
                        wait_turn_seconds=60.0,
                        graceful_timeout=2.0,
                        reason="tray_restart_drain_turns",
                    )

            self.assertEqual(killed_pids, [])
            ensure_mock.assert_called_once_with(cfg, env_file=None, wait_seconds=12.0)
            self.assertTrue(res["running"])
            self.assertEqual(res["pid"], 42099)
            self.assertEqual(res["shutdown"]["method"], "graceful")
            self.assertEqual(res["shutdown"]["intent"], "restart")
            self.assertEqual(res["shutdown"]["mode"], "drain_turns")
            req = srv.state["requests"][0]
            self.assertEqual(req["body"]["intent"], "restart")
            self.assertEqual(req["body"]["mode"], "drain_turns")
            self.assertEqual(req["body"]["waitTurnTimeoutMs"], 60000)
            self.assertEqual(req["body"]["reason"], "tray_restart_drain_turns")

            with mock.patch.object(windows_service, "restart_service", return_value={"running": True, "shutdown": {"method": "graceful"}}) as restart_mock:
                buf = io.StringIO()
                with contextlib.redirect_stdout(buf):
                    rc = windows_service.main(["restart", "--config", str(cfg), "--mode", "drain-turns", "--wait-turns-seconds", "45"])
                self.assertEqual(rc, 0)
                restart_mock.assert_called_once_with(
                    cfg,
                    env_file=None,
                    mode="drain_turns",
                    wait_turn_seconds=45.0,
                )
                self.assertEqual(json.loads(buf.getvalue())["shutdown"]["method"], "graceful")

            with mock.patch.object(windows_service, "stop_service", return_value={"running": False, "shutdown": {"method": "graceful"}}) as stop_mock:
                buf = io.StringIO()
                with contextlib.redirect_stdout(buf):
                    rc = windows_service.main(
                        ["down", "--config", str(cfg), "--keep-tray", "--mode", "drain-turns", "--wait-turns-seconds", "30"]
                    )
                self.assertEqual(rc, 0)
                stop_mock.assert_called_once_with(
                    cfg,
                    stop_tray=False,
                    intent="stop",
                    mode="drain_turns",
                    wait_turn_seconds=30.0,
                )

    def test_timeout_fallback_calls_terminate_pid_tree(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            token = "b" * 64
            live_pids = {43003}
            killed_pids: list[int] = []

            def fake_kill(pid: int) -> None:
                killed_pids.append(pid)
                live_pids.discard(pid)

            with _run_mock_control_server(expected_token=token, shutdown_status=202) as srv:
                cfg = root / "config.json"
                cfg.write_text(json.dumps({"dataDir": "./data", "dashboard": {"port": srv.port}}), encoding="utf-8")
                paths = windows_service.resolve_service_paths(cfg)
                paths["data_dir"].mkdir(parents=True, exist_ok=True)
                paths["state_file"].write_text(json.dumps({"pid": 43003}), encoding="utf-8")
                paths["control_file"].write_text(
                    json.dumps({"version": 1, "pid": 43003, "port": srv.port, "url": srv.url, "token": token}),
                    encoding="utf-8",
                )

                with (
                    mock.patch.object(windows_service, "is_pid_alive", side_effect=lambda p: p in live_pids),
                    mock.patch.object(windows_service, "terminate_pid_tree", side_effect=fake_kill),
                ):
                    res = windows_service.stop_service(cfg, stop_tray=False, graceful_timeout=0.25)

            self.assertEqual(len(srv.state["requests"]), 1)
            self.assertEqual(killed_pids, [43003])
            self.assertEqual(res["shutdown"]["method"], "forced_fallback")
            self.assertEqual(res["shutdown"]["fallback_reason"], "graceful_timeout")
            self.assertFalse(paths["state_file"].exists())
            self.assertFalse(paths["control_file"].exists())

    def test_missing_stale_pid_and_unreachable_control_fallbacks(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            unused_port = _find_unused_port()
            cfg = root / "config.json"
            cfg.write_text(json.dumps({"dataDir": "./data", "dashboard": {"port": unused_port}}), encoding="utf-8")
            paths = windows_service.resolve_service_paths(cfg)
            paths["data_dir"].mkdir(parents=True, exist_ok=True)

            live_pids = {44001}
            killed_pids: list[int] = []
            paths["state_file"].write_text(json.dumps({"pid": 44001}), encoding="utf-8")
            with (
                mock.patch.object(windows_service, "is_pid_alive", side_effect=lambda p: p in live_pids),
                mock.patch.object(
                    windows_service,
                    "terminate_pid_tree",
                    side_effect=lambda p: (killed_pids.append(p), live_pids.discard(p)),
                ),
            ):
                res_missing = windows_service.stop_service(cfg)
            self.assertEqual(killed_pids, [44001])
            self.assertEqual(res_missing["shutdown"]["method"], "forced_fallback")
            self.assertEqual(res_missing["shutdown"]["fallback_reason"], "control_unavailable")

            token = "d" * 64
            with _run_mock_control_server(expected_token=token) as srv:
                live_pids = {44002}
                killed_pids = []
                paths["state_file"].write_text(json.dumps({"pid": 44002}), encoding="utf-8")
                paths["control_file"].write_text(
                    json.dumps({"version": 1, "pid": 99999, "port": srv.port, "url": srv.url, "token": token}),
                    encoding="utf-8",
                )
                with (
                    mock.patch.object(windows_service, "is_pid_alive", side_effect=lambda p: p in live_pids),
                    mock.patch.object(
                        windows_service,
                        "terminate_pid_tree",
                        side_effect=lambda p: (killed_pids.append(p), live_pids.discard(p)),
                    ),
                ):
                    direct = windows_service.request_graceful_shutdown(cfg, pid=44002)
                    self.assertFalse(direct["accepted"])
                    self.assertEqual(direct["error"], "control_pid_mismatch")

                    res_mismatch = windows_service.stop_service(cfg)
                self.assertEqual(srv.state["requests"], [])
                self.assertEqual(killed_pids, [44002])
                self.assertEqual(res_mismatch["shutdown"]["method"], "forced_fallback")
                self.assertEqual(res_mismatch["shutdown"]["fallback_reason"], "control_pid_mismatch")

                paths["control_file"].write_text(
                    json.dumps({"version": 1, "pid": 44003, "url": "http://127.0.0.1.evil.com:8787", "token": token}),
                    encoding="utf-8",
                )
                bad_url_res = windows_service.request_graceful_shutdown(cfg, pid=44003)
                self.assertFalse(bad_url_res["accepted"])
                self.assertEqual(bad_url_res["error"], "invalid_control_url")
                self.assertEqual(srv.state["requests"], [])

            closed_port = _find_unused_port()
            live_pids = {44004}
            killed_pids = []
            paths["state_file"].write_text(json.dumps({"pid": 44004}), encoding="utf-8")
            paths["control_file"].write_text(
                json.dumps(
                    {
                        "version": 1,
                        "pid": 44004,
                        "port": closed_port,
                        "url": f"http://127.0.0.1:{closed_port}",
                        "token": token,
                    }
                ),
                encoding="utf-8",
            )
            with (
                mock.patch.object(windows_service, "is_pid_alive", side_effect=lambda p: p in live_pids),
                mock.patch.object(
                    windows_service,
                    "terminate_pid_tree",
                    side_effect=lambda p: (killed_pids.append(p), live_pids.discard(p)),
                ),
            ):
                res_unreachable = windows_service.stop_service(cfg)
            self.assertEqual(killed_pids, [44004])
            self.assertEqual(res_unreachable["shutdown"]["method"], "forced_fallback")
            self.assertTrue(bool(res_unreachable["shutdown"]["fallback_reason"]))

    def test_pid_recovery_lifecycle_probe_and_already_stopped(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            token = "e" * 64
            live_pids = {45005}
            killed_pids: list[int] = []

            def on_shutdown(_body: Any) -> None:
                live_pids.discard(45005)

            lifecycle_data = {
                "pid": 45005,
                "phase": "running",
                "activeRunningCount": 2,
                "waitingNativeRequestCount": 1,
                "shutdown": None,
            }
            with _run_mock_control_server(
                expected_token=token,
                lifecycle_payload=lifecycle_data,
                on_shutdown=on_shutdown,
            ) as srv:
                cfg = root / "config.json"
                cfg.write_text(json.dumps({"dataDir": "./data", "dashboard": {"port": srv.port}}), encoding="utf-8")
                paths = windows_service.resolve_service_paths(cfg)
                paths["data_dir"].mkdir(parents=True, exist_ok=True)
                paths["control_file"].write_text(
                    json.dumps({"version": 1, "pid": 45005, "port": srv.port, "url": srv.url, "token": token}),
                    encoding="utf-8",
                )

                with (
                    mock.patch.object(windows_service, "is_pid_alive", side_effect=lambda p: p in live_pids),
                    mock.patch.object(windows_service, "terminate_pid_tree", side_effect=lambda p: killed_pids.append(p)),
                ):
                    status = windows_service.get_service_status(cfg)
                    self.assertTrue(status["running"])
                    self.assertEqual(status["pid"], 45005)
                    self.assertTrue(status["lifecycle"]["online"])
                    self.assertEqual(status["lifecycle"]["activeRunningCount"], 2)
                    self.assertEqual(status["lifecycle"]["waitingNativeRequestCount"], 1)

                    stop_res = windows_service.stop_service(cfg, graceful_timeout=2.0)
                    self.assertEqual(killed_pids, [])
                    self.assertEqual(stop_res["shutdown"]["method"], "graceful")

                    already_res = windows_service.stop_service(cfg)
                    self.assertEqual(already_res["shutdown"]["method"], "already_stopped")

    def test_real_short_lived_python_subprocess_graceful_stop(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            stop_flag = root / "stop.flag"
            token = "1" * 64
            child_code = (
                "import pathlib, time; "
                f"flag = pathlib.Path(r'{str(stop_flag)}'); "
                "deadline = time.monotonic() + 10.0\n"
                "while time.monotonic() < deadline and not flag.exists():\n"
                "    time.sleep(0.05)\n"
            )
            creationflags = windows_service.CREATE_NO_WINDOW if sys.platform == "win32" else 0
            proc = subprocess.Popen(
                [sys.executable, "-c", child_code],
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                creationflags=creationflags,
            )
            try:
                with _run_mock_control_server(
                    expected_token=token,
                    on_shutdown=lambda _b: stop_flag.write_text("stop", encoding="utf-8"),
                ) as srv:
                    cfg = root / "config.json"
                    cfg.write_text(json.dumps({"dataDir": "./data", "dashboard": {"port": srv.port}}), encoding="utf-8")
                    paths = windows_service.resolve_service_paths(cfg)
                    paths["data_dir"].mkdir(parents=True, exist_ok=True)
                    paths["state_file"].write_text(json.dumps({"pid": proc.pid}), encoding="utf-8")
                    paths["control_file"].write_text(
                        json.dumps({"version": 1, "pid": proc.pid, "port": srv.port, "url": srv.url, "token": token}),
                        encoding="utf-8",
                    )

                    res = windows_service.stop_service(cfg, graceful_timeout=3.0)
                    self.assertEqual(res["shutdown"]["method"], "graceful")
                    self.assertFalse(res["running"])
                    self.assertFalse(windows_service.is_pid_alive(proc.pid))
            finally:
                if proc.poll() is None:
                    proc.kill()
                proc.wait(timeout=5.0)

    def test_tray_restart_lock_menu_labels_and_exit_sequence(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            cfg = root / "config.json"
            cfg.write_text(json.dumps({"dataDir": "./data", "dashboard": {"port": _find_unused_port()}}), encoding="utf-8")
            app = windows_tray.AgentLoopTrayApp(cfg, open_on_start=False)

            notifications: list[dict[str, Any]] = []

            def record_notify(action: int, tip: str = "Agent Loop", title: str = "", info: str = "") -> None:
                notifications.append({"action": action, "tip": tip, "title": title, "info": info})

            started_event = threading.Event()
            release_event = threading.Event()
            restart_calls: list[dict[str, Any]] = []

            def blocking_restart(config_path: Path, env_file: Path | None = None, **kwargs: Any) -> dict[str, Any]:
                restart_calls.append({"config_path": config_path, "env_file": env_file, **kwargs})
                started_event.set()
                release_event.wait(timeout=5.0)
                return {
                    "running": True,
                    "shutdown": {"method": "graceful"},
                }

            with mock.patch.object(app, "_notify_icon", side_effect=record_notify):
                with mock.patch.object(windows_tray, "restart_service", side_effect=blocking_restart):
                    t1 = threading.Thread(
                        target=app._restart_async,
                        kwargs={"mode": "immediate", "wait_turn_seconds": 60.0},
                        daemon=True,
                    )
                    t1.start()
                    self.assertTrue(started_event.wait(timeout=2.0))

                    app._handle_command(windows_tray.ID_RESTART_DRAIN)
                    self.assertEqual(len(restart_calls), 1)
                    self.assertTrue(any("后台服务正在重启中，请稍候。" in n["info"] for n in notifications))

                    release_event.set()
                    t1.join(timeout=3.0)

                self.assertEqual(len(restart_calls), 1)
                self.assertEqual(restart_calls[0]["mode"], "immediate")
                self.assertEqual(restart_calls[0]["reason"], "tray_restart_immediate")
                self.assertTrue(any("已完成优雅重启，执行中的任务将自动续跑。" in n["info"] for n in notifications))

                notifications.clear()
                with mock.patch.object(
                    windows_tray,
                    "restart_service",
                    return_value={"running": True, "shutdown": {"method": "forced_fallback"}},
                ) as drain_mock:
                    app._restart_async(mode="drain_turns", wait_turn_seconds=60.0)
                drain_mock.assert_called_once_with(
                    app.config_path,
                    env_file=None,
                    mode="drain_turns",
                    wait_turn_seconds=60.0,
                    reason="tray_restart_drain_turns",
                )
                self.assertTrue(any("正在等待当前回合收尾（最多 60 秒）" in n["info"] for n in notifications))
                self.assertTrue(any("优雅停机超时或旧版服务未响应，已强制重启并重新拉起。" in n["info"] for n in notifications))

                notifications.clear()
                app.hwnd = 987654
                exit_done = threading.Event()
                stop_calls: list[dict[str, Any]] = []
                posted_msgs: list[tuple[int, int, int, int]] = []

                def fake_stop(config_path: Path, **kwargs: Any) -> dict[str, Any]:
                    stop_calls.append({"config_path": config_path, **kwargs})
                    return {"running": False}

                def fake_post_message(hwnd: int, msg: int, wparam: int, lparam: int) -> int:
                    posted_msgs.append((hwnd, msg, wparam, lparam))
                    exit_done.set()
                    return 1

                with (
                    mock.patch.object(windows_tray, "stop_service", side_effect=fake_stop),
                    mock.patch.object(windows_tray._user32, "PostMessageW", side_effect=fake_post_message),
                ):
                    app._handle_command(windows_tray.ID_EXIT_ALL)
                    self.assertTrue(exit_done.wait(timeout=3.0))

                self.assertTrue(app._stop_event.is_set())
                self.assertTrue(any("正在优雅停止后台服务…" in n["tip"] for n in notifications))
                self.assertEqual(len(stop_calls), 1)
                self.assertEqual(stop_calls[0]["stop_tray"], False)
                self.assertEqual(stop_calls[0]["intent"], "stop")
                self.assertEqual(stop_calls[0]["mode"], "immediate")
                self.assertEqual(stop_calls[0]["reason"], "tray_exit")
                self.assertEqual(posted_msgs, [(987654, windows_tray.WM_CLOSE, 0, 0)])

            if sys.platform == "win32":
                menu_items: list[tuple[int, str | None]] = []
                with (
                    mock.patch.object(windows_tray._user32, "CreatePopupMenu", return_value=123),
                    mock.patch.object(
                        windows_tray._user32,
                        "AppendMenuW",
                        side_effect=lambda _m, _f, cid, text: menu_items.append((int(cid), text)) or 1,
                    ),
                    mock.patch.object(windows_tray._user32, "SetMenuDefaultItem", return_value=1),
                    mock.patch.object(windows_tray._user32, "GetCursorPos", return_value=1),
                    mock.patch.object(windows_tray._user32, "SetForegroundWindow", return_value=1),
                    mock.patch.object(windows_tray._user32, "TrackPopupMenu", return_value=1),
                    mock.patch.object(windows_tray._user32, "DestroyMenu", return_value=1),
                ):
                    app._show_context_menu()
                labels = {cid: text for cid, text in menu_items}
                self.assertEqual(labels[windows_tray.ID_RESTART_SERVICE], "立即重启后台服务（自动续跑）")
                self.assertEqual(labels[windows_tray.ID_RESTART_DRAIN], "等待当前回合收尾后重启（最多 60 秒）")


if __name__ == "__main__":
    unittest.main()
