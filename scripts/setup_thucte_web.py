"""Create a private thucte-web config, preserving every existing config/key."""
import json
from pathlib import Path
import re
import secrets


def setup(project):
    destination = project / "thucte-web/config.h"
    if destination.exists():
        raise ValueError("thucte-web/config.h already exists; preserved without changes.")
    wifi_path = project / "esp32-web-control/config.h"
    env_path = project / "backend/.env"
    if not wifi_path.is_file() or not env_path.is_file():
        raise ValueError("Configure Wi-Fi and ROBOT_CONTROL_KEY locally, or copy config.h.example manually.")
    original = wifi_path.read_text(encoding="utf-8-sig")
    definitions = {}
    for name in ["WIFI_SSID", "WIFI_PASSWORD"]:
        match = re.search(r'(?m)^\s*#define\s+' + name + r'\s+("(?:[^"\\]|\\.)*")\s*$', original)
        if not match:
            raise ValueError("Unsupported Wi-Fi macro format; fill the new config.h locally.")
        definitions[name] = json.loads(match[1])
    env = env_path.read_text(encoding="utf-8-sig")
    match = re.search(r"(?m)^ROBOT_CONTROL_KEY\s*=\s*([^\r\n]*)", env)
    key = match[1].strip().strip("\"'") if match else ""
    if len(key) < 24 or len(key) > 128 or key == "replace-with-your-random-control-key":
        raise ValueError("ROBOT_CONTROL_KEY is missing/invalid; no existing file changed.")
    definitions["ROBOT_CONTROL_KEY"] = key
    definitions["AP_PASSWORD"] = secrets.token_urlsafe(18)
    content = (project / "thucte-web/config.h.example").read_text(encoding="utf-8")
    for name, value in definitions.items():
        content = re.sub(r"(?m)^#define " + name + r" .*?$",
                         lambda _: "#define " + name + " " + json.dumps(value, ensure_ascii=False), content)
    destination.write_text(content, encoding="utf-8")
    print("Private thucte-web/config.h created; existing Wi-Fi config and Backend key unchanged.")
    print("Default owner: Web. MQ-2 wiring confirmation remains false; motor commands remain blocked.")
    print("Check config.h locally. No password/key printed. No board was flashed.")


if __name__ == "__main__":
    try:
        setup(Path(__file__).resolve().parents[1])
    except (OSError, ValueError) as error:
        raise SystemExit(str(error))
