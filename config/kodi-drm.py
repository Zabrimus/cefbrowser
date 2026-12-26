#!/usr/bin/env python3
# Example for cefbrowser --drmcommand: opens a video with DRM in Kodi on another device.
#
# Called with: <url of the page> <title of the page> <url of the manifest> <length in seconds>
# The length is empty if it is unknown, e.g. for a live stream.
#
# In Kodi: Settings / Services / Control / Allow remote control via HTTP. A video needs an
# add-on of the broadcaster, which logs in and gets the licence itself. The url of the
# manifest may contain a token of the session, it isn't sent to Kodi.
import base64
import json
import re
import sys
import urllib.request

KODI = "http://192.168.1.50:8080"
USER = "kodi"
PASSWORD = ""

# Part of the page url -> what Kodi opens: the id of an add-on, or the plugin:// url of a
# video. Groups of the expression can be used, e.g. r"\1".
TARGETS = [
    (r"\.joyn\.de/", "plugin.video.joyn"),
]


def call(method, params):
    data = json.dumps({"jsonrpc": "2.0", "id": 1, "method": method, "params": params}).encode()
    request = urllib.request.Request(KODI + "/jsonrpc", data, {"Content-Type": "application/json"})
    if PASSWORD:
        login = base64.b64encode(f"{USER}:{PASSWORD}".encode()).decode()
        request.add_header("Authorization", "Basic " + login)
    with urllib.request.urlopen(request, timeout=5) as response:
        result = json.load(response)
    if "error" in result:
        raise RuntimeError(f"{method}: {result['error'].get('message')}")


def main():
    page, title = sys.argv[1], sys.argv[2]
    duration = sys.argv[4] if len(sys.argv) > 4 else ""
    print("Length: ", duration, "seconds")
    call("GUI.ShowNotification", {"title": "VDR", "message": title or "Video", "displaytime": 10000})

    for expression, target in TARGETS:
        match = re.search(expression, page)
        if match:
            target = match.expand(target)
            if target.startswith("plugin://"):
                call("Player.Open", {"item": {"file": target}})
            else:
                call("Addons.ExecuteAddon", {"addonid": target})
            break


if __name__ == "__main__":
    try:
        main()
    except (OSError, RuntimeError) as error:
        sys.exit(f"kodi-drm: {error}")
