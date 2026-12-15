"""Read-only ESP32 /sensors viewer. Standard library only; no motor commands."""

from dataclasses import dataclass
from datetime import datetime
from http.client import HTTPException
import json
import math
from queue import Empty, Full, Queue
import threading
import time
import tkinter as tk
from tkinter import messagebox, ttk
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit, urlunsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener


def sensor_url(value: str) -> str:
    value = value.strip()
    if not value or any(c.isspace() for c in value) or "\\" in value:
        raise ValueError("Nhập IP robot, ví dụ 192.168.1.50.")
    if "://" not in value:
        value = "http://" + value
    try:
        parts = urlsplit(value)
        port = parts.port
        host = parts.hostname
    except ValueError as error:
        raise ValueError("Địa chỉ hoặc cổng robot không hợp lệ.") from error
    if (parts.scheme not in ("http", "https") or not host or
            parts.username is not None or parts.password is not None or
            parts.query or parts.fragment or
            parts.path not in ("", "/", "/sensors", "/sensors/")):
        raise ValueError("Chỉ nhập IP hoặc URL /sensors; không nhập /cmd, tài khoản hay query.")
    if port is not None and not 1 <= port <= 65535:
        raise ValueError("Cổng phải từ 1 đến 65535.")
    return urlunsplit((parts.scheme, parts.netloc, "/sensors", "", ""))


@dataclass(frozen=True)
class Sample:
    left: int
    right: int
    uptime_ms: int | None


def parse_sample(payload: object) -> Sample:
    if not isinstance(payload, dict):
        raise ValueError("/sensors phải trả về một JSON object.")
    for key in ("enc_left", "enc_right"):
        if type(payload.get(key)) is not int:
            raise ValueError(f"Thiếu hoặc sai trường {key}; cần số nguyên encoder.")
        if not -(2**63) <= payload[key] < 2**63:
            raise ValueError(f"{key} nằm ngoài phạm vi số nguyên hỗ trợ.")
    uptime = payload.get("uptime_ms")
    if uptime is not None and (type(uptime) is not int or not 0 <= uptime < 2**32):
        raise ValueError("uptime_ms không hợp lệ.")
    return Sample(payload["enc_left"], payload["enc_right"], uptime)


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        # Never follow a redirect to a command endpoint, even on the same robot.
        return None


