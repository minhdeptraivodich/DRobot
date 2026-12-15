"""Create private config locally. Never print secrets or overwrite the original sketch."""
import argparse
import json
from pathlib import Path
import re
import secrets


def setup(project: Path, original: Path):
    env_file = project / "backend" / ".env"
    config_file = project / "esp32-web-control" / "config.h"
    if not env_file.is_file():
        raise ValueError("Missing backend/.env. Configure the existing project first.")
    if config_file.exists():
        raise ValueError("config.h already exists; preserving it. Check/edit the two local keys manually.")
    source = original.read_text(encoding="utf-8-sig")
    wifi = {}
    for name in ("WIFI_SSID", "WIFI_PASSWORD"):
        match = re.search(r"const\s+char\s*\*\s*" + name + r'\s*=\s*("(?:[^"\\]|\\.)*")\s*;', source)
        if not match:
            raise ValueError(f"Cannot find {name} in the provided original sketch; no file changed.")
        try:
            wifi[name] = json.loads(match[1])
        except ValueError as error:
            raise ValueError(f"Unsupported {name} string; fill config.h locally instead.") from error
    env = env_file.read_bytes().decode("utf-8-sig")
    match = re.search(r"(?m)^ROBOT_CONTROL_KEY\s*=\s*([^\r\n]*)", env)
    key = match[1].strip().strip('"\'') if match else ""
    if key and (len(key) < 24 or key == "replace-with-your-random-control-key"):
        raise ValueError("Existing ROBOT_CONTROL_KEY is invalid; preserving it. Fix it manually first.")
    if not key:
        key = secrets.token_urlsafe(32)
        # Change only an empty key assignment, otherwise append. Keep all auth/MQTT settings.
        if match:
            updated = env[:match.start()] + f'ROBOT_CONTROL_KEY="{key}"' + env[match.end():]
            env_file.write_bytes(updated.encode("utf-8"))
        else:
            with env_file.open("ab") as stream:
                stream.write((f'\r\nROBOT_CONTROL_KEY="{key}"\r\n').encode("utf-8"))
    content = ("#pragma once\n// PRIVATE CONFIG: never share this file.\n" +
               "\n".join(f"#define {name} {json.dumps(value, ensure_ascii=False)}" for name, value in wifi.items()) +
               f"\n#define ROBOT_CONTROL_KEY {json.dumps(key)}\n#define ALLOW_LEGACY_HTTP_CONTROL false\n")
    config_file.write_text(content, encoding="utf-8")
    print("Private config.h created from your original Wi-Fi settings; original sketch unchanged.")
    print("ROBOT_CONTROL_KEY matches backend/.env. No secret printed. Restart Backend after setup.")
    print("Legacy unauthenticated /cmd disabled in the new sketch. Compile/upload only when ready.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--wifi-from", type=Path, required=True, help="Your original esp32_robot_wifi.ino (read only)")
    args = parser.parse_args()
    try:
        setup(Path(__file__).resolve().parent.parent, args.wifi_from)
    except (ValueError, OSError) as error:
        parser.exit(1, str(error) + "\n")
