#include <algorithm>
#include <chrono>
#include <cstring>
#include <mutex>
#include <regex>
#include <set>
#include <spawn.h>
#include <sys/wait.h>
#include <thread>
#include "cpr/cpr.h"
#include "include/base/cef_callback.h"
#include "include/wrapper/cef_closure_task.h"
#include "include/wrapper/cef_stream_resource_handler.h"
#include "drminterception.h"
#include "logger.h"
#include "tools.h"

#define DRM_PATH "/__vdrdrm__/"

extern char **environ;

using Clock = std::chrono::steady_clock;

static std::mutex drmMutex;
static std::set<std::string> clearManifests;    // a live stream loads its manifest every few seconds
static std::string lastManifest;
static Clock::time_point lastCommand;
static Clock::time_point lastReplaced;

// after this time the same video has been started again
static const auto COMMAND_INTERVAL = std::chrono::seconds(10);

// so long after the manifest the player may ask for the DRM system
static const auto ACTIVE_TIME = std::chrono::seconds(60);

// The player asks for the manifest until the application has left it. An error in the
// meantime would be shown by the application.
static const auto LEAVE_TIME = std::chrono::milliseconds(1500);

// Back, again if the first one has only closed the controls of the player
static const char *LEAVE_PLAYER = R"((function() {
    const back = () => { if (/player\//.test(location.hash)) { window.cefKeyPress('VK_BACK'); } };
    back();
    setTimeout(back, 1000);
})();)";

static std::string withoutQuery(const std::string &url) {
    return url.substr(0, url.find_first_of("?#"));
}

static std::string originOf(const std::string &url) {
    size_t host = url.find("://");
    return host == std::string::npos ? "" : url.substr(0, url.find('/', host + 3));
}

static CefRefPtr<CefResourceHandler> createResponse(CefRefPtr<CefRequest> request, const std::string &mimeType, std::string content) {
    CefRequest::HeaderMap requestHeader;
    request->GetHeaderMap(requestHeader);

    // the player may send credentials, "*" is not allowed then
    std::string origin;
    for (const auto &h : requestHeader) {
        std::string name = h.first.ToString();
        std::transform(name.begin(), name.end(), name.begin(), ::tolower);
        if (name == "origin") {
            origin = h.second.ToString();
        }
    }
    if (origin.empty()) {
        origin = originOf(request->GetReferrerURL().ToString());
    }

    // a page without referrer, it isn't the origin of the page
    if (origin == "null") {
        origin.clear();
    }

    CefResponse::HeaderMap header;
    header.insert(std::make_pair("Cache-Control", "no-store"));
    header.insert(std::make_pair("Access-Control-Allow-Origin", origin.empty() ? "*" : origin));
    if (!origin.empty()) {
        header.insert(std::make_pair("Access-Control-Allow-Credentials", "true"));
    }

    int status = content.empty() ? 404 : 200;
    if (content.empty()) {
        content = "not found";
    }

    CefRefPtr<CefStreamReader> stream = CefStreamReader::CreateForData(content.data(), content.size());
    return new CefStreamResourceHandler(status, status == 200 ? "OK" : "Not Found", mimeType, header, stream);
}

// init-<track>.m4s or chunk-<track>-<number>.m4s. There is only one chunk of each track, it is
// repeated with the time of the requested one.
static std::string freeSegment(const std::string &path, const std::string &name) {
    static const std::regex pattern("(init|chunk)-([01])(-([0-9]{1,6}))?\\.m4s");
    // duration of the chunk in the timescale of the track: 96 pictures, 180 AAC frames
    static const uint64_t duration[] = { 49152, 184320 };

    std::smatch match;
    if (!std::regex_match(name, match, pattern) || (match[1] == "chunk") != match[3].matched) {
        return "";
    }

    std::string data = readFile((path + match[1].str() + "-" + match[2].str() + ".m4s").c_str());
    if (match[1] == "init") {
        return data;
    }

    // box: size, "tfdt", version 1 and flags, 64 bit time
    size_t tfdt = data.find("tfdt");
    uint64_t number = std::stoul(match[4].str());
    if (tfdt == std::string::npos || data.size() < tfdt + 16 || data[tfdt + 4] != 1 || number == 0) {
        return "";
    }
    uint64_t time = (number - 1) * duration[match[2] == "0" ? 0 : 1];
    for (int i = 0; i < 8; ++i) {
        data[tfdt + 8 + i] = (char) (time >> (56 - 8 * i));
    }
    return data;
}

