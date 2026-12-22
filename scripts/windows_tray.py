from __future__ import annotations

import argparse
import ctypes
from ctypes import wintypes
import json
import os
from pathlib import Path
import sys
import threading
import time
from typing import Any
import webbrowser

SCRIPT_DIR = Path(__file__).resolve().parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

from windows_service import (  # noqa: E402
    REPO_ROOT,
    ensure_service_running,
    ensure_tray_icon,
    get_service_status,
    is_autostart_enabled,
    resolve_service_paths,
    restart_service,
    set_autostart_enabled,
    stop_service,
)

WM_DESTROY = 0x0002
WM_CLOSE = 0x0010
WM_COMMAND = 0x0111
WM_USER = 0x0400
WM_TRAYICON = WM_USER + 20
WM_LBUTTONDBLCLK = 0x0203
WM_RBUTTONUP = 0x0205
NIN_BALLOONUSERCLICK = WM_USER + 5

NIM_ADD = 0x00000000
NIM_MODIFY = 0x00000001
NIM_DELETE = 0x00000002
NIF_MESSAGE = 0x00000001
NIF_ICON = 0x00000002
NIF_TIP = 0x00000004
NIF_INFO = 0x00000010
NIIF_INFO = 0x00000001

IMAGE_ICON = 1
LR_LOADFROMFILE = 0x00000010
LR_DEFAULTSIZE = 0x00000040
IDI_APPLICATION = 32512

MF_STRING = 0x00000000
MF_CHECKED = 0x00000008
MF_SEPARATOR = 0x00000800
TPM_LEFTALIGN = 0x0000
TPM_BOTTOMALIGN = 0x0020
TPM_RIGHTBUTTON = 0x0002
ERROR_ALREADY_EXISTS = 183

ID_OPEN_DASHBOARD = 1001
ID_OPEN_LOGS = 1002
ID_RESTART_SERVICE = 1003
ID_TOGGLE_AUTOSTART = 1004
ID_EXIT_ALL = 1005
ID_RESTART_DRAIN = 1006

