#include "youtube.h"
#include "logger.h"
#include "tools.h"

bool YouTube::IsPage(const std::string &url) {
    static const std::string page = "https://www.youtube.com/tv";
    // signing in with the remote control leads to the pages of Google
    if (startsWith(url, "https://accounts.google.com/")) {
        return true;
    }
    // not another page which only starts with the same characters
    return startsWith(url, page) && (url.length() == page.length() || std::string("/?#").find(url[page.length()]) != std::string::npos);
}

void YouTube::AddScripts(CefRefPtr<CefV8Context> context, const std::string &staticPath) {
    // The same order as in the HbbTV pages, see PageModifier. What is only for HbbTV is missing.
    static const char *scripts[] = { "mutation-summary.js", "init.js", "keyhandler.js", "html5video.js", "mse.js",
                                     "video_quirks.js", "avcomponents.js", "videoobserver.js", "youtube.js",
                                     "ytad.js" };

    CefRefPtr<CefV8Value> result;
    CefRefPtr<CefV8Exception> exception;
    for (const std::string name : scripts) {
        std::string source = readFile((staticPath + "/js/" + name).c_str());
        if (source.empty()) {
            ERROR("YouTube: unable to read {}/js/{}", staticPath, name);
        } else if (!context->Eval(source, name, 1, result, exception)) {
            ERROR("YouTube: {}, line {}: {}", name, exception ? exception->GetLineNumber() : 0,
                  exception ? exception->GetMessage().ToString() : "");
        }
    }
}
