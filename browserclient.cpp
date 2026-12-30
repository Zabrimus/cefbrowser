#include <mutex>
#include <chrono>
#include <algorithm>
#include "browserclient.h"
#include "mainapp.h"
#include "keycodes.h"
#include "database.h"
#include "tools.h"
#include "moviestream.h"
#include "httpinterception.h"
#include "xhrinterception.h"
#include "jsinterception.h"
#include "trackinginterception.h"
#include "statichandler.h"
#include "mserequest.h"
#include "apprequest.h"
#include "drminterception.h"
#include "primevideo.h"
#include "youtube.h"
#include "adblocker.h"
#include "include/base/cef_callback.h"
#include "include/wrapper/cef_closure_task.h"

#define QOI_IMPLEMENTATION
#include "qoi.h"

// a new video in this time takes over the VDR player of the stopped one (V8Handler)
#define STOP_VIDEO_DELAY 5000

// The new video is requested from the transcoder. If the page is left meanwhile,
// nobody reports the result.
#define PREPARE_VIDEO_TIMEOUT 60000

#define ONPAINT_MEASURE_TIME 0


BrowserClient::BrowserClient(bool fullscreen, BrowserParameter bp) : bParam(bp) {
    LOG_CURRENT_THREAD();

    this->renderWidth = bParam.zoom_width;
    this->renderHeight = bParam.zoom_height;
    this->scaleFactor = bParam.zoom_level;
    this->processorEnabled = true;

    // create clients
    transcoderClient = new TranscoderClient(bParam.transcoderIp, bParam.transcoderPort);
    vdrClient = new VdrClient(bParam.vdrIp, bParam.vdrPort);
    osdSender = new OsdSender(vdrClient, bParam.osdqoi == QOI, bParam.measure);

    streamId = bParam.browserIp + "_" + std::to_string(bParam.browserPort);
}

BrowserClient::~BrowserClient() {
    LOG_CURRENT_THREAD();

    delete transcoderClient;
    transcoderClient = nullptr;

    // the sender uses the vdr client
    delete osdSender;
    osdSender = nullptr;

    delete vdrClient;
    vdrClient = nullptr;
}

void BrowserClient::setRenderSize(int width, int height, double scale) {
    LOG_CURRENT_THREAD();
    TRACE("BrowserClient::setRenderSize: {}, {}, scale {}", width, height, scale);

    renderWidth = width;
    renderHeight = height;
    scaleFactor = scale;
}

// The view rect is in density independent pixels, so it is the co-ordinate
// system the application sees - 1280x720 unless the application asked for more.
// GetScreenInfo then scales it up to the graphics plane, which is what OnPaint
// delivers and what the OSD is painted from.
void BrowserClient::GetViewRect(CefRefPtr<CefBrowser> browser, CefRect &rect) {
    LOG_CURRENT_THREAD();

    rect = CefRect(0, 0, (int)(renderWidth / scaleFactor), (int)(renderHeight / scaleFactor));
}

// HbbTV 2.0.4 table A.5: a 1280x720 co-ordinate system on a 1920x1080 graphics
// plane has to report devicePixelRatio 1.5, so that applications pick the
// matching entry out of an img srcset instead of the 1x one.
bool BrowserClient::GetScreenInfo(CefRefPtr<CefBrowser> browser, CefScreenInfo &screen_info) {
    LOG_CURRENT_THREAD();

    CefRect view;
    GetViewRect(browser, view);

    screen_info.device_scale_factor = (float)scaleFactor;
    screen_info.rect = view;
    screen_info.available_rect = view;

    return true;
}

