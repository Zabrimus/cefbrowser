#pragma once

#include <string>
#include "cef_includes.h"

// The website of Amazon Prime Video, used with the remote control of VDR (js/primevideo.js).
// VDR can't show its videos, they have DRM: with --primecommand a command plays them instead,
// with Kodi on the same device.
namespace PrimeVideo {
    // a page of Prime Video or of Amazon, e.g. to sign in
    bool IsPage(const std::string &url);

    // the player of the page asks for a video
    bool IsPlayerRequest(const std::string &url);

    // the id of a video: ASIN, or one of the two forms of a GTI
    bool IsVideoId(const std::string &id);

    // the website supports only the browsers of a desktop
    extern const char *USER_AGENT;

    // adds the control with the keys to the page
    void AddScript(CefRefPtr<CefFrame> frame, const std::string &staticPath);

    void Play(const std::string &command, const std::string &pageUrl, const std::string &id, const std::string &title);
}

// Cancels the request
class CancelRequest : public CefResourceRequestHandler {
public:
    CefResourceRequestHandler::ReturnValue
    OnBeforeResourceLoad(CefRefPtr<CefBrowser> browser, CefRefPtr<CefFrame> frame, CefRefPtr<CefRequest> request,
                         CefRefPtr<CefCallback> callback) override {
        return RV_CANCEL;
    }

private:
    IMPLEMENT_REFCOUNTING(CancelRequest);
};
