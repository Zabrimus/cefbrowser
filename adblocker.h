#pragma once

#include <string>
#include "cef_includes.h"

// Blocks requests with the rules of filter lists (EasyList, uBlock Origin). This needs the
// library adblock-rust with its C interface (adblock.pc). It is optional: built without it,
// nothing is ever blocked. Only adblocker.cpp knows whether it exists.
namespace AdBlocker {
    // Loads all *.txt files of the directory in the background, until then nothing is blocked.
    // Without a directory, <staticPath>/adblock is used if it exists.
    void Init(const std::string &directory, const std::string &staticPath);

    // called by the IO thread
    bool IsBlocked(CefRefPtr<CefBrowser> browser, CefRefPtr<CefRequest> request, const std::string &initiator);
}
