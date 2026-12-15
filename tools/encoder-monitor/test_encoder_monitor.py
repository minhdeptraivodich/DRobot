from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import threading
import tkinter as tk
import unittest
from urllib.error import HTTPError

from encoder_monitor import CounterState, EncoderMonitor, Sample, parse_sample, read_sample, sensor_url, ticks_per_revolution


class EncoderTests(unittest.TestCase):
    def test_ip_and_sensor_url(self):
        self.assertEqual(sensor_url("192.168.1.50"), "http://192.168.1.50/sensors")
        self.assertEqual(sensor_url(" http://robot.local:8080/sensors "), "http://robot.local:8080/sensors")
        for value in ("", "192.168.1.50/cmd?d=F", "http://robot/cmd", "http://robot/sensors?x=1",
                      "http://user:password@robot", "ftp://robot", "http://robot:99999", "http://robot/#x"):
            with self.subTest(value=value), self.assertRaises(ValueError):
                sensor_url(value)

    def test_real_sensor_json_ignores_unrelated_sensor_fields(self):
        self.assertEqual(parse_sample({"enc_left": -120, "enc_right": 230, "uptime_ms": 1000,
                                       "temperature_c": None, "mq2_raw": 100}), Sample(-120, 230, 1000))
        self.assertEqual(parse_sample({"enc_left": 0, "enc_right": 0}), Sample(0, 0, None))
        for value in ([], {}, {"enc_left": True, "enc_right": 1}, {"enc_left": "1", "enc_right": 1},
                      {"enc_left": 1, "enc_right": 2, "uptime_ms": -1}):
            with self.subTest(value=value), self.assertRaises(ValueError):
                parse_sample(value)

    def test_relative_ticks_reverse_mark_and_reboot(self):
        state = CounterState()
        self.assertFalse(state.accept(Sample(100, 200, 1000)))
        self.assertEqual(state.relative(), (0, 0))
        state.accept(Sample(110, 180, 1200))
        self.assertEqual((state.delta_left, state.delta_right), (10, -20))
        self.assertEqual(state.relative(), (10, -20))
        state.mark()
        self.assertEqual(state.current, Sample(110, 180, 1200))
        self.assertEqual(state.relative(), (0, 0))
        self.assertTrue(state.accept(Sample(0, 0, 50)))
        self.assertEqual(state.relative(), (0, 0))
        self.assertEqual((state.delta_left, state.delta_right), (0, 0))
        state.accept(Sample(-20, 30, 250))
        self.assertEqual(state.relative(), (-20, 30))

    def test_calibrate_current_x1_counts(self):
        self.assertEqual(ticks_per_revolution(-1650, "5"), 330)
        self.assertEqual(ticks_per_revolution(165, "0,5"), 330)
        self.assertIsNone(ticks_per_revolution(0, "5"))
        for turns in ("0", "-1", "nan", "inf", "wrong", "10001"):
            with self.subTest(turns=turns), self.assertRaises(ValueError):
                ticks_per_revolution(100, turns)

    def test_only_reads_sensors_and_never_follows_command_redirect(self):
        calls = []
        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):
                calls.append(self.path)
                if self.server.redirect:
                    self.send_response(302)
                    self.send_header("Location", "/cmd?d=F")
                    self.end_headers()
                else:
                    body = json.dumps({"enc_left": 123, "enc_right": -456, "uptime_ms": 100}).encode()
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
            def log_message(self, *_):
                pass
        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        server.redirect = False
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            url = f"http://127.0.0.1:{server.server_address[1]}"
            self.assertEqual(read_sample(url), Sample(123, -456, 100))
            server.redirect = True
            with self.assertRaises(HTTPError):
                read_sample(url)
            self.assertEqual(calls, ["/sensors", "/sensors"])
        finally:
            server.shutdown()
            server.server_close()
            thread.join(timeout=2)

    def test_gui_receives_samples_recovers_from_error_and_ignores_disconnected_updates(self):
        try:
            root = tk.Tk()
        except tk.TclError as error:
            self.skipTest(f"Tk display unavailable: {error}")
        root.withdraw()
        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):
                if self.server.fail:
                    self.send_response(503)
                    self.end_headers()
                    return
                self.server.uptime += 100
                self.server.ticks += 10
                body = json.dumps({"enc_left": self.server.ticks, "enc_right": -self.server.ticks,
                                   "uptime_ms": self.server.uptime}).encode()
                self.send_response(200)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
            def log_message(self, *_):
                pass
        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        server.fail = False
        server.uptime = 10000
        server.ticks = 100
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        app = EncoderMonitor(root)
        errors = []
        finished = []
        def checked(function):
            def run():
                try:
                    function()
                except BaseException as error:
                    errors.append(error)
                    app.close()
            return run
        def received():
            self.assertIsNotNone(app.state.current)
            self.assertEqual(app.left.get(), str(app.state.current.left))
            app.mark()
            self.assertEqual(app.state.relative(), (0, 0))
            server.fail = True
            root.after(450, checked(failed))
        def failed():
            self.assertIn("HTTP 503", app.status.get())
            self.assertTrue(app.mark_button.instate(["disabled"]))
            server.uptime = 0
            server.ticks = 0
            server.fail = False
            root.after(450, checked(recovered))
        def recovered():
            self.assertTrue(app.reboot_notice)
            self.assertIn("uptime giảm", app.status.get())
            self.assertFalse(app.mark_button.instate(["disabled"]))
            app.mark()
            self.assertFalse(app.reboot_notice)
            self.assertEqual(app.state.relative(), (0, 0))
            app.disconnect()
            snapshot = app.state.current
            def disconnected():
                self.assertEqual(app.state.current, snapshot)
                self.assertIn("mẫu cũ", app.status.get())
                finished.append(True)
                app.close()
            root.after(250, checked(disconnected))
        try:
            app.address.set(f"127.0.0.1:{server.server_address[1]}")
            app.interval.set("100")
            app.connect()
            root.after(500, checked(received))
            root.after(8000, checked(lambda: self.fail("GUI test timed out")))
            root.mainloop()
            if errors:
                raise errors[0]
            self.assertTrue(finished)
        finally:
            app.stop_event.set()
            server.shutdown()
            server.server_close()
            thread.join(timeout=2)


if __name__ == "__main__":
    unittest.main()
