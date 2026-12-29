"""One local UI Automation action for a pinned program. No free-form controls."""
import hashlib
import json
from pathlib import Path
import subprocess
import sys


def require(ok):
    if not ok:
        raise ValueError("denied")


def verify(path, expected):
    full = Path(path).resolve(strict=True)
    require(full.is_file() and full == Path(path) and full.suffix.lower() == ".exe")
    digest = hashlib.sha256()
    with full.open("rb") as stream:
        for block in iter(lambda: stream.read(1048576), b""):
            digest.update(block)
    require(digest.hexdigest() == expected)
    return full


def result(state, **details):
    return {"ok": True, "state": state, **details}


def invoke(request):
    require(sys.platform == "win32")
    import psutil
    from pywinauto import Desktop

    app, action = request["app"], request["action"]
    require(app in ("maa", "arknights", "pet"))
    if app == "pet":
        require(action in ("launch", "inspect", "close"))
    exe = verify(request["path"], request["sha256"])
    if action == "launch":
        for running in psutil.process_iter(["exe"]):
            other = running.info["exe"]
            require(not other or Path(other) != exe)
        child = subprocess.Popen([str(exe)], cwd=exe.parent, stdin=subprocess.DEVNULL,
                                 stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        process = psutil.Process(child.pid)
        require(Path(process.exe()).resolve(strict=True) == exe)
        return result("running", handle={"pid": child.pid, "created": process.create_time()})

    binding = request["handle"]
    if not psutil.pid_exists(binding["pid"]):
        return result("closed")
    process = psutil.Process(binding["pid"])
    require(abs(process.create_time() - binding["created"]) < 0.001)
    require(Path(process.exe()).resolve(strict=True) == exe)
    windows = [window for window in Desktop(backend="uia").windows(process=process.pid)
               if window.is_visible() and window.process_id() == process.pid]
    if app == "pet":
        if action == "close":
            require(len(windows) == 1)
            windows[0].close()
            process.wait(timeout=4)
            return result("closed")
        return result("running")
    controls = {}
    labels = {
        "dismiss": {"关闭公告", "Dismiss announcement"},
        "update": {"立即更新", "Update now"},
    }
    if app == "maa":
        labels.update(start={"Link Start", "LINK START", "Link Start!"},
                      busy={"停止", "停止任务", "Stop", "Stop Task"})
    else:
        labels["play"] = {"开始游戏", "启动游戏", "Start Game"}
    for window in windows:
        for child in window.descendants(control_type="Button", depth=10):
            if child.process_id() != process.pid or not child.is_visible() or not child.is_enabled():
                continue
            caption = child.window_text().strip()
            for key, values in labels.items():
                if caption in values:
                    controls.setdefault(key, []).append(child)
    selected = next((key for key in ("busy", "update", "dismiss", "play", "start")
                     if key in controls), "waiting")
    if action == "inspect":
        state = "busy" if selected == "busy" else "idle" if selected == "start" else "running"
        return result(state, control=selected)
    if action == "close":
        require(len(windows) == 1 and selected != "busy")
        windows[0].close()
        process.wait(timeout=4)
        return result("closed")
    require(action in ("play", "start", "dismiss", "update") and action == selected)
    require(len(controls[action]) == 1 and process.is_running())
    controls[action][0].invoke()
    return result("running")


if __name__ == "__main__":
    try:
        payload = json.loads(sys.stdin.buffer.read(8192))
        sys.stdout.write(json.dumps(invoke(payload), separators=(",", ":")))
    except Exception:
        sys.exit(2)
