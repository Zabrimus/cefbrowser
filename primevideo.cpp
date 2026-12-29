#include <chrono>
#include <fstream>
#include <regex>
#include <sstream>
#include "include/cef_version.h"
#include "primevideo.h"
#include "drminterception.h"
#include "logger.h"
#include "tools.h"

const char *PrimeVideo::USER_AGENT = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) "
                                     "Chrome/" MAKE_STRING(CHROME_VERSION_MAJOR) ".0.0.0 Safari/537.36";

// the key may be pressed twice until the screen changes
static const auto COMMAND_INTERVAL = std::chrono::seconds(2);

// The host of an https URL, empty for all others. Not only a part of the URL: another page may have
// the name in its query.
static std::string hostOf(const std::string &url) {
    static const std::string scheme = "https://";
    if (!startsWith(url, scheme)) {
        return "";
    }
    std::string host = url.substr(scheme.length(), url.find_first_of("/?#", scheme.length()) - scheme.length());
    return host.substr(0, host.find(':'));
}

bool PrimeVideo::IsPage(const std::string &url) {
    static const std::regex hosts("(?:[a-z0-9-]+\\.)*(?:primevideo\\.com|amazon\\.(?:de|com|co\\.uk|fr|it|es|nl|pl|se|com\\.be))");
    std::string host = hostOf(url);
    return host.length() < 256 && std::regex_match(host, hosts);
}

bool PrimeVideo::IsPlayerRequest(const std::string &url) {
    return url.substr(0, url.find_first_of("?#")).find("PlaybackResources") != std::string::npos && IsPage(url);
}

bool PrimeVideo::IsVideoId(const std::string &id) {
    static const std::regex pattern("[A-Z0-9]{10}|[A-Z0-9]{26}|amzn1\\.dv\\.gti\\.[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}");
    return id.length() < 64 && std::regex_match(id, pattern);
}

void PrimeVideo::AddScript(CefRefPtr<CefFrame> frame, const std::string &staticPath) {
    std::ifstream file(staticPath + "/js/primevideo.js");
    std::stringstream script;
    script << file.rdbuf();
    if (!file || script.str().empty()) {
        ERROR("Prime Video: unable to read {}/js/primevideo.js", staticPath);
        return;
    }
    frame->ExecuteJavaScript(script.str(), "primevideo.js", 1);
}

// UI thread only
void PrimeVideo::Play(const std::string &command, const std::string &pageUrl, const std::string &id, const std::string &title) {
    static std::chrono::steady_clock::time_point last;

    if (!IsPage(pageUrl) || !IsVideoId(id)) {
        ERROR("Prime Video: unknown video");
        return;
    }
    if (command.empty()) {
        INFO("Prime Video: {} can't be played without --primecommand", id);
        return;
    }

    auto now = std::chrono::steady_clock::now();
    if (last.time_since_epoch().count() != 0 && now - last < COMMAND_INTERVAL) {
        return;
    }
    last = now;

    INFO("Prime Video: play {}, call {}", id, command);
    // the query of the page may contain data of the account
    RunVideoCommand(command, { pageUrl.substr(0, pageUrl.find_first_of("?#")), title, id });
}
