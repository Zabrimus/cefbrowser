#pragma once

#include <string>
#include "cef_includes.h"

// The website of YouTube for TVs, https://www.youtube.com/tv. It is made for a remote control and
// its player uses Media Source Extensions: mse.js gives the segments to the transcoder.
namespace YouTube {
    // also the pages of Google for signing in
    bool IsPage(const std::string &url);

    // Renderer process, before the first script of the page: the scripts for the videos and the keys.
    // The page itself isn't changed. Its content security policy would block added <script> elements,
    // and the cookies of the account belong only into the browser.
    void AddScripts(CefRefPtr<CefV8Context> context, const std::string &staticPath);
}
