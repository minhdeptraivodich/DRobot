"""Run the actual portable C++ PI controller tests. Never contacts robot hardware."""
import argparse
import ctypes
import os
from pathlib import Path
import shutil
import subprocess
import tempfile


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cxx", help="Path to g++/clang++ or standalone clang.exe")
    parser.add_argument("--freestanding-windows", action="store_true", help="Standalone Windows LLVM with sibling lld.exe; no CRT required")
    args = parser.parse_args()
    compiler = args.cxx or shutil.which("g++") or shutil.which("clang++")
    if not compiler:
        parser.exit(1, "No host C++ compiler found. Pass --cxx or compile esp32-web-control/tests/motor-balance.test.cpp with C++17.\n")
    source = Path(__file__).resolve().parent.parent / "esp32-web-control/tests/motor-balance.test.cpp"
    local_temp = Path(os.environ.get("LOCALAPPDATA", "")) / "Temp/opencode"
    with tempfile.TemporaryDirectory(prefix="motor-balance-test-", dir=local_temp if local_temp.is_dir() else None) as directory:
        output = Path(directory)
        if args.freestanding_windows:
            obj, dll = output / "test.obj", output / "test.dll"
            subprocess.run([compiler, "-std=c++17", "-O2", "-ffreestanding", "-fno-exceptions", "-fno-rtti", "-fno-stack-protector",
                            "-DMOTOR_BALANCE_FREESTANDING_TEST", "-c", str(source), "-o", str(obj)], check=True)
            subprocess.run([str(Path(compiler).with_name("lld.exe")), "-flavor", "link", "/dll", "/noentry", "/nodefaultlib",
                            str(obj), f"/out:{dll}"], check=True)
            library = ctypes.CDLL(str(dll))
            library.motor_balance_tests.restype = ctypes.c_int
            result = library.motor_balance_tests()
            # Windows locks a loaded DLL; release our single handle before cleanup.
            import _ctypes
            _ctypes.FreeLibrary(library._handle)
        else:
            exe = output / ("test.exe" if os.name == "nt" else "test")
            subprocess.run([compiler, "-std=c++17", "-O2", str(source), "-o", str(exe)], check=True)
            result = subprocess.run([str(exe)], check=False).returncode
        if result:
            raise SystemExit(f"PI C++ test failed (CHECK source line / exit code {result}).")
    print("PASS: 10 C++ PI test groups, including heartbeat, signs, saturation, missing pulses, Stop/reset and counter/time wrap.")
    print("No firmware upload or physical motor command performed.")


if __name__ == "__main__":
    main()