void BrowserClient::OnPaint(CefRefPtr<CefBrowser> browser, PaintElementType type, const RectList &dirtyRects, const void *buffer, int width, int height) {
    LOG_CURRENT_THREAD();

    if (width > renderWidth || height > renderHeight) {
        CRITICAL("BrowserClient::OnPaint, width {}, height {} are too large. Ignore this request.");
        return;
    }

    std::vector<CefRect> rects;
    if (bParam.use_dirty_recs) {
        rects.assign(dirtyRects.begin(), dirtyRects.end());
    } else {
        rects.emplace_back(0, 0, width, height);
    }

#if ONPAINT_MEASURE_TIME == 1
    auto begin = std::chrono::high_resolution_clock::now();
#endif

    // only copy the changed regions, the OSD is sent in its own thread
    osdSender->Paint(buffer, width, height, rects);

#if ONPAINT_MEASURE_TIME == 1
    auto end = std::chrono::high_resolution_clock::now();
    std::cout << "OnPaint Duration: " << std::chrono::duration_cast<std::chrono::milliseconds>(end - begin).count()
                      << "ms" << std::endl;
#endif

}

void BrowserClient::OnAfterCreated(CefRefPtr<CefBrowser> browser) {
    LOG_CURRENT_THREAD();
    TRACE("BrowserClient::OnAfterCreated");

    CefRefPtr<DevToolsMessageObserver> devToolsObserver = new DevToolsMessageObserver();
    registration = browser->GetHost()->AddDevToolsMessageObserver(devToolsObserver);
}

bool BrowserClient::OnBeforePopup(CefRefPtr<CefBrowser> browser, CefRefPtr<CefFrame> frame, int popup_id, const CefString& target_url,
                                  const CefString& target_frame_name, CefLifeSpanHandler::WindowOpenDisposition target_disposition, bool user_gesture,
                                  const CefPopupFeatures& popupFeatures, CefWindowInfo& windowInfo, CefRefPtr<CefClient>& client,
                                  CefBrowserSettings& settings, CefRefPtr<CefDictionaryValue>& extra_info, bool* no_javascript_access) {
    // there is only one window, a link of Prime Video for a new one replaces the page
    if (!PrimeVideo::IsPage(browser->GetMainFrame()->GetURL().ToString())) {
        return false;
    }
    std::string url = target_url.ToString();
    if (user_gesture && startsWith(url, "https://")) {
        loadUrl(browser, url);
    }
    return true;
}

// window.close() of a page must not close the only browser, nothing creates a new one.
// HbbTV pages never get here, the polyfill ends the application instead.
bool BrowserClient::DoClose(CefRefPtr<CefBrowser> browser) {
    LOG_CURRENT_THREAD();

    CefRefPtr<CefBrowser> current = getCurrentBrowser();
    if (!current || !browser->IsSame(current)) {
        // cefbrowser is being stopped
        return false;
    }

    // YouTube does this with Back on its first page: return to the list of the applications
    std::string url = BLANK_PAGE;
    if (browser->GetMainFrame() && YouTube::IsPage(browser->GetMainFrame()->GetURL().ToString())) {
        url = "http://" + bParam.browserIp + ":" + std::to_string(bParam.browserPort) + "/application/main/main.html";
    }

    INFO("The page wants to close the browser, load {} instead", url);
    CefPostTask(TID_UI, base::BindOnce(&BrowserClient::loadUrl, CefRefPtr<BrowserClient>(this), browser, url));
    return true;
}

void BrowserClient::OnBeforeClose(CefRefPtr<CefBrowser> browser) {
    LOG_CURRENT_THREAD();
    TRACE("BrowserClient::OnBeforeClose");

    CefRefPtr<CefBrowser> current = getCurrentBrowser();
    if (current && browser->IsSame(current)) {
        setCurrentBrowser(nullptr);
    }
}

