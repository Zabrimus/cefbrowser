#include <cstring>
#include "apprequest.h"
#include "database.h"
#include "logger.h"

#define APP_PATH "/__vdrapp__/"

bool AppRequest::IsAppRequest(const std::string &url) {
    return url.find(APP_PATH) != std::string::npos;
}

bool AppRequest::Open(CefRefPtr<CefRequest> request, bool &handle_request, CefRefPtr<CefCallback> callback) {
    std::string url = request->GetURL().ToString();
    std::string path = url.substr(url.find(APP_PATH) + strlen(APP_PATH));

    auto slash = path.find('/');
    if (slash != std::string::npos) {
        std::string channelId = path.substr(0, slash);
        std::string appId = path.substr(slash + 1);

        found = !database->getAppUrl(channelId, appId).empty();
        DEBUG("AppRequest: application {} of channel {} {}", appId, channelId, found ? "found" : "not found");
    }

    handle_request = true;
    return true;
}

bool AppRequest::Read(void *data_out, int bytes_to_read, int &bytes_read, CefRefPtr<CefResourceReadCallback> callback) {
    bytes_read = 0;
    return false;
}

void AppRequest::GetResponseHeaders(CefRefPtr<CefResponse> response, int64_t &response_length, CefString &redirectUrl) {
    response->SetStatus(found ? 200 : 404);
    response->SetStatusText(found ? "OK" : "Not Found");
    response->SetMimeType("text/plain");

    CefResponse::HeaderMap header;
    header.insert(std::make_pair("Cache-Control", "no-store"));
    response->SetHeaderMap(header);

    response_length = 0;
}