if sys.platform == "win32":
    LRESULT = ctypes.c_ssize_t
    WPARAM = ctypes.c_size_t
    LPARAM = ctypes.c_ssize_t
    WNDPROC = ctypes.WINFUNCTYPE(LRESULT, wintypes.HWND, wintypes.UINT, WPARAM, LPARAM)

    class GUID(ctypes.Structure):
        _fields_ = [
            ("Data1", wintypes.DWORD),
            ("Data2", wintypes.WORD),
            ("Data3", wintypes.WORD),
            ("Data4", ctypes.c_ubyte * 8),
        ]

    class WNDCLASSW(ctypes.Structure):
        _fields_ = [
            ("style", wintypes.UINT),
            ("lpfnWndProc", WNDPROC),
            ("cbClsExtra", ctypes.c_int),
            ("cbWndExtra", ctypes.c_int),
            ("hInstance", wintypes.HINSTANCE),
            ("hIcon", wintypes.HICON),
            ("hCursor", wintypes.HANDLE),
            ("hbrBackground", wintypes.HBRUSH),
            ("lpszMenuName", wintypes.LPCWSTR),
            ("lpszClassName", wintypes.LPCWSTR),
        ]

    class NOTIFYICONDATAW(ctypes.Structure):
        _fields_ = [
            ("cbSize", wintypes.DWORD),
            ("hWnd", wintypes.HWND),
            ("uID", wintypes.UINT),
            ("uFlags", wintypes.UINT),
            ("uCallbackMessage", wintypes.UINT),
            ("hIcon", wintypes.HICON),
            ("szTip", wintypes.WCHAR * 128),
            ("dwState", wintypes.DWORD),
            ("dwStateMask", wintypes.DWORD),
            ("szInfo", wintypes.WCHAR * 256),
            ("uTimeoutOrVersion", wintypes.UINT),
            ("szInfoTitle", wintypes.WCHAR * 64),
            ("dwInfoFlags", wintypes.DWORD),
            ("guidItem", GUID),
            ("hBalloonIcon", wintypes.HICON),
        ]

    class POINT(ctypes.Structure):
        _fields_ = [("x", wintypes.LONG), ("y", wintypes.LONG)]

    class MSG(ctypes.Structure):
        _fields_ = [
            ("hwnd", wintypes.HWND),
            ("message", wintypes.UINT),
            ("wParam", WPARAM),
            ("lParam", LPARAM),
            ("time", wintypes.DWORD),
            ("pt", POINT),
        ]

    _user32 = ctypes.windll.user32
    _shell32 = ctypes.windll.shell32
    _kernel32 = ctypes.windll.kernel32

    _user32.DefWindowProcW.argtypes = [wintypes.HWND, wintypes.UINT, WPARAM, LPARAM]
    _user32.DefWindowProcW.restype = LRESULT
    _user32.RegisterClassW.argtypes = [ctypes.POINTER(WNDCLASSW)]
    _user32.RegisterClassW.restype = wintypes.ATOM
    _user32.CreateWindowExW.argtypes = [
        wintypes.DWORD,
        wintypes.LPCWSTR,
        wintypes.LPCWSTR,
        wintypes.DWORD,
        ctypes.c_int,
        ctypes.c_int,
        ctypes.c_int,
        ctypes.c_int,
        wintypes.HWND,
        wintypes.HMENU,
        wintypes.HINSTANCE,
        wintypes.LPVOID,
    ]
    _user32.CreateWindowExW.restype = wintypes.HWND
    _user32.LoadImageW.argtypes = [
        wintypes.HINSTANCE,
        wintypes.LPCWSTR,
        wintypes.UINT,
        ctypes.c_int,
        ctypes.c_int,
        wintypes.UINT,
    ]
    _user32.LoadImageW.restype = wintypes.HANDLE
    _user32.LoadIconW.argtypes = [wintypes.HINSTANCE, wintypes.LPCWSTR]
    _user32.LoadIconW.restype = wintypes.HICON
    _user32.DestroyIcon.argtypes = [wintypes.HICON]
    _user32.DestroyIcon.restype = wintypes.BOOL
    _user32.CreatePopupMenu.argtypes = []
    _user32.CreatePopupMenu.restype = wintypes.HMENU
    _user32.AppendMenuW.argtypes = [wintypes.HMENU, wintypes.UINT, ctypes.c_size_t, wintypes.LPCWSTR]
    _user32.AppendMenuW.restype = wintypes.BOOL
    _user32.SetMenuDefaultItem.argtypes = [wintypes.HMENU, wintypes.UINT, wintypes.UINT]
    _user32.SetMenuDefaultItem.restype = wintypes.BOOL
    _user32.TrackPopupMenu.argtypes = [
        wintypes.HMENU,
        wintypes.UINT,
        ctypes.c_int,
        ctypes.c_int,
        ctypes.c_int,
        wintypes.HWND,
        wintypes.LPVOID,
    ]
    _user32.TrackPopupMenu.restype = wintypes.BOOL
    _user32.DestroyMenu.argtypes = [wintypes.HMENU]
    _user32.DestroyMenu.restype = wintypes.BOOL
    _user32.SetForegroundWindow.argtypes = [wintypes.HWND]
    _user32.SetForegroundWindow.restype = wintypes.BOOL
    _user32.GetCursorPos.argtypes = [ctypes.POINTER(POINT)]
    _user32.GetCursorPos.restype = wintypes.BOOL
    _user32.PostMessageW.argtypes = [wintypes.HWND, wintypes.UINT, WPARAM, LPARAM]
    _user32.PostMessageW.restype = wintypes.BOOL
    _user32.RegisterWindowMessageW.argtypes = [wintypes.LPCWSTR]
    _user32.RegisterWindowMessageW.restype = wintypes.UINT
    _user32.PostQuitMessage.argtypes = [ctypes.c_int]
    _user32.DestroyWindow.argtypes = [wintypes.HWND]
    _user32.GetMessageW.argtypes = [ctypes.POINTER(MSG), wintypes.HWND, wintypes.UINT, wintypes.UINT]
    _user32.GetMessageW.restype = ctypes.c_int
    _user32.TranslateMessage.argtypes = [ctypes.POINTER(MSG)]
    _user32.DispatchMessageW.argtypes = [ctypes.POINTER(MSG)]
    _shell32.Shell_NotifyIconW.argtypes = [wintypes.DWORD, ctypes.POINTER(NOTIFYICONDATAW)]
    _shell32.Shell_NotifyIconW.restype = wintypes.BOOL
    _kernel32.GetModuleHandleW.argtypes = [wintypes.LPCWSTR]
    _kernel32.GetModuleHandleW.restype = wintypes.HINSTANCE
    _kernel32.CreateMutexW.argtypes = [wintypes.LPVOID, wintypes.BOOL, wintypes.LPCWSTR]
    _kernel32.CreateMutexW.restype = wintypes.HANDLE
    _kernel32.GetLastError.argtypes = []
    _kernel32.GetLastError.restype = wintypes.DWORD
    _kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
    _kernel32.CloseHandle.restype = wintypes.BOOL