bool BrowserClient::OnProcessMessageReceived(CefRefPtr<CefBrowser> browser, CefRefPtr<CefFrame> frame, CefProcessId source_process, CefRefPtr<CefProcessMessage> message) {
    LOG_CURRENT_THREAD();
    TRACE("BrowserClient::OnProcessMessageReceived {}", message->GetName().ToString());

    if (message->GetName().ToString() == "RedButton") {
        if (message->GetArgumentList()->GetSize() == 1) {
            std::string channelId = message->GetArgumentList()->GetString(0).ToString();
            DEBUG("BrowserClient::OnProcessMessageReceived: RedButton {}", channelId);

            std::string url = database->getRedButtonUrl(channelId);
            std::string channel = database->getChannel(channelId);

            std::ofstream _dynamic;
            _dynamic.open (bParam.static_path + "/js/_dynamic.js", std::ios_base::trunc);
            _dynamic << "window.HBBTV_POLYFILL_NS = window.HBBTV_POLYFILL_NS || {}; window.HBBTV_POLYFILL_NS.currentChannel = " << channel << std::endl;
            _dynamic.close();

            loadUrl(browser, url);
            return true;
        } else {
            ERROR("BrowserClient::OnProcessMessageReceived: RedButton without channelId");
        }
    } else if (message->GetName().ToString() == "KeySet") {
        if (message->GetArgumentList()->GetSize() == 1) {
            currentKeySet = std::atoi(message->GetArgumentList()->GetString(0).ToString().c_str());
            DEBUG("BrowserClient::OnProcessMessageReceived: KeySet 0x{:x}", currentKeySet.load());
        }
        return true;
    } else if (message->GetName().ToString() == "DestroyApp") {
        // A TV starts the autostart application of the channel again, unless
        // the autostart application destroys itself.
        std::string channelId;
        if (message->GetArgumentList()->GetSize() == 1) {
            channelId = message->GetArgumentList()->GetString(0).ToString();
        }

        // An application starts another one with createApplication() and then destroys
        // itself. The new application replaces it, nothing more to do: the blank page or
        // the autostart application would replace the new one instead.
        if (std::chrono::steady_clock::now() - appStarted < std::chrono::seconds(3)) {
            DEBUG("BrowserClient::OnProcessMessageReceived: DestroyApp after starting an application -> ignored");
            return true;
        }

        std::string url = channelId.empty() ? "" : database->getRedButtonUrl(channelId);
        std::string current = browser->GetMainFrame() ? browser->GetMainFrame()->GetURL().ToString() : "";

        if (url.empty() || current.rfind(url, 0) == 0) {
            DEBUG("BrowserClient::OnProcessMessageReceived: DestroyApp -> blank page");
            loadUrl(browser, BLANK_PAGE);
        } else {
            DEBUG("BrowserClient::OnProcessMessageReceived: DestroyApp -> autostart application {}", url);

            std::string channel = database->getChannel(channelId);
            std::ofstream _dynamic;
            _dynamic.open (bParam.static_path + "/js/_dynamic.js", std::ios_base::trunc);
            _dynamic << "window.HBBTV_POLYFILL_NS = window.HBBTV_POLYFILL_NS || {}; window.HBBTV_POLYFILL_NS.currentChannel = " << channel << std::endl;
            _dynamic.close();

            loadUrl(browser, url);
        }
        return true;
    } else if (message->GetName().ToString() == "LoadUrl") {
        if (message->GetArgumentList()->GetSize() == 1) {
            std::string url = message->GetArgumentList()->GetString(0).ToString();
            DEBUG("BrowserClient::OnProcessMessageReceived: LoadUrl {}", url);

            appStarted = std::chrono::steady_clock::now();
            loadUrl(browser, url);
            return true;
        } else {
            ERROR("BrowserClient::OnProcessMessageReceived: LoadUrl without an URL");
        }
    }  else if (message->GetName().ToString() == "StartApp") {
        if (message->GetArgumentList()->GetSize() == 3) {
            const auto channelId = message->GetArgumentList()->GetString(0).ToString();
            const auto appId = message->GetArgumentList()->GetString(1).ToString();
            const auto args = message->GetArgumentList()->GetString(2).ToString();

            DEBUG("BrowserClient::OnProcessMessageReceived: StartApp {}, {}, {}", channelId, appId, args);

            // get AppUrl
            std::string url = database->getAppUrl(channelId, appId);
            if (url.empty()) {
                INFO("Application with appId {} for channelId {} not found -> ignore request", appId, channelId);
                return false;
            }

            if (!args.empty()) {
                url += args;
            }

            appStarted = std::chrono::steady_clock::now();
            loadUrl(browser, url);
            return true;
        } else {
            ERROR("BrowserClient::OnProcessMessageReceived: StartApp without channelId or appId");
        }
    } else if (message->GetName().ToString() == "PlayPrime") {
        auto args = message->GetArgumentList();
        if (args->GetSize() == 2 && frame != nullptr && frame->IsMain()) {
            PrimeVideo::Play(bParam.prime_command, frame->GetURL().ToString(), args->GetString(0).ToString(), args->GetString(1).ToString());
        }
        return true;
    } else if (message->GetName().ToString() == "VideoStopped") {
        // the page has stopped the transcoder
        videoRunning = false;
        stopTranscoder = false;
        scheduleStopVdrVideo(STOP_VIDEO_DELAY);
        return true;
    } else if (message->GetName().ToString() == "VideoPrepare") {
        if (stopPending) {
            scheduleStopVdrVideo(PREPARE_VIDEO_TIMEOUT);
        }
        return true;
    } else if (message->GetName().ToString() == "VideoFailed") {
        if (stopPending) {
            scheduleStopVdrVideo(STOP_VIDEO_DELAY);
        }
        return true;
    } else if (message->GetName().ToString() == "VideoStarted") {
        cancelStopVdrVideo();
        videoRunning = true;
        return true;
    } else if (message->GetName().ToString() == "NewPage") {
        videoPageLeft();
        return true;
    } else if (message->GetName().ToString() == "SetDirtyOSD") {
        browser->GetHost()->Invalidate(PET_VIEW);
    }

    return false;
}

