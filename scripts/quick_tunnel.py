"""Run one temporary Cloudflare HTTPS URL with the existing authenticated app."""
from pathlib import Path
import argparse
import os
import queue
import re
import shutil
import signal
import socket
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request

ROOT = Path(__file__).resolve().parents[1]
STATE = ROOT / ".tools" / "quick-tunnel"
processes = []
handles = []
stopped = threading.Event()
url_slot_owned = False

def say(message):
    print(message, flush=True)

def available(port):
    with socket.socket() as sock:
        sock.settimeout(0.5)
        return sock.connect_ex(("127.0.0.1", port)) != 0

def wait_http(url, process, expected=(200,), timeout=30):
    deadline = time.monotonic() + timeout
    last_error = "no response"
    while time.monotonic() < deadline:
        if process is not None and process.poll() is not None:
            raise RuntimeError("A service stopped; inspect the logs in .tools/quick-tunnel.")
        try:
            with urllib.request.urlopen(url, timeout=3) as response:
                if response.status in expected:
                    return
        except urllib.error.HTTPError as error:
            if error.code in expected:
                return
            last_error = f"HTTP {error.code}: " + error.read(160).decode("utf-8", errors="replace")
        except (OSError, urllib.error.URLError) as error:
            last_error = str(error)
        stopped.wait(0.3)
    raise RuntimeError("Service did not become ready: " + url + " (" + last_error + ")")

def start_service(arguments, cwd, env, name):
    log = (STATE / f"{name}.log").open("ab", buffering=0)
    handles.append(log)
    process = subprocess.Popen(arguments, cwd=cwd, env=env, stdout=log, stderr=subprocess.STDOUT)
    processes.append(process)
    return process

