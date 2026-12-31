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
# Kodi starts with its own small data directory (SMALL) to be faster: only the add-on of the video and
# what it needs, no scan of the library, no updates, no other services. The add-ons, their settings and
# accounts, Widevine and the settings of the devices are the ones of the normal Kodi, so install, update
# and configure everything there. The directory is created and updated by this script and can be deleted
# at any time. Kodi uses its normal directory if it is started in another way.
#
# Test without a browser: joyn-kodi.py --id a_p8sh109zqib
#                         joyn-kodi.py --id B0HKGD8G9M
import fcntl
import glob
import json
import os
import re
import signal
import socket
import sqlite3
import subprocess
import sys
import time
import xml.etree.ElementTree as ElementTree
from urllib.parse import urlencode, urlsplit

PROFILE = "/storage/.profile"
SVDRPSEND = "/usr/local/bin/svdrpsend"
CLEAR_OSD = "/usr/local/bin/ClearOSD.sh"
LOCK = "/tmp/joyn-kodi.lock"
KODI = ("127.0.0.1", 9090)
NORMAL = "/storage/.kodi"           # the data of the normal Kodi
SMALL = "/storage/.kodi-video"      # the data of the Kodi which only plays a video
KODI_LOG = f"{NORMAL}/temp/kodi.log"    # KODI_TEMP is the same for both
SYSTEM_ADDONS = "/usr/share/kodi/addons"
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

# shared with the normal Kodi: Widevine, settings and accounts of the add-ons, keys
SHARED = ("cdm", "userdata/addon_data", "userdata/keymaps", "userdata/advancedsettings.xml",
          "userdata/playercorefactory.xml")

# the settings which differ from the ones of the normal Kodi
SETTINGS = {
    "general.addonupdates": "2",            # never
    "videolibrary.updateonstartup": "false",
    "musiclibrary.updateonstartup": "false",
    "lookandfeel.skin": "skin.estuary",     # always there, others need more add-ons
    "lookandfeel.skintheme": "SKINDEFAULT",
    "lookandfeel.skincolors": "SKINDEFAULT",
    "lookandfeel.font": "Default",
    "lookandfeel.enablerssfeeds": "false",
    "lookandfeel.startupaction": "0",
    "lookandfeel.startupwindow": "10000",
    "weather.addon": "",
    "services.wsdiscovery": "false",        # it needs one second to stop
    "services.zeroconf": "false",
}

START = time.monotonic()


class KodiGone(Exception):
    pass


def log(text):
    print(f"joyn-kodi: {time.monotonic() - START:.1f}s {text}", flush=True)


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


