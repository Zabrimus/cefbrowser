#pragma once

#include <string>
#include <vector>
#include "cef_includes.h"

// Starts a command which shows a video instead of VDR. Doesn't wait for its end.
void RunVideoCommand(const std::string &command, const std::vector<std::string> &parameter);

// VDR can't show a video with DRM. With --joyncommand a command shows the ones of Joyn instead,
// with Kodi on the same device. The application leaves its player and shows the page before it
// again.
//
// Checks a DASH manifest. One without DRM is loaded by the browser as usual.
class DrmInterception : public CefResourceRequestHandler {
public:
    // the manifest of a possible video with DRM?
    static bool IsManifest(CefRefPtr<CefRequest> request);

    // the player of Joyn loads the manifest of a video (not of a live stream)
    static bool IsJoynVideo(const std::string &pageUrl, const std::string &url);

    DrmInterception(std::string command, std::string pageUrl, std::string pageTitle);

    CefResourceRequestHandler::ReturnValue
    OnBeforeResourceLoad(CefRefPtr<CefBrowser> browser, CefRefPtr<CefFrame> frame, CefRefPtr<CefRequest> request,
                         CefRefPtr<CefCallback> callback) override;

private:
    void check(const std::string &url, const CefRequest::HeaderMap &headers);

private:
    std::string command;
    std::string pageUrl;
    std::string pageTitle;

    // a video with DRM
    bool leave = false;

    IMPLEMENT_REFCOUNTING(DrmInterception);
};
