#!/usr/bin/env python3
# For cefbrowser --joyncommand and --primecommand on VDR*ELEC: shows a video of Joyn with DRM or one
# of Amazon Prime Video in Kodi on the same device. VDR keeps running without its output device
# meanwhile.
#
# Called with
#   Joyn:        <url of the page> <title of the page> <url of the manifest> <length in seconds>
#   Prime Video: <url of the page> <title of the video> <id of the video>
#
# Needs
# - SWITCH_VDR_SCRIPT in /storage/.profile, the script which attaches and detaches the output
#   device of VDR (e.g. /usr/local/bin/switch_vdr_softhdodroid.sh)
# - vdr-plugin-web with the SVDRP commands HIDE and SHOW
# - Joyn: the add-on plugin.video.joyn (repository of Kodinerds)
# - Prime Video: the add-on plugin.video.amazon-test (repository of Sandmann79), signed in
# - Play a video with the add-on once: it installs Widevine and asks its questions.
# - in Kodi: Settings / Services / Control / Allow remote control from applications on this
#   system (default)
#
# Test without a browser: joyn-kodi.py --id a_p8sh109zqib
#                         joyn-kodi.py --id B0HKGD8G9M
import fcntl
import json
import os
import re
import signal
import socket
import subprocess
import sys
import time
from urllib.parse import urlencode, urlsplit

PROFILE = "/storage/.profile"
SVDRPSEND = "/usr/local/bin/svdrpsend"
CLEAR_OSD = "/usr/local/bin/ClearOSD.sh"
LOCK = "/tmp/joyn-kodi.lock"
KODI = ("127.0.0.1", 9090)
AVMUTE = "/sys/class/amhdmitx/amhdmitx0/avmute"

START_KODI = 60     # seconds until Kodi answers
START_VIDEO = 60    # seconds until the video plays, the add-on loads the licence before
STOPPED = 2         # seconds without a video: it has been stopped, not only changed
POLL = 0.2          # seconds between two questions to Kodi
DARK = 45           # seconds the screen stays dark at most, afterwards the user sees what Kodi does

# dialogs of Kodi which wait for the user: yes/no, keyboard, numbers (PIN), settings, info and text
# of an add-on, keyboard for touch, selection, ok. Not the ones which only show progress.
DIALOGS = {10100, 10103, 10109, 10140, 10146, 10147, 10156, 12000, 12002}


# the ids of Joyn and Prime Video
JOYN = r"a_[a-z0-9]+"
PRIME = r"[A-Z0-9]{10}|[A-Z0-9]{26}|amzn1\.dv\.gti\.[0-9a-f-]{36}"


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


class Screen:
    """Black picture and no sound at the HDMI output, hides the user interface of Kodi. The video
    mode doesn't change. Does nothing if the device has no such switch."""

    def __init__(self):
        self.off = False
        self.end = 0
        self.last = 0

    def write(self, *values):
        if not os.path.exists(AVMUTE):
            return
        try:
            for value in values:
                with open(AVMUTE, "w") as file:
                    file.write(value)
        except OSError as error:
            log(f"{AVMUTE}: {error}")

    def dark(self, restart=False):
        now = time.monotonic()
        if restart or not self.off:
            self.off = True
            self.end = now + DARK
        elif now > self.end:
            if self.last:
                self.last = 0
                self.write("-1", "r-1")
            return
        elif now - self.last < 1:
            return
        # again and again: a change of the video mode switches the picture on
        self.last = now
        self.write("1")

    def show(self):
        if self.off:
            self.off = False
            # the driver has two switches, the picture comes back if both are off
            self.write("-1", "r-1")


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
        """seconds of the video, None: no video"""
        for player in self.call("Player.GetActivePlayers"):
            if player["type"] == "video":
                try:
                    now = self.call("Player.GetProperties", {"playerid": player["playerid"], "properties": ["time"]})
                    return now["time"]["hours"] * 3600 + now["time"]["minutes"] * 60 + now["time"]["seconds"] + \
                        now["time"]["milliseconds"] / 1000
                except RuntimeError:
                    # stopped in the meantime
                    return None
        return None

    def window(self):
        return self.call("GUI.GetProperties", {"properties": ["currentwindow"]})["currentwindow"].get("id", 0)

    def dark(self, screen):
        # e.g. the PIN of Joyn: the user must see the question
        if self.window() in DIALOGS:
            screen.show()
        else:
            screen.dark()


