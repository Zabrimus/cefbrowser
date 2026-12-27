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
#include "drminterception.h"
#include "logger.h"
#include "tools.h"

extern char **environ;

using Clock = std::chrono::steady_clock;

static std::mutex drmMutex;
static std::set<std::string> clearManifests;    // a live stream loads its manifest every few seconds
static std::string lastManifest;
static Clock::time_point lastCommand;

// after this time the same video has been started again
static const auto COMMAND_INTERVAL = std::chrono::seconds(10);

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

DrmInterception::DrmInterception(std::string command, std::string pageUrl, std::string pageTitle)
        : command(std::move(command)), pageUrl(std::move(pageUrl)), pageTitle(std::move(pageTitle)) {
}

CefResourceRequestHandler::ReturnValue DrmInterception::OnBeforeResourceLoad(CefRefPtr<CefBrowser> browser, CefRefPtr<CefFrame> frame, CefRefPtr<CefRequest> request, CefRefPtr<CefCallback> callback) {
    std::string url = request->GetURL().ToString();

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

    leave = true;

    bool call;
    {
        std::lock_guard<std::mutex> lock(drmMutex);
        auto now = Clock::now();
        call = key != lastManifest || now - lastCommand > COMMAND_INTERVAL;
        if (call) {
            lastManifest = key;
            lastCommand = now;
        }
    }

    // the query of the manifest may contain a token, don't log it
    std::string duration = durationOf(response.text);
    INFO("DRM: {} is protected, length {}, leave the player{}", key, duration.empty() ? "unknown" : duration + " s", call ? " and call " + command : "");
    if (call) {
        runCommand(command, pageUrl, pageTitle, url, duration);
    }
}