// The page may be left while the time runs, and its renderer process ends with it.
// So the browser process waits.
void BrowserClient::scheduleStopVdrVideo(int delayMs) {
    stopPending = true;
    CefPostDelayedTask(TID_UI, base::BindOnce(&BrowserClient::stopVdrVideo, CefRefPtr<BrowserClient>(this), ++stopGeneration), delayMs);
}

void BrowserClient::stopVdrVideo(uint64_t generation) {
    if (!stopPending || generation != stopGeneration) {
        return;
    }

    DEBUG("BrowserClient::stopVdrVideo");
    stopPending = false;

    if (stopTranscoder) {
        stopTranscoder = false;
        std::string reason = "the page has been left";
        transcoderClient->Stop(streamId, reason);
    }

    vdrClient->StopVideo();
}

void BrowserClient::cancelStopVdrVideo() {
    stopPending = false;
    stopTranscoder = false;
    ++stopGeneration;
}

// The new page may start a video at once, and the transcoder replaces the stream then.
// Stopping it here could hit the new one, so it is stopped together with the VDR player.
void BrowserClient::videoPageLeft() {
    if (!videoRunning) {
        return;
    }

    DEBUG("BrowserClient::videoPageLeft: the video is still running");
    videoRunning = false;
    stopTranscoder = true;
    scheduleStopVdrVideo(STOP_VIDEO_DELAY);
}

void BrowserClient::loadUrl(CefRefPtr<CefBrowser> browser, const std::string& url) {
    // Before loading a new url stop video (in VDR and transcoder) and set fullscreen

    // TODO:
    //  Bei manchen Seiten (z.B. ARD/Tagesschau) ist bei einem Wechsel des Videos innerhalb Seite kein StopVideo/Videofullscreen nötig.
    //  Es reicht, den Transcoder zu stoppen, obwohl selbst das muss nicht sein - denke ich - da der Transcoder das selbst managed.

    cancelStopVdrVideo();
    videoRunning = false;
    vdrClient->StopVideo();

    std::string reason = "BrowserClient::loadUrl";
    transcoderClient->Stop(streamId, reason);

    // the new page starts with the default keyset
    currentKeySet = KEYSET_DEFAULT;

    // before the request, OnBeforeBrowse is too late for it
    userAgentForPage(browser, url);

    // load url
    browser->GetMainFrame()->LoadURL(url);
}

