"""Compile firmware modes from a public example config; NEVER upload."""
import argparse
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[1]
MODES = ("http", "tcp", "mqtt")


def check(cli, mode_name):
    # Do not copy private Wi-Fi credentials/keys into test builds.
    base = Path(os.environ["LOCALAPPDATA"]) / "Temp/opencode"
    with tempfile.TemporaryDirectory(prefix="thucte-compile-", dir=base) as temporary:
        directory = Path(temporary)
        config = directory / "arduino-cli.json"
        config.write_text(json.dumps({"directories": {
            "data": str(Path(os.environ["LOCALAPPDATA"]) / "Arduino15"),
            "user": str(ROOT / ".tools/arduino-user"),
        }}), encoding="utf-8")
        for mode in range(len(MODES)) if mode_name == "all" else [MODES.index(mode_name)]:
            sketch = directory / f"owner-{mode}" / "thucte-web"
            sketch.mkdir(parents=True)
            for name in ["thucte-web.ino", "ThucTeMotion.h", "TcpOutbox.h"]:
                shutil.copyfile(ROOT / "thucte-web" / name, sketch / name)
            settings = (ROOT / "thucte-web/config.h.example").read_text(encoding="utf-8")
            if mode == 2:
                settings = settings.replace("#define ROBOT_MQTT_ENABLED 0", "#define ROBOT_MQTT_ENABLED 1")
                mqtt = (ROOT / "thucte-web/mqtt_config.h.example").read_text(encoding="utf-8")
                (sketch / "mqtt_config.h").write_text(mqtt.replace("#define ROBOT_MQTT_MONITOR_ENABLED 0", "#define ROBOT_MQTT_MONITOR_ENABLED 1"), encoding="utf-8")
            else:
                settings = settings.replace("#define CONTROL_MODE_TCP 0", f"#define CONTROL_MODE_TCP {mode}")
            (sketch / "config.h").write_text(settings, encoding="utf-8")
            build = ROOT / f".tools/build-thucte-check-{mode}"
            print(f"Compiling mode {['HTTP', 'TCP', 'MQTT'][mode]} (example config, no real credentials, no upload)", flush=True)
            subprocess.run([cli, "--config-file", str(config), "compile", "--fqbn", "esp32:esp32:esp32",
                            "--build-path", str(build), str(sketch)], cwd=ROOT, check=True)
    print("Selected firmware modes compile. No board was flashed.", flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cli", default=shutil.which("arduino-cli") or str(
        Path(os.environ["LOCALAPPDATA"]) / "Programs/Arduino IDE/resources/app/lib/backend/resources/arduino-cli.exe"))
    parser.add_argument("--mode", choices=("all", *MODES), default="all")
    arguments = parser.parse_args()
    if not Path(arguments.cli).is_file():
        parser.exit(1, "Arduino CLI not found; supply --cli with its path.\n")
    check(arguments.cli, arguments.mode)
