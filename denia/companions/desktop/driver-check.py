"""Test the native adapter with simulated window controls and a temporary pin."""
import hashlib
from pathlib import Path
import runpy
import sys
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest import TestCase, main, mock

invoke = runpy.run_path(str(Path(__file__).with_name("windows.py")))["invoke"]


class NativeFixture(TestCase):
    def test_binding_and_controls(self):
        with TemporaryDirectory() as tmp:
            exe = Path(tmp).resolve() / "demo.exe"
            exe.write_bytes(b"fixture")
            handle = {"pid": 950, "created": 40}
            request = dict(path=str(exe), sha256=hashlib.sha256(b"fixture").hexdigest(),
                           app="maa", handle=handle, action="inspect")
            target = SimpleNamespace(pid=950, exe=lambda: str(exe), create_time=lambda: 40,
                                     is_running=lambda: True)
            calls = []
            child = SimpleNamespace(window_text=lambda: "Link Start", is_visible=lambda: True,
                                    is_enabled=lambda: True, process_id=lambda: 950,
                                    invoke=lambda: calls.append("start"))
            controls = [child]
            window = SimpleNamespace(is_visible=lambda: True, process_id=lambda: 950,
                                     descendants=lambda **_: controls)
            root = SimpleNamespace(windows=lambda **_: [window])
            modules = dict(psutil=SimpleNamespace(pid_exists=lambda pid: pid == 950, Process=lambda _: target),
                           pywinauto=SimpleNamespace(Desktop=lambda **_: root))
            with mock.patch.dict(sys.modules, modules), mock.patch.object(sys, "platform", "win32"):
                self.assertEqual(invoke(request)["state"], "idle")
                self.assertEqual(invoke(dict(request, app="pet"))["state"], "running")
                with self.assertRaises(ValueError):
                    invoke(dict(request, app="pet", action="start"))
                self.assertEqual(invoke(dict(request, action="start"))["state"], "running")
                self.assertEqual(invoke(dict(request, handle=dict(handle, pid=123)))["state"], "closed")
                with self.assertRaises(ValueError):
                    invoke(dict(request, handle=dict(handle, created=41)))
                controls.append(child)
                with self.assertRaises(ValueError):
                    invoke(dict(request, action="start"))
                controls.pop()
                child.window_text = lambda: "停止"
                self.assertEqual(invoke(request)["state"], "busy")
                with self.assertRaises(ValueError):
                    invoke(dict(request, action="close"))
                with self.assertRaises(ValueError):
                    invoke(dict(request, action="busy"))
                exe.write_bytes(b"changed")
                with self.assertRaises(ValueError):
                    invoke(request)
                self.assertEqual(calls, ["start"])


if __name__ == "__main__":
    main()