def write_file(path, data):
    """only if it changes and never half of it"""
    try:
        with open(path, "rb") as file:
            if file.read() == data:
                return
    except OSError:
        pass
    # it may contain the password of the web server
    with open(os.open(path + ".new", os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "wb") as file:
        file.write(data)
    os.replace(path + ".new", path)


def link(target, path):
    if os.path.islink(path):
        if os.readlink(path) == target and os.path.exists(target):
            return
        os.unlink(path)
    # something else at this place belongs to the small directory, e.g. a Widevine installed there
    if os.path.exists(target) and not os.path.exists(path):
        os.symlink(target, path)


def needed_addons(addon, found):
    """collects the installed add-ons which this one needs, the ones of the system are always there"""
    path = f"{NORMAL}/addons/{addon}"
    if addon in found or not os.path.exists(f"{path}/addon.xml"):
        return
    found[addon] = path
    for needed in ElementTree.parse(f"{path}/addon.xml").iterfind("requires/import"):
        needed_addons(needed.get("addon", ""), found)


def small_devices():
    """The settings of CEC and the keyboard: a copy, because Kodi writes them when it stops and may be
    killed then"""
    source, target = (f"{directory}/userdata/peripheral_data" for directory in (NORMAL, SMALL))
    if os.path.islink(target):
        os.unlink(target)
    os.makedirs(target, exist_ok=True)
    if os.path.isdir(source):
        for name in os.listdir(source):
            with open(f"{source}/{name}", "rb") as file:
                write_file(f"{target}/{name}", file.read())


def small_settings():
    """returns the language, too, it is an add-on"""
    path = f"{SMALL}/userdata/guisettings.xml"
    source = f"{NORMAL}/userdata/guisettings.xml"
    # Kodi writes it when it stops: keep e.g. the volume until the normal one changes
    if os.path.exists(path) and os.path.getmtime(path) >= os.path.getmtime(source):
        source = path
    tree = ElementTree.parse(source)
    settings = {setting.get("id"): setting for setting in tree.iterfind("setting")}
    for name, value in SETTINGS.items():
        setting = settings.get(name)
        if setting is None:
            setting = ElementTree.SubElement(tree.getroot(), "setting", id=name)
        if (setting.text or "") != value:
            setting.text = value
            setting.attrib.pop("default", None)
    write_file(path, ElementTree.tostring(tree.getroot(), encoding="utf-8"))
    language = settings.get("locale.language")
    return language.text if language is not None and language.text else ""


def small_addons(addons):
    directory = f"{SMALL}/addons"
    for name in os.listdir(directory):
        if os.path.islink(f"{directory}/{name}") and name not in addons:
            os.unlink(f"{directory}/{name}")
    for name, path in addons.items():
        link(path, f"{directory}/{name}")

    # Kodi always enables the add-ons of the system, but the one with the higher version wins: replace
    # the services by add-ons which do nothing
    for name in os.listdir(SYSTEM_ADDONS):
        path = f"{SYSTEM_ADDONS}/{name}/addon.xml"
        if name.startswith("service.") and os.path.exists(path):
            os.makedirs(f"{directory}/{name}", exist_ok=True)
            write_file(f"{directory}/{name}/addon.xml",
                       f'<?xml version="1.0" encoding="UTF-8"?>\n<addon id="{name}" name="{name}" version="999.0.0" '
                       'provider-name="joyn-kodi"><requires><import addon="xbmc.python" version="3.0.0"/></requires>'
                       '<extension point="xbmc.python.module" library="lib"/><extension point="xbmc.addon.metadata">'
                       '<summary lang="en_GB">not used here</summary><platform>all</platform></extension>'
                       '</addon>\n'.encode())


def newest_database(directory):
    # the number is the version of the tables, Kodi updates an older one
    found = [(int(match.group(1)), f"{directory}/{name}") for name in os.listdir(directory)
             if (match := re.fullmatch(r"Addons(\d+)\.db", name)) and os.path.getsize(f"{directory}/{name}")]
    return max(found)[1] if found else ""


def enable_addons(addons):
    """Kodi doesn't enable add-ons which it finds, only the ones it has installed"""
    directory = f"{SMALL}/userdata/Database"
    path = newest_database(directory)
    if not path:
        source = newest_database(f"{NORMAL}/userdata/Database")
        if not source:
            raise RuntimeError("the normal Kodi has no database of the add-ons")
        path = f"{directory}/{os.path.basename(source)}"
        old, new = sqlite3.connect(f"file:{source}?mode=ro", uri=True), sqlite3.connect(path + ".new")
        # much faster, a damaged file is created again
        new.execute("PRAGMA synchronous=OFF")
        old.backup(new)
        old.close()
        new.close()
        os.replace(path + ".new", path)
    database = sqlite3.connect(path)
    try:
        with database:
            enabled = {row[0] for row in database.execute("SELECT addonID FROM installed WHERE enabled=1")}
            for addon in addons.keys() - enabled:
                database.execute("INSERT OR IGNORE INTO installed(addonID, installDate) "
                                 "VALUES(?, datetime('now'))", (addon,))
                database.execute("UPDATE installed SET enabled=1, disabledReason=0 WHERE addonID=?", (addon,))
    finally:
        database.close()


def small_kodi(addon):
    """creates or updates the small data directory of Kodi, False: use the normal one"""
    try:
        addons = {}
        needed_addons(addon, addons)
        if not addons:
            raise RuntimeError(f"{addon} isn't installed")
        # Kodi would download these if they are missing: the add-on of Prime Video doesn't tell that it
        # needs the first one, the others belong to the remote control
        needed_addons("inputstream.adaptive", addons)
        for path in glob.glob(f"{NORMAL}/addons/game.controller.*"):
            needed_addons(os.path.basename(path), addons)
        for name in ("addons", "userdata/Database"):
            os.makedirs(f"{SMALL}/{name}", exist_ok=True)
        for name in SHARED:
            link(f"{NORMAL}/{name}", f"{SMALL}/{name}")
        small_devices()
        needed_addons(small_settings(), addons)
        small_addons(addons)
        enable_addons(addons)
        return True
    except (OSError, RuntimeError, ValueError, ElementTree.ParseError, sqlite3.Error) as error:
        log(f"start the normal Kodi: {error}")
        if isinstance(error, (ElementTree.ParseError, sqlite3.DatabaseError)):
            # perhaps a damaged file, e.g. after a power failure: create it again the next time
            for path in glob.glob(f"{SMALL}/userdata/guisettings.xml") + glob.glob(f"{SMALL}/userdata/Database/Addons*"):
                os.unlink(path)
        return False


def start_kodi(addon):
    small = small_kodi(addon)
    run("systemctl", "unmask", "kodi")
    try:
        # only for this start, nothing remains for the normal Kodi
        if small:
            run("systemctl", "set-environment", f"KODI_DATA={SMALL}")
        if not run("systemctl", "start", "kodi"):
            raise RuntimeError("Kodi doesn't start")
    finally:
        if small:
            run("systemctl", "unset-environment", "KODI_DATA")


def stop_kodi():
    """Kodi closes the player and the sound and saves everything within a second. Then it needs some more
    seconds, e.g. for CEC: don't wait for them. The normal Kodi may do it in its own way."""
    text = b""
    file = None
    try:
        file = open(KODI_LOG, "rb")
        text = file.read()
    except OSError as error:
        log(f"{KODI_LOG}: {error}")
    small = f"special://home/ is mapped to: {SMALL}\n".encode() in text

    try:
        stop = subprocess.Popen(["systemctl", "stop", "kodi"], stdin=subprocess.DEVNULL)
        text = b""
        end = time.monotonic() + 60
        while stop.poll() is None and time.monotonic() < end:
            if small:
                text += file.read()
                if b"Application stopped" in text:
                    small = False
                    run("systemctl", "kill", "--signal=KILL", "kodi")
            time.sleep(0.05)
        # systemd calls it a failure
        run("systemctl", "reset-failed", "kodi")
    except OSError as error:
        log(f"stop Kodi: {error}")
    finally:
        if file:
            file.close()
    log("Kodi has been stopped")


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
        log("VDR has released the device")
        start_kodi("plugin.video.joyn" if name == "Joyn" else "plugin.video.amazon-test")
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
        stop_kodi()
        run(CLEAR_OSD)
        run(switch, "attach")
        run(SVDRPSEND, "PLUG", "web", "SHOW")
        screen.show()
        if error:
            message(f"{name}: {error}")


if __name__ == "__main__":
    main()