CefRefPtr<CefResourceRequestHandler> BrowserClient::GetResourceRequestHandler(CefRefPtr<CefBrowser> browser, CefRefPtr<CefFrame> frame,
                                                CefRefPtr<CefRequest> request,
                                                bool is_navigation,
                                                bool is_download,
                                                const CefString &request_initiator,
                                                bool &disable_default_handling)
{
    LOG_CURRENT_THREAD();

    static std::string browserUrl = std::string("http://") + bParam.browserIp + std::string(":") + std::to_string(bParam.browserPort);

    std::string url = request->GetURL().ToString();

    /* MSE segments of the page, never sent to the server */
    if (MseRequest::IsMseRequest(url)) {
        return new MseRequest(bParam);
    }

    /* createApplication() asks for an application of the AIT, never sent to the server */
    if (AppRequest::IsAppRequest(url)) {
        return new AppRequest();
    }

    /* videos with DRM of Joyn, they are played by another player instead of VDR */
    if (!bParam.joyn_command.empty() && !is_navigation && DrmInterception::IsManifest(request)) {
        auto mainFrame = browser ? browser->GetMainFrame() : nullptr;
        std::string page = mainFrame ? mainFrame->GetURL().ToString() : "";
        if (DrmInterception::IsJoynVideo(page, url)) {
            return new DrmInterception(bParam.joyn_command, page, CurrentPageTitle());
        }
    }

    bool blockThis = TrackingInterception::IsTracker(url);

    if (logger->isTraceEnabled() && !blockThis) {
        TRACE("Request URL: {}", url);
    }

    // Prime Video: nothing to change, and the cookies of the account belong only into the browser
    bool mainNavigation = request->GetResourceType() == RT_MAIN_FRAME;
    auto mainFrame = browser && !mainNavigation ? browser->GetMainFrame() : nullptr;
    if (PrimeVideo::IsPage(mainNavigation ? url : mainFrame ? mainFrame->GetURL().ToString() : request_initiator.ToString())) {
        // the player of the page can't show anything, neither a video nor a preview
        if (PrimeVideo::IsPlayerRequest(url)) {
            DEBUG("Prime Video: the player of the page asks for a video -> cancel");
            return new CancelRequest();
        }
        return nullptr;
    }

    // YouTube: the same, only the transparent video of mse.js is delivered here
    if (YouTube::IsPage(mainNavigation ? url : mainFrame ? mainFrame->GetURL().ToString() : "") && !startsWith(url, "http://localhost/movie/")) {
        return nullptr;
    }

    if (url.find("amazon.de") != std::string::npos) {
        return nullptr;
    }

    /* filter lists, but not for the own files of the browser */
    if (!startsWith(url, "http://localhost/") && !startsWith(url, browserUrl) &&
        AdBlocker::IsBlocked(browser, request, request_initiator.ToString())) {
        return new CancelRequest();
    }

    // let cef handle the whole URL loading. For HbbTV pages, this does not makes sense.
    if (!processorEnabled) {
        return nullptr;
    }

    /* */
    if (logger->isTraceEnabled() && !blockThis) {
        switch(request->GetResourceType()) {
            case RT_MAIN_FRAME:
                TRACE("GetResourceRequestHandler: RT_MAIN_FRAME, Method: {}", request->GetMethod().ToString());
                break;
            case RT_SUB_FRAME:
                TRACE("GetResourceRequestHandler: RT_SUB_FRAME, Method: {}", request->GetMethod().ToString());
                break;
            case RT_STYLESHEET:
                TRACE("GetResourceRequestHandler: RT_STYLESHEET, Method: {}", request->GetMethod().ToString());
                break;
            case RT_SCRIPT:
                TRACE("GetResourceRequestHandler: RT_SCRIPT, Method: {}", request->GetMethod().ToString());
                break;
            case RT_IMAGE:
                TRACE("GetResourceRequestHandler: RT_IMAGE, Method: {}", request->GetMethod().ToString());
                break;
            case RT_FONT_RESOURCE:
                TRACE("GetResourceRequestHandler: RT_FONT_RESOURCE, Method: {}", request->GetMethod().ToString());
                break;
            case RT_SUB_RESOURCE:
                TRACE("GetResourceRequestHandler: RT_SUB_RESOURCE, Method: {}", request->GetMethod().ToString());
                break;
            case RT_OBJECT:
                TRACE("GetResourceRequestHandler: RT_OBJECT, Method: {}", request->GetMethod().ToString());
                break;
            case RT_MEDIA:
                TRACE("GetResourceRequestHandler: RT_MEDIA: {}, Method: {}", request->GetURL().ToString(), request->GetMethod().ToString());
                break;
            case RT_WORKER:
                TRACE("GetResourceRequestHandler: RT_WORKER, Method: {}", request->GetMethod().ToString());
                break;
            case RT_SHARED_WORKER:
                TRACE("GetResourceRequestHandler: RT_SHARED_WORKER, Method: {}", request->GetMethod().ToString());
                break;
            case RT_PREFETCH:
                TRACE("GetResourceRequestHandler: RT_PREFETCH, Method: {}", request->GetMethod().ToString());
                break;
            case RT_FAVICON:
                TRACE("GetResourceRequestHandler: RT_FAVICON, Method: {}", request->GetMethod().ToString());
                break;
            case RT_XHR:
                TRACE("GetResourceRequestHandler: RT_XHR, Method: {}", request->GetMethod().ToString());
                break;
            case RT_PING:
                TRACE("GetResourceRequestHandler: RT_PING, Method: {}", request->GetMethod().ToString());
                break;
            case RT_SERVICE_WORKER:
                TRACE("GetResourceRequestHandler: RT_SERVICE_WORKER, Method: {}", request->GetMethod().ToString());
                break;
            case RT_CSP_REPORT:
                TRACE("GetResourceRequestHandler: RT_CSP_REPORT, Method: {}", request->GetMethod().ToString());
                break;
            case RT_PLUGIN_RESOURCE:
                TRACE("GetResourceRequestHandler: RT_PLUGIN_RESOURCE, Method: {}", request->GetMethod().ToString());
                break;
            case RT_NAVIGATION_PRELOAD_MAIN_FRAME:
                TRACE("GetResourceRequestHandler: RT_NAVIGATION_PRELOAD_MAIN_FRAME, Method: {}", request->GetMethod().ToString());
                break;
            case RT_NAVIGATION_PRELOAD_SUB_FRAME:
                TRACE("GetResourceRequestHandler: RT_NAVIGATION_PRELOAD_SUB_FRAME, Method: {}", request->GetMethod().ToString());
                break;
            default:
                // e.g. RT_NUM_VALUES, which is no type and only available in newer versions of CEF
                break;
        }
    }

    /* Tracking */
    if (blockThis || url == BLANK_PAGE) {
        return new TrackingInterception(request->GetResourceType());
    }

    /* internal video loading */
    if (url.find("http://localhost/movie/") != std::string::npos) {
        return new MovieStream(transcoderClient);
    }

    /* static content */
    if (url.find(browserUrl) != std::string::npos) {
        return new StaticHandler(bParam.static_path, url.substr(browserUrl.length(), url.length()-browserUrl.length()));
    }

    /* Special handling for some requests. xhook replacement */
    if ((request->GetResourceType()) == RT_XHR &&
        ((url.find("-hbbtv.zdf.de/al/cms/content/") != std::string::npos) ||
         (url.find("hbbtv.zdf.de/zdfm3/dyn/get.php") != std::string::npos) ||
         (url.find("-hbbtv.zdf.de/ds/configuration") != std::string::npos) ||
         (url.find("hbbtv.zdf.de/al/video-pages") != std::string::npos) ||
         (url.find("tv.ardmediathek.de/dyn/get?id=video") != std::string::npos) ||
         ((url.find("new-hbbtv.zdf.de/al/video-pages/by-canonical") != std::string::npos) && (url.find("livestreams=true") != std::string::npos))
        )) {
        return new XhrInterception(pool);
    }

    if (url.find("http://localhost/") != std::string::npos) {
        int length = strlen("http://localhost");
        return new StaticHandler(bParam.static_path, url.substr(length, url.length()-length));
    }

    // Javascript interception
    if ((request->GetResourceType()) == RT_SCRIPT && browserOptions.zdfQuirks &&
        (url.find("new-hbbtv.zdf.de/static/js/main.") != std::string::npos)) {
        return new JSInterception(pool);
    }

    /* Main Frame */
    if (is_navigation && request->GetResourceType() == RT_MAIN_FRAME) {
        return new HttpInterception(bParam.static_path, blockThis, pool);
    }

    /* a server which redirects https to http, although Chromium allows only https */
    if (HttpOnlyInterception::IsHttpOnly(url)) {
        return new HttpOnlyInterception();
    }

    TRACE("No special handler for request URL: {}", url);

    return nullptr;
}


