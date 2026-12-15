"""Unit tests use fake GUI/socket objects; no Tk window or robot is opened."""
import importlib.util
import json
from pathlib import Path
import sys
import types
import unittest


class Base:
    def __init__(self, root):
        self.root = root
        self.is_connected = True
        self.tcp_socket = FakeSocket()
        self.logs = []
        self.actions = []
        self.is_running_on_esp32 = False

    def append_log(self, direction, value):
        self.logs.append((direction, value))

    def _parse_rx_line(self, line):
        pass

    def _advance_closed_shape_to_leg2(self):
        self.actions.append("leg2")

    def stop_and_send_stop(self):
        self.actions.append("stop")

    def _disconnect_tcp(self):
        self.is_connected = False
        self.actions.append("disconnect")

    def on_close(self):
        self.actions.append("close")


class FakeSocket:
    def __init__(self):
        self.messages = []
        self.fail = False

    def sendall(self, value):
        if self.fail:
            raise OSError("fixture disconnected")
        self.messages.append(value)


class FakeRoot:
    def __init__(self):
        self.callbacks = []

    def title(self, value):
        pass

    def after(self, interval, callback):
        self.callbacks.append(callback)
        return len(self.callbacks)

    def after_cancel(self, identifier):
        pass


def load_adapter():
    stub = types.ModuleType("GUI")
    stub.TrajectoryOdometryApp = Base
    previous = sys.modules.get("GUI")
    sys.modules["GUI"] = stub
    try:
        path = Path(__file__).resolve().parents[1] / "GUI_thucte_web.py"
        spec = importlib.util.spec_from_file_location("gui_adapter_fixture", path)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        return module
    finally:
        if previous is None:
            sys.modules.pop("GUI", None)
        else:
            sys.modules["GUI"] = previous


class AdapterTests(unittest.TestCase):
    def setUp(self):
        self.module = load_adapter()
        self.key = "fixture-key-not-a-real-hardware-secret"
        self.app = self.module.CompatibleApp(FakeRoot(), self.key)

    def test_authentication_is_added_but_never_logged(self):
        self.app._send_raw_line('{"type":"start"}')
        packet = json.loads(self.app.tcp_socket.messages[-1])
        self.assertEqual(packet["key"], self.key)
        self.assertNotIn(self.key, repr(self.app.logs))
        self.assertNotIn('"key"', self.app.logs[-1][1])

    def test_nonfinite_and_oversized_packets_are_not_sent(self):
        with self.assertRaises(ValueError):
            self.app._send_raw_line('{"type":"params","r":NaN}')
        with self.assertRaises(ValueError):
            self.app._send_raw_line(json.dumps({"type": "params", "padding": "x" * 17000}))
        self.assertEqual(self.app.tcp_socket.messages, [])

    def test_heartbeat_does_not_start_motion_and_disconnects_on_failure(self):
        self.app.heartbeat()
        self.assertEqual(json.loads(self.app.tcp_socket.messages[-1])["type"], "heartbeat")
        self.assertEqual(self.app.logs, [])
        self.app.tcp_socket.fail = True
        self.app.heartbeat()
        self.assertFalse(self.app.is_connected)
        self.assertIn("disconnect", self.app.actions)

    def test_close_requests_stop_before_closing(self):
        self.app.on_close()
        self.assertEqual(self.app.actions, ["stop", "close"])

    def test_closed_loop_leg2_waits_for_firmware_finish(self):
        self.app._send_raw_line('{"type":"start"}')
        self.app._parse_rx_line('{"ok":true,"type":"started","segment_id":1}')
        self.app.root.callbacks[-1]()
        self.app._advance_closed_shape_to_leg2()
        self.assertTrue(self.app.pending_leg2)
        self.assertNotIn("leg2", self.app.actions)
        self.app._parse_rx_line('{"omega_L":0,"omega_R":0,"segment_finished":true,"segment_id":1}')
        self.app.root.callbacks[-1]()
        self.assertEqual(self.app.actions, ["leg2"])

    def test_old_segment_finish_does_not_complete_a_new_start(self):
        self.app._send_raw_line('{"type":"start"}')
        self.app._send_raw_line('{"type":"start"}')
        self.app._parse_rx_line('{"ok":true,"type":"started","segment_id":2}')
        self.app.root.callbacks[-1]()
        self.app._parse_rx_line('{"segment_finished":true,"segment_id":1}')
        self.app.root.callbacks[-1]()
        self.assertEqual(self.app.active_segment, 2)
        self.assertFalse(self.app.remote_segment_finished)


if __name__ == "__main__":
    unittest.main()
