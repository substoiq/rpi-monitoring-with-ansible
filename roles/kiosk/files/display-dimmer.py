#!/usr/bin/env python3
"""Dim the display when nobody touches it, and light it up on a touch.

  display-dimmer --after 300 --bright 100 --dim 10

Reads the touch screen (/dev/input) and sets the brightness in
/sys/class/backlight. The display page shows its own calm page after the
same time. Uses only the Python standard library.
"""
import argparse
import glob
import os
import select
import signal
import sys
import time

RESCAN_SECONDS = 30   # look for a touch screen that (re)appeared


def log(text):
    print(text, flush=True)


class Backlight:
    def __init__(self, folder):
        self.folder = folder
        with open(os.path.join(folder, "max_brightness"), encoding="ascii") as file:
            self.maximum = int(file.read())

    def set(self, percent):
        value = round(self.maximum * percent / 100)
        if percent > 0:
            value = max(1, value)
        with open(os.path.join(self.folder, "brightness"), "w", encoding="ascii") as file:
            file.write(str(value))


def find_backlights(root, wait):
    """The driver of the display can load a little later than this program."""
    deadline = time.monotonic() + wait
    while True:
        folders = [path for path in glob.glob(os.path.join(root, "*"))
                   if os.path.exists(os.path.join(path, "max_brightness"))]
        if folders or time.monotonic() >= deadline:
            return [Backlight(folder) for folder in sorted(folders)]
        time.sleep(1)


class Inputs:
    def __init__(self, pattern):
        self.pattern = pattern
        self.devices = {}   # path -> file descriptor

    def scan(self):
        for path in glob.glob(self.pattern):
            if path not in self.devices:
                try:
                    self.devices[path] = os.open(path, os.O_RDONLY | os.O_NONBLOCK)
                except OSError as error:
                    log(f"cannot read {path}: {error}")

    def touched(self, timeout):
        """Wait at most timeout seconds. True when something was touched."""
        ready, _, _ = select.select(list(self.devices.values()), [], [], timeout)
        result = False
        for path, descriptor in list(self.devices.items()):
            if descriptor not in ready:
                continue
            try:
                result = bool(os.read(descriptor, 4096)) or result
            except BlockingIOError:
                pass
            except OSError:   # device was removed
                os.close(descriptor)
                del self.devices[path]
        return result


def main():
    parser = argparse.ArgumentParser(description="Dim the display when it is not used")
    parser.add_argument("--after", type=float, required=True, help="seconds without a touch")
    parser.add_argument("--bright", type=int, default=100, help="percent")
    parser.add_argument("--dim", type=int, default=10, help="percent")
    parser.add_argument("--backlight-root", default="/sys/class/backlight")
    parser.add_argument("--inputs", default="/dev/input/event*")
    parser.add_argument("--wait", type=float, default=60, help="seconds to wait for the display")
    options = parser.parse_args()

    backlights = find_backlights(options.backlight_root, options.wait)
    if not backlights:
        log("this display has no adjustable backlight; nothing to do")
        return 0

    def show(percent):
        for backlight in backlights:
            try:
                backlight.set(percent)
            except OSError as error:
                log(f"cannot set the brightness: {error}")

    signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
    inputs = Inputs(options.inputs)
    dimmed = False
    last_touch = time.monotonic()
    next_scan = 0.0
    show(options.bright)
    try:
        while True:
            now = time.monotonic()
            if now >= next_scan:
                inputs.scan()
                next_scan = now + RESCAN_SECONDS
            wait = next_scan - now
            if not dimmed and options.after > 0:
                wait = min(wait, last_touch + options.after - now)
            if inputs.touched(max(0, wait)):
                last_touch = time.monotonic()
                if dimmed:
                    dimmed = False
                    show(options.bright)
            elif not dimmed and options.after > 0 and time.monotonic() >= last_touch + options.after:
                dimmed = True
                show(options.dim)
    finally:
        show(options.bright)   # never leave the display dark


if __name__ == "__main__":
    sys.exit(main())