bool BrowserClient::OnBeforeBrowse(CefRefPtr<CefBrowser> browser, CefRefPtr<CefFrame> frame, CefRefPtr<CefRequest> request, bool user_gesture, bool is_redirect) {
    DEBUG("BrowserClient::OnBeforeBrowse: Url: {}, Redirect: {}, UserGesture: {}", request->GetURL().ToString(), is_redirect, user_gesture);

    if (request->GetURL().ToString().find("p7s1video.net/") != std::string::npos) {
        DEBUG("Found external video domain. Cancel the request. Request will be handled later.");
        return true;
    }

    if (frame->IsMain()) {
        userAgentForPage(browser, request->GetURL().ToString());
    }

    return false;
}

void BrowserClient::OnLoadStart(CefRefPtr<CefBrowser> browser, CefRefPtr<CefFrame> frame, TransitionType transition_type) {
    if (frame->IsMain() && PrimeVideo::IsPage(frame->GetURL().ToString())) {
        PrimeVideo::AddScript(frame, bParam.static_path);
    }
}

void BrowserClient::OnRenderProcessTerminated(CefRefPtr<CefBrowser> browser, TerminationStatus status, int error_code, const CefString& error_string) {
    CRITICAL("[Crash] Render process terminated, errorcode: {}, error message: {}", error_code, error_string.ToString());
    videoPageLeft();
}

