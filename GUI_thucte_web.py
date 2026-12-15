"""Authenticated heartbeat adapter. GUI.py is imported, not overwritten."""
import json
from pathlib import Path
import re
import tkinter as tk
from tkinter import messagebox
from GUI import TrajectoryOdometryApp


def load_control_key():
    env = (Path(__file__).resolve().parent / "backend/.env").read_text(encoding="utf-8-sig")
    match = re.search(r"(?m)^ROBOT_CONTROL_KEY\s*=\s*([^\r\n]*)", env)
    key = match[1].strip().strip("\"'") if match else ""
    if not 24 <= len(key) <= 128:
        raise ValueError("ROBOT_CONTROL_KEY must match the private firmware config.")
    return key


class CompatibleApp(TrajectoryOdometryApp):
    def __init__(self, root, key):
        self.control_key = key
        self.heartbeat_id = None
        self.remote_segment_finished = False
        self.pending_leg2 = False
        self.start_request_id = 0
        self.active_segment = None
        super().__init__(root)
        self.root.title("thucte-web — GUI TCP authenticated + heartbeat")
        self.heartbeat_id = self.root.after(200, self.heartbeat)

    def _send_raw_line(self, payload_str):
        if not self.is_connected or self.tcp_socket is None:
            raise ConnectionError("TCP is not connected.")
        payload = json.loads(payload_str)
        if payload.get("type") in {"params", "start", "stop"}:
            self.remote_segment_finished = False
            self.active_segment = None
        if payload.get("type") == "start":
            self.start_request_id += 1
            payload["command_id"] = self.start_request_id
        if payload.get("type") in {"params", "stop"}:
            self.pending_leg2 = False
        payload["key"] = self.control_key
        encoded = (json.dumps(payload, allow_nan=False, separators=(",", ":")) + "\n").encode("utf-8")
        if len(encoded) > 16384:
            raise ValueError("TCP message exceeds firmware line limit.")
        self.tcp_socket.sendall(encoded)
        if payload.get("type") != "heartbeat":
            redacted = {k: v for k, v in payload.items() if k != "key"}
            self.append_log("TX", json.dumps(redacted, ensure_ascii=False, allow_nan=False))

    def heartbeat(self):
        if self.is_connected:
            try:
                self._send_raw_line('{"type":"heartbeat"}')
            except (OSError, ValueError) as error:
                self.append_log("SYS", "Heartbeat failed; disconnecting: " + str(error))
                self.is_running_on_esp32 = False
                self._disconnect_tcp()
        self.heartbeat_id = self.root.after(200, self.heartbeat)

    def _parse_rx_line(self, line):
        try:
            packet = json.loads(line)
            if isinstance(packet, dict) and packet.get("ok") is False:
                self.append_log("SYS", str(packet.get("error", "Firmware rejected command")))
                def rejected():
                    self.is_running_on_esp32 = False
                    self.lbl_stream_status.config(text="Firmware rejected command; check mode/key/gas/wiring.", foreground="red")
                self.root.after(0, rejected)
                return
            if isinstance(packet, dict) and packet.get("type") == "started":
                def started():
                    if packet.get("segment_id") == self.start_request_id:
                        self.active_segment = self.start_request_id
                self.root.after(0, started)
            if isinstance(packet, dict) and packet.get("segment_finished") is True:
                def finished():
                    if self.active_segment is None or packet.get("segment_id") != self.active_segment:
                        return
                    self.active_segment = None
                    self.remote_segment_finished = True
                    leg1 = getattr(self, "is_closed_shape", False) and getattr(self, "closed_leg", 0) == 1
                    if self.pending_leg2 or (self.is_running_on_esp32 and leg1):
                        self._advance_closed_shape_to_leg2()
                    elif self.is_running_on_esp32:
                        self.is_running_on_esp32 = False
                        self.closed_leg = 0
                        self.lbl_stream_status.config(text="ESP32 báo hoàn thành chặng.", foreground="green")
                self.root.after(0, finished)
        except (ValueError, TypeError):
            pass
        super()._parse_rx_line(line)

    def _advance_closed_shape_to_leg2(self):
        # GUI odometry can enter the 10 cm zone before the ESP32 does. Never
        # append another segment while firmware still owns a moving trajectory.
        if not self.remote_segment_finished:
            self.pending_leg2 = True
            return
        self.pending_leg2 = False
        super()._advance_closed_shape_to_leg2()

    def on_close(self):
        if self.heartbeat_id is not None:
            self.root.after_cancel(self.heartbeat_id)
            self.heartbeat_id = None
        try:
            self.stop_and_send_stop()
        finally:
            super().on_close()


if __name__ == "__main__":
    root = tk.Tk()
    try:
        app = CompatibleApp(root, load_control_key())
    except (OSError, ValueError) as error:
        messagebox.showerror("Configuration", str(error))
        root.destroy()
    else:
        root.mainloop()