// Length of the video in seconds, empty if the manifest doesn't contain it, e.g. for a live stream.
static std::string durationOf(const std::string &manifest) {
    // no regex for the manifest, a very long element would exhaust the stack
    static const std::string name = "mediaPresentationDuration";
    static const char *space = " \t\r\n";

    size_t start = manifest.find("<MPD");
    size_t end = manifest.find('>', start);
    size_t pos = manifest.find(name, start);
    if (start == std::string::npos || end == std::string::npos || pos == std::string::npos || pos > end) {
        return "";
    }
    pos = manifest.find_first_not_of(space, pos + name.length());
    if (pos == std::string::npos || manifest[pos] != '=') {
        return "";
    }
    pos = manifest.find_first_not_of(space, pos + 1);
    if (pos == std::string::npos || (manifest[pos] != '"' && manifest[pos] != '\'')) {
        return "";
    }
    size_t close = manifest.find(manifest[pos], pos + 1);
    if (close == std::string::npos || close > end || close - pos > 64) {
        return "";
    }
    std::string text = manifest.substr(pos + 1, close - pos - 1);

    // years and months have no fixed length, only 0 is possible
    static const std::regex pattern("P(?:0+Y)?(?:0+M)?(?:([0-9]{1,6})D)?(?:T(?:([0-9]{1,9})H)?(?:([0-9]{1,9})M)?(?:([0-9]{1,9})(?:\\.[0-9]*)?S)?)?");
    std::smatch match;
    if (!std::regex_match(text, match, pattern)) {
        return "";
    }

    static const uint64_t factor[] = { 86400, 3600, 60, 1 };
    uint64_t seconds = 0;
    for (int i = 0; i < 4; ++i) {
        if (match[i + 1].matched) {
            seconds += std::stoull(match[i + 1].str()) * factor[i];
        }
    }
    return seconds == 0 ? "" : std::to_string(seconds);
}

// No shell: the parameters come from the page.
static void runCommand(const std::string &command, const std::string &pageUrl, const std::string &title, const std::string &manifestUrl, const std::string &duration) {
    std::thread([=]() {
        std::string args[] = { command, pageUrl, title, manifestUrl, duration };
        char *argv[] = { args[0].data(), args[1].data(), args[2].data(), args[3].data(), args[4].data(), nullptr };

        pid_t pid;
        int err = posix_spawn(&pid, command.c_str(), nullptr, nullptr, argv, environ);
        if (err != 0) {
            ERROR("DRM: unable to start {}: {}", command, strerror(err));
            return;
        }

        int status = 0;
        if (waitpid(pid, &status, 0) == pid && status != 0) {
            ERROR("DRM: {} failed, status {}", command, WIFEXITED(status) ? WEXITSTATUS(status) : -1);
        }
    }).detach();
}

bool DrmInterception::IsManifest(CefRefPtr<CefRequest> request) {
    if (request->GetMethod() != "GET") {
        return false;
    }

    std::string url = withoutQuery(request->GetURL().ToString());
    if (!endsWith(url, ".mpd") || !(startsWith(url, "https://") || startsWith(url, "http://"))) {
        return false;
    }

    std::lock_guard<std::mutex> lock(drmMutex);
    return clearManifests.count(url) == 0;
}

bool DrmInterception::IsInternal(const std::string &url) {
    return withoutQuery(url).find(DRM_PATH) != std::string::npos;
}

bool DrmInterception::IsJoynVideo(const std::string &pageUrl, const std::string &url) {
    std::string origin = originOf(pageUrl);
    if (!endsWith(origin, ".joyn.de") || pageUrl.find("player/") == std::string::npos) {
        return false;
    }

    // the id of the video, the command needs it
    static const std::regex id("/a_[a-z0-9]{1,40}/");
    std::string path = withoutQuery(url);
    return path.length() < 1000 && std::regex_search(path, id);
}

DrmInterception::DrmInterception(std::string staticPath, std::string command, std::string pageUrl, std::string pageTitle, bool leavePlayer)
        : staticPath(std::move(staticPath)), command(std::move(command)), pageUrl(std::move(pageUrl)), pageTitle(std::move(pageTitle)), leavePlayer(leavePlayer) {
}