class AgentLoopTrayApp:
    def __init__(self, config_path: Path, env_file: Path | None = None, open_on_start: bool = True) -> None:
        self.config_path = config_path.resolve()
        self.env_file = env_file.resolve() if env_file else None
        self.open_on_start = open_on_start
        self.paths = resolve_service_paths(self.config_path)
        self.hwnd: int = 0
        self.hicon: int = 0
        self._owns_hicon = False
        self.mutex_handle: int = 0
        self._stop_event = threading.Event()
        self._restart_lock = threading.Lock()
        self._restarting = False
        self._restart_idle = threading.Event()
        self._restart_idle.set()
        self._exit_lock = threading.Lock()
        self._exiting = False
        self._wndproc_ref: Any = None
        self._wm_taskbar_created: int = int(_user32.RegisterWindowMessageW("TaskbarCreated")) if sys.platform == "win32" else 0
        self._last_tip: str = "Agent Loop"

    def _acquire_single_instance_mutex(self) -> bool:
        handle = _kernel32.CreateMutexW(None, False, self.paths["tray_mutex_name"])
        if not handle:
            return True
        if _kernel32.GetLastError() == ERROR_ALREADY_EXISTS:
            _kernel32.CloseHandle(handle)
            return False
        self.mutex_handle = int(handle)
        return True

    def _write_tray_state(self) -> None:
        try:
            self.paths["data_dir"].mkdir(parents=True, exist_ok=True)
            payload = {
                "pid": os.getpid(),
                "config_path": str(self.config_path),
                "window_class": self.paths["tray_class_name"],
                "started_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            }
            self.paths["tray_state_file"].write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
        except OSError:
            pass

    def _clear_tray_state(self) -> None:
        try:
            if self.paths["tray_state_file"].exists():
                self.paths["tray_state_file"].unlink()
        except OSError:
            pass

    def _notify_icon(self, action: int, tip: str = "Agent Loop", title: str = "", info: str = "") -> None:
        if not self.hwnd:
            return
        self._last_tip = tip or self._last_tip
        nid = NOTIFYICONDATAW()
        nid.cbSize = ctypes.sizeof(NOTIFYICONDATAW)
        nid.hWnd = self.hwnd
        nid.uID = 1
        nid.uFlags = NIF_MESSAGE | NIF_ICON | NIF_TIP
        nid.uCallbackMessage = WM_TRAYICON
        nid.hIcon = self.hicon or 0
        nid.szTip = tip[:127]
        if info:
            nid.uFlags |= NIF_INFO
            nid.szInfoTitle = title[:63]
            nid.szInfo = info[:255]
            nid.dwInfoFlags = NIIF_INFO
        _shell32.Shell_NotifyIconW(action, ctypes.byref(nid))

    def _open_dashboard(self) -> None:
        webbrowser.open(self.paths["dashboard_url"])

    def _open_logs(self) -> None:
        target = self.paths["log_dir"] if self.paths["log_dir"].exists() else self.paths["data_dir"]
        target.mkdir(parents=True, exist_ok=True)
        if sys.platform == "win32":
            os.startfile(str(target))

    def _show_context_menu(self) -> None:
        if not self.hwnd:
            return
        menu = _user32.CreatePopupMenu()
        _user32.AppendMenuW(menu, MF_STRING, ID_OPEN_DASHBOARD, "打开监控看板")
        _user32.AppendMenuW(menu, MF_STRING, ID_OPEN_LOGS, "打开日志与数据目录")
        _user32.AppendMenuW(menu, MF_SEPARATOR, 0, None)
        _user32.AppendMenuW(menu, MF_STRING, ID_RESTART_SERVICE, "立即重启后台服务（自动续跑）")
        _user32.AppendMenuW(menu, MF_STRING, ID_RESTART_DRAIN, "等待当前回合收尾后重启（最多 60 秒）")
        auto_flags = MF_STRING | (MF_CHECKED if is_autostart_enabled() else 0)
        _user32.AppendMenuW(menu, auto_flags, ID_TOGGLE_AUTOSTART, "开机自动启动")
        _user32.AppendMenuW(menu, MF_SEPARATOR, 0, None)
        _user32.AppendMenuW(menu, MF_STRING, ID_EXIT_ALL, "停止服务并退出")
        _user32.SetMenuDefaultItem(menu, ID_OPEN_DASHBOARD, 0)

        pt = POINT()
        _user32.GetCursorPos(ctypes.byref(pt))
        _user32.SetForegroundWindow(self.hwnd)
        _user32.TrackPopupMenu(menu, TPM_LEFTALIGN | TPM_BOTTOMALIGN | TPM_RIGHTBUTTON, pt.x, pt.y, 0, self.hwnd, None)
        _user32.DestroyMenu(menu)

    def _is_restarting(self) -> bool:
        with self._restart_lock:
            return self._restarting

    def _try_begin_restart(self) -> bool:
        with self._restart_lock:
            if self._restarting:
                return False
            self._restarting = True
            self._restart_idle.clear()
            return True

    def _end_restart(self) -> None:
        with self._restart_lock:
            self._restarting = False
            self._restart_idle.set()

    def _notify_restart_busy(self) -> None:
        self._notify_icon(
            NIM_MODIFY,
            tip=self._last_tip,
            title="Agent Loop",
            info="后台服务正在重启中，请稍候。",
        )

    def _trigger_restart(self, *, mode: str = "immediate", wait_turn_seconds: float = 60.0) -> bool:
        if not self._try_begin_restart():
            self._notify_restart_busy()
            return False
        threading.Thread(
            target=self._execute_restart,
            kwargs={"mode": mode, "wait_turn_seconds": wait_turn_seconds},
            daemon=True,
        ).start()
        return True

    def _trigger_exit(self) -> bool:
        with self._exit_lock:
            if self._exiting:
                return False
            self._exiting = True
        self._stop_event.set()
        self._notify_icon(NIM_MODIFY, tip="Agent Loop · 正在优雅停止后台服务…")
        threading.Thread(target=self._exit_async, daemon=True).start()
        return True

    def _exit_async(self) -> None:
        try:
            self._restart_idle.wait(timeout=20.0)
            stop_service(
                self.config_path,
                stop_tray=False,
                intent="stop",
                mode="immediate",
                reason="tray_exit",
            )
        except Exception:
            pass
        finally:
            if self.hwnd:
                _user32.PostMessageW(self.hwnd, WM_CLOSE, 0, 0)

    def _handle_command(self, cmd_id: int) -> None:
        if cmd_id == ID_OPEN_DASHBOARD:
            self._open_dashboard()
        elif cmd_id == ID_OPEN_LOGS:
            self._open_logs()
        elif cmd_id == ID_RESTART_SERVICE:
            self._trigger_restart(mode="immediate", wait_turn_seconds=60.0)
        elif cmd_id == ID_RESTART_DRAIN:
            self._trigger_restart(mode="drain_turns", wait_turn_seconds=60.0)
        elif cmd_id == ID_TOGGLE_AUTOSTART:
            enabled = not is_autostart_enabled()
            set_autostart_enabled(enabled, self.config_path, env_file=self.env_file)
            self._notify_icon(
                NIM_MODIFY,
                tip="Agent Loop",
                title="开机自启设置",
                info="已开启开机自动启动（静默驻留托盘）" if enabled else "已关闭开机自动启动",
            )
        elif cmd_id == ID_EXIT_ALL:
            self._trigger_exit()

    def _restart_async(self, *, mode: str = "immediate", wait_turn_seconds: float = 60.0) -> None:
        if not self._try_begin_restart():
            self._notify_restart_busy()
            return
        self._execute_restart(mode=mode, wait_turn_seconds=wait_turn_seconds)

    def _execute_restart(self, *, mode: str = "immediate", wait_turn_seconds: float = 60.0) -> None:
        try:
            if mode == "drain_turns":
                tip = "Agent Loop · 等待收尾重启"
                wait_sec = max(0, int(round(wait_turn_seconds)))
                start_info = f"正在等待当前回合收尾（最多 {wait_sec} 秒）后重启后台服务…"
                reason = "tray_restart_drain_turns"
            else:
                tip = "Agent Loop · 正在重启"
                start_info = "正在优雅排空并重启后台服务，执行中的任务将在重启后自动续跑…"
                reason = "tray_restart_immediate"
            self._notify_icon(NIM_MODIFY, tip=tip, title="Agent Loop", info=start_info)
            st = restart_service(
                self.config_path,
                env_file=self.env_file,
                mode=mode,
                wait_turn_seconds=wait_turn_seconds,
                reason=reason,
            )
            if self._stop_event.is_set():
                return
            shutdown = st.get("shutdown") if isinstance(st.get("shutdown"), dict) else {}
            method = shutdown.get("method")
            if st.get("running"):
                if method == "graceful":
                    msg = "已完成优雅重启，执行中的任务将自动续跑。"
                elif method == "forced_fallback":
                    msg = "优雅停机超时或旧版服务未响应，已强制重启并重新拉起。"
                else:
                    msg = "后台服务已重启并就绪。"
                self._notify_icon(NIM_MODIFY, tip="Agent Loop · 运行中", title="Agent Loop", info=msg)
            else:
                self._notify_icon(
                    NIM_MODIFY,
                    tip="Agent Loop · 启动异常",
                    title="Agent Loop 重启失败",
                    info="后台服务启动失败，请打开日志目录排查。",
                )
        except Exception as exc:
            if not self._stop_event.is_set():
                self._notify_icon(NIM_MODIFY, tip="Agent Loop · 异常", title="Agent Loop 重启失败", info=str(exc)[:220])
        finally:
            self._end_restart()

    def _poll_status_loop(self) -> None:
        while not self._stop_event.wait(15.0):
            if self._is_restarting() or self._stop_event.is_set():
                continue
            try:
                st = get_service_status(self.config_path)
                dash = st.get("dashboard") if isinstance(st.get("dashboard"), dict) else {}
                lifecycle = st.get("lifecycle") if isinstance(st.get("lifecycle"), dict) else {}
                if st.get("running") and dash.get("online"):
                    if lifecycle.get("online") and lifecycle.get("phase") in ("draining_turns", "draining_critical", "stopping"):
                        tip = "Agent Loop · 正在优雅停机"
                    else:
                        attn = int(dash.get("attention_count") or 0)
                        failed = int(dash.get("failed_count") or 0)
                        running = int(dash.get("running_count") or 0)
                        tip = f"Agent Loop · 运行中 | 待介入 {attn} · 执行中 {running}" + (f" · 失败 {failed}" if failed else "")
                elif st.get("running"):
                    tip = "Agent Loop · 后台启动中"
                else:
                    tip = "Agent Loop · 服务未运行"
                self._notify_icon(NIM_MODIFY, tip=tip)
            except Exception:
                pass

    def _wndproc(self, hwnd: int, msg: int, wparam: int, lparam: int) -> int:
        if msg == WM_TRAYICON:
            if lparam in (WM_LBUTTONDBLCLK, NIN_BALLOONUSERCLICK):
                self._open_dashboard()
                return 0
            if lparam == WM_RBUTTONUP:
                self._show_context_menu()
                return 0
        elif msg == WM_COMMAND:
            self._handle_command(wparam & 0xFFFF)
            return 0
        elif msg == WM_CLOSE:
            self._stop_event.set()
            self._notify_icon(NIM_DELETE)
            _user32.DestroyWindow(hwnd)
            return 0
        elif msg == WM_DESTROY:
            self.hwnd = 0
            _user32.PostQuitMessage(0)
            return 0
        elif self._wm_taskbar_created and msg == self._wm_taskbar_created:
            self._notify_icon(NIM_ADD, tip=self._last_tip)
            return 0
        return _user32.DefWindowProcW(hwnd, msg, wparam, lparam)

    def run(self) -> int:
        if sys.platform != "win32":
            print("Windows tray shell requires Windows.", file=sys.stderr)
            return 1
        if not self._acquire_single_instance_mutex():
            try:
                ensure_service_running(self.config_path, env_file=self.env_file, open_browser=self.open_on_start)
            except Exception:
                if self.open_on_start:
                    self._open_dashboard()
            return 0

        try:
            icon_path = ensure_tray_icon(self.paths["data_dir"])
            hicon = _user32.LoadImageW(None, str(icon_path), IMAGE_ICON, 0, 0, LR_LOADFROMFILE | LR_DEFAULTSIZE)
            if hicon:
                self.hicon = int(hicon)
                self._owns_hicon = True
            else:
                self.hicon = int(_user32.LoadIconW(None, ctypes.cast(IDI_APPLICATION, wintypes.LPCWSTR)))
                self._owns_hicon = False

            hinstance = _kernel32.GetModuleHandleW(None)
            class_name = self.paths["tray_class_name"]
            self._wndproc_ref = WNDPROC(self._wndproc)
            wc = WNDCLASSW()
            wc.lpfnWndProc = self._wndproc_ref
            wc.hInstance = hinstance
            wc.lpszClassName = class_name
            _user32.RegisterClassW(ctypes.byref(wc))

            self.hwnd = int(
                _user32.CreateWindowExW(
                    0,
                    class_name,
                    "Agent Loop Tray",
                    0,
                    0,
                    0,
                    0,
                    0,
                    None,
                    None,
                    hinstance,
                    None,
                )
                or 0
            )
            if not self.hwnd:
                raise RuntimeError("Failed to create Win32 tray message window.")

            self._write_tray_state()
            self._notify_icon(NIM_ADD, tip="Agent Loop · 正在启动")

            def _boot() -> None:
                try:
                    st = ensure_service_running(
                        self.config_path,
                        env_file=self.env_file,
                        open_browser=self.open_on_start,
                    )
                    if self._stop_event.is_set():
                        return
                    if st.get("running"):
                        if self.open_on_start:
                            self._notify_icon(NIM_MODIFY, tip="Agent Loop · 运行中")
                        else:
                            self._notify_icon(
                                NIM_MODIFY,
                                tip="Agent Loop · 运行中",
                                title="Agent Loop 已在后台就绪",
                                info="双击右下角托盘图标可打开监控看板。",
                            )
                    else:
                        self._notify_icon(
                            NIM_MODIFY,
                            tip="Agent Loop · 启动异常",
                            title="Agent Loop 启动异常",
                            info="请右键打开日志目录查看具体原因。",
                        )
                except Exception as exc:
                    if not self._stop_event.is_set():
                        self._notify_icon(
                            NIM_MODIFY,
                            tip="Agent Loop · 启动失败",
                            title="启动失败",
                            info=str(exc)[:220],
                        )

            threading.Thread(target=_boot, daemon=True).start()
            threading.Thread(target=self._poll_status_loop, daemon=True).start()

            msg = MSG()
            while _user32.GetMessageW(ctypes.byref(msg), None, 0, 0) > 0:
                _user32.TranslateMessage(ctypes.byref(msg))
                _user32.DispatchMessageW(ctypes.byref(msg))
            return 0
        finally:
            self._stop_event.set()
            self._clear_tray_state()
            if self._owns_hicon and self.hicon:
                _user32.DestroyIcon(self.hicon)
                self.hicon = 0
            if self.mutex_handle:
                _kernel32.CloseHandle(self.mutex_handle)
                self.mutex_handle = 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Windows tray shell for Agent Loop")
    parser.add_argument("--config", default=str(REPO_ROOT / "config.json"))
    parser.add_argument("--env-file", default=None)
    parser.add_argument("--open", action="store_true", help="Open read-only dashboard after startup (default)")
    parser.add_argument(
        "--silent",
        action="store_true",
        help="Start services silently in the tray without opening a browser tab",
    )
    args = parser.parse_args(argv)
    app = AgentLoopTrayApp(
        config_path=Path(args.config),
        env_file=Path(args.env_file) if args.env_file else None,
        open_on_start=not args.silent,
    )
    return app.run()


if __name__ == "__main__":
    raise SystemExit(main())
