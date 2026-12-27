#pragma once

#include <string>
#include "cef_includes.h"

// A video with DRM can't be shown by VDR. With --drmcommand the application gets a free
// video with a hint instead, and the command is called to open the video elsewhere,
// e.g. with Kodi on another device.
//
// With --joyncommand it is different for Joyn: the command shows the video instead of VDR on
// the same device. The application leaves its player and shows the page before it again.
//
// Checks a DASH manifest. One without DRM is loaded by the browser as usual.
class DrmInterception : public CefResourceRequestHandler {
public:
    // the manifest of a possible video with DRM?
    static bool IsManifest(CefRefPtr<CefRequest> request);

    // the free video and the state for drm.js, both below DRM_PATH of any origin
    static bool IsInternal(const std::string &url);

    // the player of Joyn loads the manifest of a video (not of a live stream)
    static bool IsJoynVideo(const std::string &pageUrl, const std::string &url);

    // leavePlayer: no free video, leave the player of the application
    DrmInterception(std::string staticPath, std::string command, std::string pageUrl, std::string pageTitle, bool leavePlayer);

    CefResourceRequestHandler::ReturnValue
    OnBeforeResourceLoad(CefRefPtr<CefBrowser> browser, CefRefPtr<CefFrame> frame, CefRefPtr<CefRequest> request,
                         CefRefPtr<CefCallback> callback) override;

    CefRefPtr<CefResourceHandler> GetResourceHandler(CefRefPtr<CefBrowser> browser, CefRefPtr<CefFrame> frame,
                                                     CefRefPtr<CefRequest> request) override;

private:
    void check(const std::string &url, const CefRequest::HeaderMap &headers);

private:
    std::string staticPath;
    std::string command;
    std::string pageUrl;
    std::string pageTitle;
    bool leavePlayer;

    // a video with DRM and leavePlayer
    bool leave = false;

    // the manifest of the free video, empty: no DRM
    std::string manifest;

    IMPLEMENT_REFCOUNTING(DrmInterception);
};