static std::mutex pageTitleMutex;
static std::string pageTitle;

std::string CurrentPageTitle() {
    std::lock_guard<std::mutex> lock(pageTitleMutex);
    return pageTitle;
}

void BrowserClient::OnTitleChange(CefRefPtr<CefBrowser> browser, const CefString &title) {
    DEBUG("Page title: {}", title.ToString());

    std::lock_guard<std::mutex> lock(pageTitleMutex);
    pageTitle = title.ToString();
}

void BrowserClient::OnStatusMessage(CefRefPtr<CefBrowser> browser, const CefString &value) {
    TRACE("[JS] StatusMessage: {}", value.ToString());
}

bool BrowserClient::OnConsoleMessage(CefRefPtr<CefBrowser> browser, cef_log_severity_t level, const CefString &message, const CefString &source, int line) {
    if (!logger->isTraceEnabled()) {
        return false;
    }

    std::string log_message;

    switch(level) {
        case LOGSEVERITY_DEFAULT:
            log_message = "[Default] ";
            break;
        case LOGSEVERITY_VERBOSE:
            log_message = "[Verbose] ";
            break;
        case LOGSEVERITY_INFO:
            log_message = "[Info] ";
            break;
        case LOGSEVERITY_WARNING:
            log_message = "[Warning] ";
            break;
        case LOGSEVERITY_ERROR:
            log_message = "[Error] ";
            break;
        case LOGSEVERITY_FATAL:
            log_message = "[Fatal] ";
            break;
        case LOGSEVERITY_DISABLE:
            log_message = "[Disabled] ";
            break;
    }

    log_message += message.ToString() + " <" + source.ToString() + ", " + std::to_string(line) + ">";

    JSTRACE("[JS] {}", log_message);

    return false;
}

