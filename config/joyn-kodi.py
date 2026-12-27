#!/usr/bin/env python3
# For cefbrowser --joyncommand on VDR*ELEC: shows a video of Joyn with DRM in Kodi on the same
# device. VDR keeps running without its output device meanwhile.
#
# Called with: <url of the page> <title of the page> <url of the manifest> <length in seconds>
#
# Needs
# - SWITCH_VDR_SCRIPT in /storage/.profile, the script which attaches and detaches the output
#   device of VDR (e.g. /usr/local/bin/switch_vdr_softhdodroid.sh)
# - vdr-plugin-web with the SVDRP commands HIDE and SHOW
# - the add-on plugin.video.joyn (repository of Kodinerds). Play a video with it once: it
#   installs Widevine and asks its questions.
# - in Kodi: Settings / Services / Control / Allow remote control from applications on this
#   system (default)
#
# Test without a browser: joyn-kodi.py --id a_p8sh109zqib
import fcntl
import json
import os
import re
import signal
import socket
import subprocess
import sys
import time
from urllib.parse import urlencode

PROFILE = "/storage/.profile"
SVDRPSEND = "/usr/local/bin/svdrpsend"
CLEAR_OSD = "/usr/local/bin/ClearOSD.sh"
LOCK = "/tmp/joyn-kodi.lock"
KODI = ("127.0.0.1", 9090)

START_KODI = 60     # seconds until Kodi answers
START_VIDEO = 60    # seconds until the video plays, the add-on loads the licence before
STOPPED = 2         # seconds without a video: it has been stopped, not only changed


class KodiGone(Exception):
    pass


def log(text):
    print("joyn-kodi:", text, flush=True)


def run(*command):
    try:
        result = subprocess.run(command, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                stderr=subprocess.STDOUT, text=True, errors="replace", timeout=60)
    except (OSError, subprocess.TimeoutExpired) as error:
        log(f"{command[0]}: {error}")
        return False
    if result.returncode != 0:
        log(f"{' '.join(command)}: status {result.returncode}, {result.stdout.strip()}")
    return result.returncode == 0


class Kodi:
    """JSON-RPC via TCP, it is only available on this device and needs no password"""

    def __init__(self):
        self.socket = socket.create_connection(KODI, timeout=10)
        self.data = ""
        self.id = 0

    def call(self, method, params=None):
        self.id += 1
        request = {"jsonrpc": "2.0", "id": self.id, "method": method, "params": params or {}}
        try:
            self.socket.sendall(json.dumps(request).encode())
            while True:
                answer = self.read()
                # others are notifications
                if answer.get("id") == self.id:
                    break
        except OSError as error:
            raise KodiGone(str(error)) from error
        if "error" in answer:
            raise RuntimeError(f"{method}: {answer['error'].get('message')}")
        return answer["result"]

    def read(self):
        # the messages have no separator
        decoder = json.JSONDecoder()
        while True:
            self.data = self.data.lstrip()
            if self.data:
                try:
                    message, end = decoder.raw_decode(self.data)
                    self.data = self.data[end:]
                    return message
                except ValueError:
                    pass
            data = self.socket.recv(65536)
            if not data:
                raise KodiGone("connection closed")
            self.data += data.decode(errors="replace")

    def playing(self):
        return any(p["type"] == "video" for p in self.call("Player.GetActivePlayers"))


def connect():
    end = time.monotonic() + START_KODI
    while time.monotonic() < end:
        try:
            kodi = Kodi()
            # not before the user interface is there, 0: no window
            window = kodi.call("GUI.GetProperties", {"properties": ["currentwindow"]})
            if window["currentwindow"].get("id", 0) != 0:
                return kodi
        except (OSError, KodiGone, RuntimeError):
            pass
        time.sleep(0.5)
    raise RuntimeError("Kodi doesn't answer")


def play(video):
    query = urlencode({"mode": "play_video", "stream_type": "VOD", "video_id": video, "client_data": "{}"})
    kodi = connect()
    log(f"play {video}")
    kodi.call("Player.Open", {"item": {"file": "plugin://plugin.video.joyn/?" + query}})

    end = time.monotonic() + START_VIDEO
    while not kodi.playing():
        if time.monotonic() > end:
            raise RuntimeError("the video doesn't start, see the log of Kodi")
        time.sleep(0.5)
    log("the video plays")

    last = time.monotonic()
    while time.monotonic() - last < STOPPED:
        time.sleep(0.5)
        if kodi.playing():
            last = time.monotonic()
    log("the video has been stopped")


def switch_script():
    # .profile is a shell script
    try:
        result = subprocess.run(["/bin/sh", "-c", f'. "{PROFILE}" >/dev/null 2>&1; printf %s "$SWITCH_VDR_SCRIPT"'],
                                stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, text=True, timeout=10)
        return result.stdout.strip()
    except (OSError, subprocess.TimeoutExpired):
        return ""


def message(text):
    run(SVDRPSEND, "MESG", text)


def main():
    if len(sys.argv) == 3 and sys.argv[1] == "--id":
        video = sys.argv[2]
    elif len(sys.argv) >= 4:
        match = re.search(r"/(a_[a-z0-9]+)/", sys.argv[3].split("?")[0])
        video = match.group(1) if match else ""
    else:
        sys.exit("usage: joyn-kodi.py <page> <title> <manifest> [length] | --id <video>")

    if not re.fullmatch(r"a_[a-z0-9]+", video):
        message("Joyn: unbekanntes Video")
        sys.exit("joyn-kodi: no id of a video")

    # only one at a time
    lock = open(LOCK, "w")
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        sys.exit("joyn-kodi: already running")

    switch = switch_script()
    if not os.access(switch, os.X_OK):
        message("Joyn: SWITCH_VDR_SCRIPT fehlt in .profile")
        sys.exit("joyn-kodi: SWITCH_VDR_SCRIPT is not set or not executable")

    # give the device back to VDR also if cefbrowser is stopped
    for number in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
        signal.signal(number, lambda *_: sys.exit(1))

    error = ""
    try:
        run(SVDRPSEND, "PLUG", "web", "HIDE")
        run(switch, "detach")
        run(CLEAR_OSD)
        run("systemctl", "unmask", "kodi")
        if not run("systemctl", "start", "kodi"):
            raise RuntimeError("Kodi doesn't start")
        play(video)
    except KodiGone:
        log("Kodi has been closed")
    except (OSError, RuntimeError, KeyError) as e:
        error = str(e)
        log(error)
    finally:
        # nothing may interrupt the way back
        for number in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
            signal.signal(number, signal.SIG_IGN)
        run("systemctl", "stop", "kodi")
        run(CLEAR_OSD)
        run(switch, "attach")
        run(SVDRPSEND, "PLUG", "web", "SHOW")
        if error:
            message("Joyn: " + error)


if __name__ == "__main__":
    main()