def connect(screen):
    end = time.monotonic() + START_KODI
    while time.monotonic() < end:
        screen.dark()
        try:
            kodi = Kodi()
            # not before the user interface is there, 0: no window
            if kodi.window() != 0:
                return kodi
        except (OSError, KodiGone, RuntimeError):
            pass
        time.sleep(POLL)
    raise RuntimeError("Kodi doesn't answer")


def plugin_url(video, title):
    if re.fullmatch(JOYN, video):
        return "plugin://plugin.video.joyn/?" + \
            urlencode({"mode": "play_video", "stream_type": "VOD", "video_id": video, "client_data": "{}"})
    return "plugin://plugin.video.amazon-test/?" + \
        urlencode({"mode": "PlayVideo", "name": title, "asin": video, "adult": "0", "trailer": "0", "selbitrate": "0"})


def play(video, title, screen):
    kodi = connect(screen)
    log(f"play {video}")
    kodi.call("Player.Open", {"item": {"file": plugin_url(video, title)}})

    end = time.monotonic() + START_VIDEO
    while kodi.playing() is None:
        if time.monotonic() > end:
            raise RuntimeError("the video doesn't start, see the log of Kodi")
        kodi.dark(screen)
        time.sleep(POLL)
    log("the video plays")

    begin = last = time.monotonic()
    first = None
    while time.monotonic() - last < STOPPED:
        position = kodi.playing()
        if position is None:
            kodi.dark(screen)
            begin = time.monotonic()
            first = None
        else:
            last = time.monotonic()
            if first is None:
                first = position
            # the player is there some time before the first picture
            if position != first or last - begin > 5:
                screen.show()
            else:
                kodi.dark(screen)
        time.sleep(POLL)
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


def is_prime(page):
    host = urlsplit(page).hostname or ""
    return re.search(r"(^|\.)(primevideo\.com|amazon\.[a-z.]+)$", host) is not None


def main():
    title = ""
    if len(sys.argv) == 3 and sys.argv[1] == "--id":
        video = sys.argv[2]
        name = "Joyn" if video.startswith("a_") else "Prime Video"
    elif len(sys.argv) >= 4 and is_prime(sys.argv[1]):
        title, video = sys.argv[2:4]
        name = "Prime Video"
    elif len(sys.argv) >= 4:
        match = re.search(r"/(a_[a-z0-9]+)/", sys.argv[3].split("?")[0])
        video = match.group(1) if match else ""
        name = "Joyn"
    else:
        sys.exit("usage: joyn-kodi.py <page> <title> <manifest> [length] | <page> <title> <id> | --id <video>")

    if not re.fullmatch(JOYN if name == "Joyn" else PRIME, video):
        message(f"{name}: unbekanntes Video")
        sys.exit("joyn-kodi: no id of a video")

    # only one at a time
    lock = open(LOCK, "w")
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        sys.exit("joyn-kodi: already running")

    switch = switch_script()
    if not os.access(switch, os.X_OK):
        message(f"{name}: SWITCH_VDR_SCRIPT fehlt in .profile")
        sys.exit("joyn-kodi: SWITCH_VDR_SCRIPT is not set or not executable")

    # give the device back to VDR also if cefbrowser is stopped
    for number in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
        signal.signal(number, lambda *_: sys.exit(1))

    error = ""
    screen = Screen()
    try:
        screen.dark()
        run(SVDRPSEND, "PLUG", "web", "HIDE")
        run(switch, "detach")
        run(CLEAR_OSD)
        run("systemctl", "unmask", "kodi")
        if not run("systemctl", "start", "kodi"):
            raise RuntimeError("Kodi doesn't start")
        play(video, title, screen)
    except KodiGone:
        log("Kodi has been closed")
    except (OSError, RuntimeError, KeyError) as e:
        error = str(e)
        log(error)
    finally:
        # nothing may interrupt the way back
        for number in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
            signal.signal(number, signal.SIG_IGN)
        screen.dark(restart=True)
        run("systemctl", "stop", "kodi")
        run(CLEAR_OSD)
        run(switch, "attach")
        run(SVDRPSEND, "PLUG", "web", "SHOW")
        screen.show()
        if error:
            message(f"{name}: {error}")


if __name__ == "__main__":
    main()