// CefFrameHandler
void BrowserClient::OnFrameCreated(CefRefPtr<CefBrowser> browser, CefRefPtr<CefFrame> frame) {
    TRACE("BrowserClient::OnFrameCreated");
}

void BrowserClient::OnFrameAttached(CefRefPtr<CefBrowser> browser, CefRefPtr<CefFrame> frame, bool reattached) {
    TRACE("BrowserClient::OnFrameAttached");
}

void BrowserClient::OnFrameDetached(CefRefPtr<CefBrowser> browser, CefRefPtr<CefFrame> frame) {
    TRACE("BrowserClient::OnFrameDetached");
}

void BrowserClient::OnMainFrameChanged(CefRefPtr<CefBrowser> browser, CefRefPtr<CefFrame> old_frame, CefRefPtr<CefFrame> new_frame) {
    TRACE("BrowserClient::OnMainFrameChanged, old_frame {}", old_frame != nullptr ? "present" : "isNull");
}

void BrowserClient::ChangeUserAgent(CefRefPtr<CefBrowser> browser, std::string agent) {
    userAgent = agent;
    primeUserAgent = false;
    setUserAgent(browser, agent, "");
}

void BrowserClient::userAgentForPage(CefRefPtr<CefBrowser> browser, const std::string& url) {
    bool prime = PrimeVideo::IsPage(url);
    if (prime == primeUserAgent) {
        return;
    }

    primeUserAgent = prime;
    if (prime) {
        setUserAgent(browser, PrimeVideo::USER_AGENT, "de-DE,de");
    } else {
        // empty: the one of the settings
        setUserAgent(browser, userAgent, "");
    }
}

void BrowserClient::setUserAgent(CefRefPtr<CefBrowser> browser, const std::string& agent, const std::string& language) {
    DEBUG("Change User Agent to {}", agent);

    CefRefPtr<CefDictionaryValue> params = CefDictionaryValue::Create();
    params->SetString("userAgent", agent);
    if (!language.empty()) {
        params->SetString("acceptLanguage", language);
    }

    int status = browser->GetHost()->ExecuteDevToolsMethod(0, "Network.setUserAgentOverride", params);
    DEBUG("Status: {}", status);
}

void BrowserClient::enableProcessing(bool processUrl) {
    processorEnabled = processUrl;
}

bool DevToolsMessageObserver::OnDevToolsMessage(CefRefPtr<CefBrowser> browser, const void* message, size_t message_size) {
    std::string m;
    m.assign((const char*)message, message_size);

    DEBUG("DevToolsMessageObserver::OnDevToolsMessage: message {}", m);

    return false;
}

void DevToolsMessageObserver::OnDevToolsMethodResult(CefRefPtr<CefBrowser> browser, int message_id, bool success, const void* result, size_t result_size) {
    std::string m;
    m.assign((const char*)result, result_size);

    DEBUG("DevToolsMessageObserver::OnDevToolsMethodResult: id {}, success {}, message {}", message_id, success, m);
}

void DevToolsMessageObserver::OnDevToolsEvent(CefRefPtr<CefBrowser> browser, const CefString& method, const void* params, size_t params_size) {
    DEBUG("DevToolsMessageObserver::OnDevToolsEvent: method {}", method.ToString());
}

void DevToolsMessageObserver::OnDevToolsAgentAttached(CefRefPtr<CefBrowser> browser) {
    DEBUG("DevToolsMessageObserver::OnDevToolsAgentAttached");
}

void DevToolsMessageObserver::OnDevToolsAgentDetached(CefRefPtr<CefBrowser> browser) {
    DEBUG("DevToolsMessageObserver::OnDevToolsAgentDetached");
}
