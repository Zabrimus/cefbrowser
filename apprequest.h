#pragma once

#include <string>
#include "cef_includes.h"

// createApplication() has to tell at once, if an application of the AIT exists. Only the
// browser process knows the applications, the page asks with a synchronous request to its
// own origin (no CORS, no mixed content), the request never leaves the browser:
//   GET <origin>/__vdrapp__/<channel id>/<application id>
// The answer is 200, or 404 if the channel doesn't have this application.
class AppRequest : public CefResourceRequestHandler,
                   public CefResourceHandler {
public:
    AppRequest() = default;

    static bool IsAppRequest(const std::string &url);

    // CefResourceRequestHandler
    CefRefPtr<CefResourceHandler> GetResourceHandler(CefRefPtr<CefBrowser> browser, CefRefPtr<CefFrame> frame,
                                                     CefRefPtr<CefRequest> request) override {
        return this;
    }

    // CefResourceHandler
    bool Open(CefRefPtr<CefRequest> request, bool &handle_request, CefRefPtr<CefCallback> callback) override;
    bool Read(void *data_out, int bytes_to_read, int &bytes_read, CefRefPtr<CefResourceReadCallback> callback) override;
    void GetResponseHeaders(CefRefPtr<CefResponse> response, int64_t &response_length, CefString &redirectUrl) override;
    void Cancel() override {}

private:
    bool found = false;

private:
    IMPLEMENT_REFCOUNTING(AppRequest);
};
