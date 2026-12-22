"""Windows Desktop and Start Menu .lnk shortcut installer for Agent Loop (Node.js v4)."""

from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import subprocess
import sys
from typing import Any

SCRIPT_DIR = Path(__file__).resolve().parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

from windows_service import (  # noqa: E402
    CREATE_NO_WINDOW,
    REPO_ROOT,
    ensure_tray_icon,
    find_pythonw,
    resolve_service_paths,
)


def _ps_single_quote(text: str) -> str:
    return "'" + str(text).replace("'", "''") + "'"


def _get_windows_special_folder(name: str) -> Path:
    """Resolve user Desktop or Programs folder via Windows Shell (handles OneDrive redirects)."""
    if sys.platform != "win32":
        return Path.home() / name
    script = f"[Environment]::GetFolderPath('{name}')"
    res = subprocess.run(
        ["powershell", "-NoProfile", "-NonInteractive", "-Command", script],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=10,
        creationflags=CREATE_NO_WINDOW,
        check=False,
    )
    resolved = (res.stdout or "").strip()
    if resolved:
        return Path(resolved)
    if name == "Desktop":
        return Path.home() / "Desktop"
    return Path(os.environ.get("APPDATA", str(Path.home()))) / "Microsoft" / "Windows" / "Start Menu" / "Programs"


def _create_single_lnk(
    *,
    shortcut_path: Path,
    target_exe: str,
    arguments: str,
    working_dir: str,
    icon_path: Path,
    description: str,
) -> Path:
    shortcut_path.parent.mkdir(parents=True, exist_ok=True)
    script = (
        "$ws = New-Object -ComObject WScript.Shell; "
        f"$sc = $ws.CreateShortcut({_ps_single_quote(str(shortcut_path))}); "
        f"$sc.TargetPath = {_ps_single_quote(target_exe)}; "
        f"$sc.Arguments = {_ps_single_quote(arguments)}; "
        f"$sc.WorkingDirectory = {_ps_single_quote(working_dir)}; "
        f"$sc.IconLocation = {_ps_single_quote(str(icon_path) + ',0')}; "
        f"$sc.Description = {_ps_single_quote(description)}; "
        "$sc.Save()"
    )
    res = subprocess.run(
        ["powershell", "-NoProfile", "-NonInteractive", "-Command", script],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=15,
        creationflags=CREATE_NO_WINDOW,
        check=False,
    )
    if res.returncode != 0 or not shortcut_path.is_file():
        raise RuntimeError(
            f"Failed to create Windows shortcut {shortcut_path}: {(res.stderr or res.stdout).strip()}"
        )
    return shortcut_path


def create_windows_shortcuts(
    *,
    config_path: str | Path | None = None,
    env_file: str | Path | None = None,
    name: str = "Agent Loop",
    desktop: bool = True,
    start_menu: bool = True,
    desktop_dir: str | Path | None = None,
    start_menu_dir: str | Path | None = None,
) -> dict[str, Any]:
    """Create windowless Desktop and Start Menu shortcuts pointing to the Agent Loop tray app."""
    if sys.platform != "win32":
        raise RuntimeError("Windows .lnk shortcuts can only be created on Windows.")

    cfg_path = Path(config_path).resolve() if config_path is not None else (REPO_ROOT / "config.json").resolve()
    paths = resolve_service_paths(cfg_path)
    data_dir: Path = paths["data_dir"]
    data_dir.mkdir(parents=True, exist_ok=True)
    icon_path = ensure_tray_icon(data_dir, overwrite=True)

    pyw = find_pythonw()
    tray_script = SCRIPT_DIR / "windows_tray.py"
    svc_script = SCRIPT_DIR / "windows_service.py"

    env_part = f' --env-file "{Path(env_file).resolve()}"' if env_file is not None else ""
    launch_args = f'"{tray_script}" --config "{cfg_path}"{env_part}'
    stop_args = f'"{svc_script}" down --config "{cfg_path}"'

    display_name = name.strip() or "Agent Loop"
    created: dict[str, str] = {}

    if desktop:
        desk = Path(desktop_dir).resolve() if desktop_dir is not None else _get_windows_special_folder("Desktop")
        lnk = _create_single_lnk(
            shortcut_path=desk / f"{display_name}.lnk",
            target_exe=pyw,
            arguments=launch_args,
            working_dir=str(REPO_ROOT),
            icon_path=icon_path,
            description=f"启动 {display_name} 后台服务与监控看板（系统托盘无黑窗）",
        )
        created["desktop_launch"] = str(lnk)

    if start_menu:
        programs = (
            Path(start_menu_dir).resolve()
            if start_menu_dir is not None
            else (_get_windows_special_folder("Programs") / display_name)
        )
        lnk_launch = _create_single_lnk(
            shortcut_path=programs / f"{display_name}.lnk",
            target_exe=pyw,
            arguments=launch_args,
            working_dir=str(REPO_ROOT),
            icon_path=icon_path,
            description=f"启动 {display_name} 后台服务与监控看板（系统托盘无黑窗）",
        )
        lnk_stop = _create_single_lnk(
            shortcut_path=programs / f"停止 {display_name}.lnk",
            target_exe=pyw,
            arguments=stop_args,
            working_dir=str(REPO_ROOT),
            icon_path=icon_path,
            description=f"优雅停止 {display_name} 系统托盘与后台服务",
        )
        created["start_menu_launch"] = str(lnk_launch)
        created["start_menu_stop"] = str(lnk_stop)

    return {
        "ok": True,
        "name": display_name,
        "config_path": str(cfg_path),
        "data_dir": str(data_dir),
        "icon_path": str(icon_path),
        "shortcuts": created,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Create Windows Desktop and Start Menu shortcuts for Agent Loop")
    parser.add_argument("--config", default=str(REPO_ROOT / "config.json"))
    parser.add_argument("--env-file", default=None)
    parser.add_argument("--name", default="Agent Loop")
    parser.add_argument("--no-desktop", action="store_true")
    parser.add_argument("--no-start-menu", action="store_true")
    parser.add_argument("--desktop-dir", default=None)
    parser.add_argument("--start-menu-dir", default=None)
    args = parser.parse_args(argv)
    res = create_windows_shortcuts(
        config_path=args.config,
        env_file=args.env_file,
        name=args.name,
        desktop=not args.no_desktop,
        start_menu=not args.no_start_menu,
        desktop_dir=args.desktop_dir,
        start_menu_dir=args.start_menu_dir,
    )
    print(json.dumps(res, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