def read_sample(url: str, timeout: float = 2.0) -> Sample:
    url = sensor_url(url)
    opener = build_opener(ProxyHandler({}), NoRedirect())
    request = Request(url, headers={"Accept": "application/json", "Cache-Control": "no-cache"})
    with opener.open(request, timeout=timeout) as response:
        body = response.read(65_537)
    if len(body) > 65_536:
        raise ValueError("Phản hồi /sensors quá lớn.")
    try:
        payload = json.loads(body.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        raise ValueError("Robot không trả JSON hợp lệ. Kiểm tra đúng IP và sketch.") from error
    return parse_sample(payload)


class CounterState:
    def __init__(self):
        self.current: Sample | None = None
        self.baseline: Sample | None = None
        self.delta_left = 0
        self.delta_right = 0

    def accept(self, sample: Sample) -> bool:
        previous = self.current
        restarted = bool(previous is not None and previous.uptime_ms is not None and
                         sample.uptime_ms is not None and sample.uptime_ms < previous.uptime_ms)
        if previous is None or restarted:
            self.baseline = sample
            self.delta_left = self.delta_right = 0
        else:
            self.delta_left = sample.left - previous.left
            self.delta_right = sample.right - previous.right
        self.current = sample
        return restarted

    def mark(self):
        if self.current is None:
            raise ValueError("Chưa có dữ liệu robot để lấy mốc.")
        self.baseline = self.current

    def relative(self) -> tuple[int, int]:
        if self.current is None or self.baseline is None:
            return 0, 0
        return self.current.left - self.baseline.left, self.current.right - self.baseline.right


def ticks_per_revolution(ticks: int, turns_text: str) -> float | None:
    try:
        turns = float(turns_text.strip().replace(",", "."))
    except ValueError as error:
        raise ValueError("Số vòng phải là số dương, ví dụ 5.") from error
    if not math.isfinite(turns) or not 0 < turns <= 10_000:
        raise ValueError("Số vòng phải lớn hơn 0 và không quá 10000.")
    return abs(ticks) / turns if ticks else None


def poll(url: str, interval: float, stop: threading.Event, messages: Queue, generation: int):
    def send(kind, value):
        item = (generation, kind, value)
        try:
            messages.put_nowait(item)
        except Full:
            try:
                messages.get_nowait()
                messages.put_nowait(item)
            except (Empty, Full):
                pass

    while not stop.is_set():
        started = time.monotonic()
        try:
            sample = read_sample(url)
            if not stop.is_set():
                send("sample", sample)
        except HTTPError as error:
            send("error", f"HTTP {error.code}. Kiểm tra IP robot và đường dẫn /sensors.")
        except (URLError, TimeoutError, OSError, HTTPException) as error:
            send("error", f"Không đọc được robot: {error}. Đang tự thử lại…")
        except ValueError as error:
            send("error", str(error))
        stop.wait(max(0.0, interval - (time.monotonic() - started)))


class EncoderMonitor:
    def __init__(self, root: tk.Tk):
        self.root = root
        self.state = CounterState()
        self.messages: Queue = Queue(maxsize=20)
        self.stop_event = threading.Event()
        self.generation = 0
        self.connected = False
        self.last_received: float | None = None
        self.reboot_notice = False
        self.result_text = "Chưa tính ticks/vòng."
        root.title("Đọc ticks hai bánh — ESP32 Robot")
        root.geometry("960x720")
        root.minsize(780, 650)
        root.configure(background="#f4f7fb")
        root.protocol("WM_DELETE_WINDOW", self.close)
        style = ttk.Style(root)
        style.theme_use("clam")
        style.configure("TFrame", background="#f4f7fb")
        style.configure("TLabel", background="#f4f7fb", font=("Segoe UI", 10))
        style.configure("TLabelframe", background="#f4f7fb")
        style.configure("TLabelframe.Label", font=("Segoe UI", 11, "bold"))
        style.configure("TButton", font=("Segoe UI", 10), padding=7)

        outer = ttk.Frame(root)
        outer.pack(fill="both", expand=True)
        canvas = tk.Canvas(outer, background="#f4f7fb", highlightthickness=0)
        scrollbar = ttk.Scrollbar(outer, orient="vertical", command=canvas.yview)
        scrollbar.pack(side="right", fill="y")
        canvas.pack(side="left", fill="both", expand=True)
        canvas.configure(yscrollcommand=scrollbar.set)
        main = ttk.Frame(canvas, padding=18)
        content = canvas.create_window((0, 0), window=main, anchor="nw")
        main.bind("<Configure>", lambda _event: canvas.configure(scrollregion=canvas.bbox("all")))
        canvas.bind("<Configure>", lambda event: canvas.itemconfigure(content, width=event.width))
        root.bind("<MouseWheel>", lambda event: canvas.yview_scroll(-int(event.delta / 120), "units"))
        main.columnconfigure(0, weight=1)
        ttk.Label(main, text="ENCODER HAI BÁNH", font=("Segoe UI", 19, "bold")).grid(row=0, column=0, sticky="w")
        ttk.Label(main, text="Chỉ đọc HTTP /sensors • Không điều khiển động cơ • Không ghi Database web").grid(row=1, column=0, sticky="w", pady=(4, 12))

        connection = ttk.LabelFrame(main, text="Kết nối robot", padding=10)
        connection.grid(row=2, column=0, sticky="ew")
        connection.columnconfigure(1, weight=1)
        ttk.Label(connection, text="IP / URL:").grid(row=0, column=0, sticky="w")
        self.address = tk.StringVar()
        self.address_entry = ttk.Entry(connection, textvariable=self.address, width=27)
        self.address_entry.grid(row=0, column=1, sticky="ew", padx=8)
        self.connect_button = ttk.Button(connection, text="Kết nối", command=self.connect)
        self.connect_button.grid(row=0, column=2, padx=4)
        self.disconnect_button = ttk.Button(connection, text="Ngắt", command=self.disconnect, state="disabled")
        self.disconnect_button.grid(row=0, column=3, padx=4)
        ttk.Label(connection, text="Chu kỳ đọc (ms):").grid(row=1, column=0, sticky="w", pady=(9, 0))
        self.interval = tk.StringVar(value="200")
        self.interval_box = ttk.Spinbox(connection, from_=100, to=2000, increment=100, textvariable=self.interval, width=9)
        self.interval_box.grid(row=1, column=1, sticky="w", padx=8, pady=(9, 0))
        ttk.Label(connection, text="Mặc định 200 ms ≈ 5 lần/giây").grid(row=1, column=2, columnspan=2, sticky="w", pady=(9, 0))

        cards = ttk.Frame(main)
        cards.grid(row=3, column=0, sticky="ew", pady=12)
        cards.columnconfigure((0, 1), weight=1, uniform="wheel")
        self.left = tk.StringVar(value="—")
        self.right = tk.StringVar(value="—")
        self.left_detail = tk.StringVar(value="Chưa có mẫu")
        self.right_detail = tk.StringVar(value="Chưa có mẫu")
        for column, title, number, detail, color in (
            (0, "BÁNH TRÁI — GPIO 32 / 33", self.left, self.left_detail, "#2563eb"),
            (1, "BÁNH PHẢI — GPIO 16 / 17", self.right, self.right_detail, "#c47713"),
        ):
            card = ttk.LabelFrame(cards, text=title, padding=14)
            card.grid(row=0, column=column, sticky="nsew", padx=(0, 6) if column == 0 else (6, 0))
            ttk.Label(card, textvariable=number, font=("Consolas", 29, "bold"), foreground=color).pack(anchor="w")
            ttk.Label(card, text="ticks tích lũy từ ESP32").pack(anchor="w")
            ttk.Label(card, textvariable=detail, justify="left").pack(anchor="w", pady=(12, 0))

        calibration = ttk.LabelFrame(main, text="Đo ticks / vòng bánh — sketch hiện tại đếm x1", padding=12)
        calibration.grid(row=4, column=0, sticky="ew")
        ttk.Label(calibration, text="1. Kê bánh khỏi mặt đất, động cơ dừng.  2. Bấm Lấy mốc.\n3. Quay từng bánh đủ số vòng, cùng một chiều.  4. Bấm Tính ticks/vòng.", justify="left").grid(row=0, column=0, columnspan=5, sticky="w")
        self.mark_button = ttk.Button(calibration, text="Lấy mốc / về 0 hiển thị", command=self.mark, state="disabled")
        self.mark_button.grid(row=1, column=0, padx=(0, 10), pady=10)
        ttk.Label(calibration, text="Vòng trái:").grid(row=1, column=1)
        self.turns_left = tk.StringVar(value="5")
        ttk.Entry(calibration, textvariable=self.turns_left, width=6).grid(row=1, column=2, padx=5)
        ttk.Label(calibration, text="Vòng phải:").grid(row=1, column=3)
        self.turns_right = tk.StringVar(value="5")
        ttk.Entry(calibration, textvariable=self.turns_right, width=6).grid(row=1, column=4, padx=5)
        actions = ttk.Frame(calibration)
        actions.grid(row=2, column=0, columnspan=5, sticky="w")
        self.calculate_button = ttk.Button(actions, text="Tính ticks/vòng", command=self.calculate, state="disabled")
        self.calculate_button.pack(side="left", padx=(0, 8))
        ttk.Button(actions, text="Sao chép kết quả", command=self.copy).pack(side="left")
        self.result = tk.StringVar(value=self.result_text)
        self.turns_left.trace_add("write", lambda *_: self.clear_result())
        self.turns_right.trace_add("write", lambda *_: self.clear_result())
        ttk.Label(calibration, textvariable=self.result, justify="left", font=("Segoe UI", 10, "bold")).grid(row=3, column=0, columnspan=5, sticky="w", pady=(8, 0))

        ttk.Label(main, text="Lấy mốc chỉ đổi số tương đối trong ứng dụng; KHÔNG reset encoder trên ESP32.\nQuay tới rồi quay lui sẽ triệt tiêu ticks: không đổi chiều trong một phép đo.", justify="left").grid(row=5, column=0, sticky="w", pady=(10, 6))
        self.status = tk.StringVar(value="Chưa kết nối. Lấy IP robot từ Serial Monitor 115200 baud (gõ i rồi Enter).")
        self.status_label = ttk.Label(main, textvariable=self.status, wraplength=880, foreground="#715315")
        self.status_label.grid(row=6, column=0, sticky="ew", pady=5)
        self.status_label.bind("<Configure>", lambda event: self.status_label.configure(wraplength=max(300, event.width)))
        self.received = tk.StringVar(value="Lần nhận cuối: —")
        ttk.Label(main, textvariable=self.received).grid(row=7, column=0, sticky="w")
        ttk.Label(main, text="Không cần EMQX / Node-RED. Máy tính và robot phải truy cập được nhau qua mạng LAN.", foreground="#63758b").grid(row=8, column=0, sticky="w", pady=(8, 0))
        self.after_id = root.after(50, self.drain)
        self.address_entry.focus_set()

    def connect(self):
        try:
            url = sensor_url(self.address.get())
            interval = int(self.interval.get())
            if not 100 <= interval <= 2000:
                raise ValueError("Chu kỳ đọc phải từ 100 đến 2000 ms.")
        except ValueError as error:
            messagebox.showerror("Kiểm tra kết nối", str(error), parent=self.root)
            return
        self.disconnect()
        self.generation += 1
        self.stop_event = threading.Event()
        self.state = CounterState()
        self.connected = True
        self.last_received = None
        self.reboot_notice = False
        self.address.set(url)
        self.address_entry.configure(state="disabled")
        self.interval_box.configure(state="disabled")
        self.connect_button.configure(state="disabled")
        self.disconnect_button.configure(state="normal")
        self.mark_button.configure(state="disabled")
        self.calculate_button.configure(state="disabled")
        self.left.set("—")
        self.right.set("—")
        self.left_detail.set("Chờ mẫu đầu…")
        self.right_detail.set("Chờ mẫu đầu…")
        self.received.set("Lần nhận cuối: —")
        self.clear_result()
        self.status.set(f"Đang đọc {url}…")
        threading.Thread(target=poll, args=(url, interval / 1000, self.stop_event, self.messages, self.generation), daemon=True).start()

    def disconnect(self):
        self.stop_event.set()
        self.generation += 1
        self.connected = False
        self.address_entry.configure(state="normal")
        self.interval_box.configure(state="normal")
        self.connect_button.configure(state="normal")
        self.disconnect_button.configure(state="disabled")
        self.mark_button.configure(state="disabled")
        self.calculate_button.configure(state="disabled")
        self.status.set("Đã ngắt đọc. Số đang hiển thị là mẫu cũ, không phải dữ liệu trực tiếp.")
        self.status_label.configure(foreground="#715315")

    def clear_result(self):
        self.result_text = "Chưa tính ticks/vòng."
        self.result.set(self.result_text)

    def render_counts(self):
        sample = self.state.current
        if sample is None:
            return
        left, right = self.state.relative()
        self.left.set(str(sample.left))
        self.right.set(str(sample.right))
        self.left_detail.set(f"Δ mẫu trước: {self.state.delta_left:+d}\nΔ từ mốc: {left:+d} ticks")
        self.right_detail.set(f"Δ mẫu trước: {self.state.delta_right:+d}\nΔ từ mốc: {right:+d} ticks")

    def drain(self):
        for _ in range(30):
            try:
                generation, kind, value = self.messages.get_nowait()
            except Empty:
                break
            if generation != self.generation or not self.connected:
                continue
            if kind == "error":
                self.status.set(value + " Số hiển thị là mẫu nhận gần nhất.")
                self.status_label.configure(foreground="#be3c36")
                self.mark_button.configure(state="disabled")
                self.calculate_button.configure(state="disabled")
                continue
            previous = self.state.current
            restarted = self.state.accept(value)
            if previous is not None and (previous.left != value.left or previous.right != value.right):
                self.clear_result()
            if restarted:
                self.reboot_notice = True
                self.clear_result()
            self.last_received = time.monotonic()
            self.render_counts()
            self.mark_button.configure(state="normal")
            self.calculate_button.configure(state="normal")
            uptime = f"{value.uptime_ms / 1000:.1f} s" if value.uptime_ms is not None else "không có uptime_ms"
            self.received.set(f"Lần nhận cuối: {datetime.now().strftime('%H:%M:%S')}  |  Uptime ESP32: {uptime}")
            if self.reboot_notice:
                self.status.set("Phát hiện uptime giảm: đã tự lấy mốc mới. Hãy bấm Lấy mốc và đo lại; không dùng kết quả trước reboot.")
                self.status_label.configure(foreground="#be3c36")
            else:
                self.status.set("Đã kết nối — ticks thật từ ESP32. Số âm là hợp lệ, phụ thuộc chiều quay / dây A-B.")
                self.status_label.configure(foreground="#17824d")
        if self.connected and self.last_received is not None and time.monotonic() - self.last_received > 3:
            self.status.set("Mất dữ liệu hơn 3 giây — kiểm tra Wi-Fi, IP và nguồn robot. Đang thử lại; số hiển thị là mẫu cũ.")
            self.status_label.configure(foreground="#be3c36")
            self.mark_button.configure(state="disabled")
            self.calculate_button.configure(state="disabled")
        self.after_id = self.root.after(50, self.drain)

    def mark(self):
        try:
            self.state.mark()
        except ValueError as error:
            messagebox.showerror("Chưa có mẫu", str(error), parent=self.root)
            return
        self.reboot_notice = False
        self.clear_result()
        self.render_counts()
        self.status.set("Đã lấy mốc ở máy tính. Bây giờ quay bánh đúng số vòng; không reset hoặc khởi động lại ESP32.")

    def calculate(self):
        left, right = self.state.relative()
        try:
            result_left = ticks_per_revolution(left, self.turns_left.get())
            result_right = ticks_per_revolution(right, self.turns_right.get())
        except ValueError as error:
            messagebox.showerror("Số vòng không hợp lệ", str(error), parent=self.root)
            return
        def text(name, ticks, result):
            return f"{name}: {result:.3f} ticks/vòng (Δ = {ticks:+d})" if result is not None else f"{name}: chưa có chênh lệch ticks — quay bánh rồi tính lại."
        self.result_text = text("Trái", left, result_left) + "\n" + text("Phải", right, result_right)
        self.result.set(self.result_text)

    def copy(self):
        if self.state.current is None:
            messagebox.showinfo("Chưa có dữ liệu", "Kết nối robot và lấy mẫu trước.", parent=self.root)
            return
        sample = self.state.current
        left, right = self.state.relative()
        report = (f"Encoder x1 — sketch ESP32 hiện tại\nTicks trái: {sample.left}\nTicks phải: {sample.right}\n"
                  f"Chênh lệch từ mốc trái/phải: {left:+d} / {right:+d}\n"
                  f"Số vòng nhập trái/phải: {self.turns_left.get()} / {self.turns_right.get()}\n{self.result_text}\n"
                  f"{self.received.get()}\nTrạng thái: {self.status.get()}")
        if not self.connected or self.reboot_notice:
            report += "\nLƯU Ý: đã ngắt kết nối hoặc có reboot; cần kiểm tra / đo lại."
        self.root.clipboard_clear()
        self.root.clipboard_append(report)

    def close(self):
        self.stop_event.set()
        self.root.after_cancel(self.after_id)
        self.root.destroy()


def main():
    root = tk.Tk()
    EncoderMonitor(root)
    root.mainloop()


if __name__ == "__main__":
    main()
