#include "adblocker.h"
#include "logger.h"

#ifdef HAVE_ADBLOCK

#include <adblock.h>
#include <algorithm>
#include <atomic>
#include <chrono>
#include <filesystem>
#include <thread>
#include <vector>
#include "tools.h"

// Set once and never released: requests may use it until the end of the program.
static std::atomic<adblock_engine *> engine(nullptr);

static void loadLists(const std::string &directory) {
    auto start = std::chrono::steady_clock::now();

    std::error_code error;
    std::vector<std::string> files;
    for (std::filesystem::directory_iterator it(directory, error), end; !error && it != end; it.increment(error)) {
        if (it->path().extension() == ".txt") {
            files.push_back(it->path().string());
        }
    }
    std::sort(files.begin(), files.end());

    if (error) {
        ERROR("AdBlocker: unable to read {}: {}", directory, error.message());
        return;
    }

    if (files.empty()) {
        ERROR("AdBlocker: no filter lists (*.txt) in {}", directory);
        return;
    }

    // Each file is tested alone: one with invalid UTF-8 would make all lists unusable.
    std::string rules;
    for (const auto &file : files) {
        std::string list = readFile(file.c_str());
        adblock_engine *test = list.empty() ? nullptr : adblock_engine_new(list.data(), list.size());
        if (test == nullptr) {
            ERROR("AdBlocker: {} is empty or not valid UTF-8, ignored", file);
            continue;
        }

        INFO("AdBlocker: use {}", file);
        if (files.size() == 1) {
            engine = test;
        } else {
            adblock_engine_free(test);
            rules += list + "\n";
        }
    }

    if (engine == nullptr && !rules.empty()) {
        engine = adblock_engine_new(rules.data(), rules.size());
    }

    if (engine != nullptr) {
        INFO("AdBlocker: ready after {} ms", std::chrono::duration_cast<std::chrono::milliseconds>(
                std::chrono::steady_clock::now() - start).count());
    }
}

static const char *typeOf(CefRequest::ResourceType type) {
    switch (type) {
        case RT_SUB_FRAME:      return "subdocument";
        case RT_STYLESHEET:     return "stylesheet";
        case RT_SCRIPT:
        case RT_WORKER:
        case RT_SHARED_WORKER:
        case RT_SERVICE_WORKER: return "script";
        case RT_IMAGE:
        case RT_FAVICON:        return "image";
        case RT_FONT_RESOURCE:  return "font";
        case RT_MEDIA:          return "media";
        case RT_OBJECT:
        case RT_PLUGIN_RESOURCE: return "object";
        case RT_XHR:            return "xmlhttprequest";
        case RT_PING:           return "ping";
        case RT_CSP_REPORT:     return "csp_report";
        default:                return "other";
    }
}

void AdBlocker::Init(const std::string &directory, const std::string &staticPath) {
    std::string lists = directory;
    if (lists.empty()) {
        lists = staticPath + "/adblock";
        std::error_code error;
        if (!std::filesystem::is_directory(lists, error)) {
            INFO("AdBlocker: no filter lists, nothing is blocked");
            return;
        }
    }

    // the big lists take some time, the start shall not wait for them
    std::thread(loadLists, lists).detach();
}

bool AdBlocker::IsBlocked(CefRefPtr<CefBrowser> browser, CefRefPtr<CefRequest> request, const std::string &initiator) {
    adblock_engine *current = engine;

    // the page itself is what the user wants to see
    if (current == nullptr || request->GetResourceType() == RT_MAIN_FRAME) {
        return false;
    }

    const std::string url = request->GetURL().ToString();
    if (!startsWith(url, "http://") && !startsWith(url, "https://")) {
        return false;
    }

    // The page decides whether a request goes to a third party. The initiator is missing or
    // "null" in some cases, e.g. in a sandboxed frame.
    std::string source = initiator;
    if (!startsWith(source, "http")) {
        auto mainFrame = browser ? browser->GetMainFrame() : nullptr;
        source = mainFrame ? mainFrame->GetURL().ToString() : "";
    }

    const std::string method = request->GetMethod().ToString();
    if (!adblock_engine_check(current, url.c_str(), source.c_str(), typeOf(request->GetResourceType()), method.c_str(), nullptr)) {
        return false;
    }

    DEBUG("AdBlocker: blocked {} (page {})", url, source);
    return true;
}

#else

void AdBlocker::Init(const std::string &directory, const std::string &) {
    if (!directory.empty()) {
        ERROR("AdBlocker: cefbrowser is built without adblock-rust, the filter lists in {} are not used", directory);
    }
}

bool AdBlocker::IsBlocked(CefRefPtr<CefBrowser>, CefRefPtr<CefRequest>, const std::string &) {
    return false;
}

#endif