def run(options):
    global url_slot_owned
    sys.stdout.reconfigure(encoding="utf-8")
    STATE.mkdir(parents=True, exist_ok=True)
    node = shutil.which("node")
    cloudflared = ROOT / ".tools" / "cloudflared.exe"
    if not node or not cloudflared.is_file():
        raise RuntimeError("Node.js or .tools/cloudflared.exe is missing.")
    if not (ROOT / "backend/.env").is_file():
        raise RuntimeError("Configure backend/.env first.")
    if not available(8787):
        raise RuntimeError("Port 8787 is already in use. Stop the existing tunnel first; no process was killed.")
    reuse_backend = not available(3001)
    if options.existing_backend and not reuse_backend:
        raise RuntimeError("Start the control Backend on port 3001 first. The manager does not start it through the tunnel.")
    if reuse_backend:
        # Read-only health/auth probe; never stop an existing robot service.
        wait_http("http://127.0.0.1:3001/api/health", None, timeout=5)
        probe = urllib.request.Request("http://127.0.0.1:3001/api/auth/me",
                                       headers={"Origin": "http://localhost:5173"})
        try:
            urllib.request.urlopen(probe, timeout=5).close()
            raise RuntimeError("Unexpected unauthenticated backend response.")
        except urllib.error.HTTPError as error:
            if error.code != 401:
                raise RuntimeError("Backend does not accept the local frontend Origin. Check backend/.env.")

    say("Building the frontend. No Vite development server will be exposed.")
    subprocess.run([os.environ.get("COMSPEC", "cmd.exe"), "/d", "/c",
                    "npm.cmd run build -w frontend"], cwd=ROOT, check=True)
    # No account config or credentials are read from ~/.cloudflared.
    config = STATE / "quick-config.yml"
    config.write_text("no-autoupdate: true\n", encoding="utf-8")
    (STATE / "url.txt").write_text("", encoding="utf-8")
    url_slot_owned = True
    tunnel_log = (STATE / "cloudflared.log").open("ab", buffering=0)
    handles.append(tunnel_log)
    tunnel = subprocess.Popen([
        str(cloudflared), "tunnel", "--config", str(config),
        "--no-autoupdate", "--protocol", "http2", "--url", "http://127.0.0.1:8787",
    ], cwd=ROOT, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    processes.append(tunnel)
    urls = queue.Queue()
    connected = threading.Event()
    def read_tunnel():
        for line in iter(tunnel.stdout.readline, b""):
            tunnel_log.write(line)
            text = line.decode("utf-8", errors="replace")
            match = re.search(r"https://[a-z0-9-]+\.trycloudflare\.com\b", text)
            if match:
                urls.put(match[0])
            if "Registered tunnel connection" in text:
                connected.set()
    threading.Thread(target=read_tunnel, daemon=True).start()
    url_deadline = time.monotonic() + 100
    while True:
        try:
            origin = urls.get(timeout=0.5)
            break
        except queue.Empty:
            if tunnel.poll() is not None or time.monotonic() >= url_deadline:
                raise RuntimeError("Cloudflare did not issue a URL. Check cloudflared.log and the Internet connection.")
    say("Checking the new public URL: " + origin)

    env = os.environ.copy()
    existing_origins = "http://localhost:5173,http://127.0.0.1:5173"
    for line in (ROOT / "backend/.env").read_text(encoding="utf-8-sig").splitlines():
        match = re.match(r"^\s*FRONTEND_ORIGIN\s*=\s*(.*?)\s*$", line)
        if match:
            existing_origins = match[1].strip("\"'")
    env["FRONTEND_ORIGIN"] = ",".join(dict.fromkeys(
        [part.strip() for part in existing_origins.split(",") if part.strip()] + [origin]))
    env["PUBLIC_TUNNEL_ORIGIN"] = origin
    env["HOST"] = "127.0.0.1"
    env["PORT"] = "3001"
    # Keys/passwords remain in backend/.env; only the exact origin is added to
    # this process environment. Local device API keys are never exposed publicly.
    if reuse_backend:
        say("Using the running backend without restarting it.")
    else:
        backend = start_service([node, "--import", "tsx", "src/server.ts"], ROOT / "backend", env, "backend")
        wait_http("http://127.0.0.1:3001/api/health", backend)
    gateway = start_service([node, str(ROOT / "scripts/quick-tunnel-proxy.mjs")], ROOT, env, "gateway")
    wait_http("http://127.0.0.1:8787/api/health", gateway)
    ready_deadline = time.monotonic() + 60
    while not connected.wait(timeout=0.5):
        if tunnel.poll() is not None or time.monotonic() >= ready_deadline:
            raise RuntimeError("Cloudflare has not connected to its edge. Check outbound network restrictions.")
    wait_http(origin + "/api/auth/me", tunnel, expected=(401,), timeout=180)
    (STATE / "url.txt").write_text(origin + "\n", encoding="utf-8")
    say("HTTPS_URL=" + origin)
    say("Dashboard login is required. Public device ingest is blocked.")
    say("Keep this window open. Press Ctrl+C to stop this tunnel and its own services.")
    for process in processes:
        def monitor(child=process):
            child.wait()
            stopped.set()
        threading.Thread(target=monitor, daemon=True).start()
    while not stopped.wait(0.5):
        pass

def interrupt(_number, _frame):
    raise KeyboardInterrupt()


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("--existing-backend", action="store_true", help="Require and reuse the running backend on port 3001.")
    options = cli.parse_args()
    if hasattr(signal, "SIGBREAK"):
        signal.signal(signal.SIGBREAK, interrupt)
    exitcode = 0
    try:
        run(options)
    except KeyboardInterrupt:
        say("Stopping the temporary tunnel.")
    except Exception as error:
        say("ERROR: " + str(error))
        exitcode = 1
    finally:
        for process in reversed(processes):
            if process.poll() is None:
                process.terminate()
        for process in processes:
            try:
                process.wait(timeout=8)
            except subprocess.TimeoutExpired:
                process.kill()
        for handle in handles:
            handle.close()
        if url_slot_owned:
            (STATE / "url.txt").write_text("", encoding="utf-8")
    sys.exit(exitcode)