CefResourceRequestHandler::ReturnValue DrmInterception::OnBeforeResourceLoad(CefRefPtr<CefBrowser> browser, CefRefPtr<CefFrame> frame, CefRefPtr<CefRequest> request, CefRefPtr<CefCallback> callback) {
    std::string url = request->GetURL().ToString();
    if (IsInternal(url)) {
        return RV_CONTINUE;
    }

    CefRequest::HeaderMap headers;
    request->GetHeaderMap(headers);

    // the download shall not block the IO thread
    CefRefPtr<DrmInterception> self(this);
    std::thread([self, url, headers, callback, browser]() {
        self->check(url, headers);
        if (!self->leave) {
            callback->Continue();
            return;
        }

        CefPostTask(TID_UI, base::BindOnce([](CefRefPtr<CefBrowser> b) {
            auto main = b ? b->GetMainFrame() : nullptr;
            if (main != nullptr) {
                main->ExecuteJavaScript(LEAVE_PLAYER, main->GetURL(), 0);
            }
        }, browser));
        std::this_thread::sleep_for(LEAVE_TIME);
        callback->Cancel();
    }).detach();

    return RV_CONTINUE_ASYNC;
}

void DrmInterception::check(const std::string &url, const CefRequest::HeaderMap &headers) {
    cpr::Header header;
    for (const auto &h : headers) {
        header[h.first.ToString()] = h.second.ToString();
    }
    header.erase("Accept-Encoding");
    header.erase("Range");

    cpr::Response response = cpr::Get(cpr::Url{url}, header, cpr::Timeout{10000}, cpr::VerifySsl{!ignoreCertificateErrors});
    if (response.error.code != cpr::ErrorCode::OK || response.status_code != 200 || response.text.find("<MPD") == std::string::npos) {
        // the player gets the error from the browser
        DEBUG("DRM: unable to check the manifest, status {}", response.status_code);
        return;
    }

    static const std::regex protection("<([A-Za-z0-9_]+:)?ContentProtection[\\s/>]");
    std::string key = withoutQuery(url);

    if (!std::regex_search(response.text, protection)) {
        std::lock_guard<std::mutex> lock(drmMutex);
        if (clearManifests.size() > 1000) {
            clearManifests.clear();
        }
        clearManifests.insert(key);
        return;
    }

    if (leavePlayer) {
        leave = true;
    } else {
        std::string free = readFile((staticPath + "/drm/video.mpd").c_str());
        if (free.empty()) {
            ERROR("DRM: {}/drm/video.mpd not found", staticPath);
            return;
        }
        size_t base = free.find("@BASE@");
        if (base != std::string::npos) {
            free.replace(base, strlen("@BASE@"), originOf(url) + DRM_PATH);
        }
        manifest = free;
    }

    bool call;
    {
        std::lock_guard<std::mutex> lock(drmMutex);
        auto now = Clock::now();
        call = key != lastManifest || now - lastCommand > COMMAND_INTERVAL;
        if (!leavePlayer) {
            lastReplaced = now;
        }
        if (call) {
            lastManifest = key;
            lastCommand = now;
        }
    }

    // the query of the manifest may contain a token, don't log it
    std::string duration = durationOf(response.text);
    INFO("DRM: {} is protected, length {}, {}{}", key, duration.empty() ? "unknown" : duration + " s", leavePlayer ? "leave the player" : "use the free video", call ? " and call " + command : "");
    if (call) {
        runCommand(command, pageUrl, pageTitle, url, duration);
    }
}

CefRefPtr<CefResourceHandler> DrmInterception::GetResourceHandler(CefRefPtr<CefBrowser> browser, CefRefPtr<CefFrame> frame, CefRefPtr<CefRequest> request) {
    std::string url = withoutQuery(request->GetURL().ToString());

    size_t path = url.find(DRM_PATH);
    if (path == std::string::npos) {
        return manifest.empty() ? nullptr : createResponse(request, "application/dash+xml", manifest);
    }

    std::string name = url.substr(path + strlen(DRM_PATH));
    if (name == "active") {
        std::lock_guard<std::mutex> lock(drmMutex);
        bool active = lastReplaced != Clock::time_point{} && Clock::now() - lastReplaced < ACTIVE_TIME;
        return createResponse(request, "text/plain", active ? "1" : "0");
    }

    return createResponse(request, "video/mp4", freeSegment(staticPath + "/drm/", name));
}
