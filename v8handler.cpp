#include <chrono>
#include <atomic>

#include "v8handler.h"
#include "logger.h"
#include "browserclient.h"

std::string videoInfo;
std::string oldVideoInfo;

// the current video is a MSE stream
std::atomic<bool> videoMse(false);

// A stopped video keeps the VDR player for 5 seconds. A new video in this time
// resets the player instead of starting a new one (no flicker between two videos).
// The browser process waits and stops the player (BrowserClient): this process may
// end before, with the page. Take the player over only as long as it is certainly there.
static const auto TAKE_OVER_TIME = std::chrono::milliseconds(4500);
static bool stopPending = false;        // render thread only
static std::chrono::steady_clock::time_point stopTime;

// The next video of a new page never takes over the player of the old page.
// The browser process stops a video which the old page has left running. The message
// comes from here, because it has to arrive before those of the videos of the new page.
void V8Handler::NewPage(CefRefPtr<CefFrame> frame) {
    stopPending = false;
    frame->SendProcessMessage(PID_BROWSER, CefProcessMessage::Create("NewPage"));
}

// Before the requests to the transcoder, they may take a while. The stop must not
// come in between. Returns true if the video takes over the player of the stopped one.
bool V8Handler::prepareVideo() {
    bool takeOver = stopPending && std::chrono::steady_clock::now() - stopTime < TAKE_OVER_TIME;
    stopPending = false;

    sendMessageToProcess("VideoPrepare");
    return takeOver;
}

// no new video, the player of the stopped one has still to be stopped
void V8Handler::videoFailed() {
    sendMessageToProcess("VideoFailed");
}

void V8Handler::startVdrVideo(bool mse, bool playerReset) {
    if (playerReset) {
        vdrClient->ResetVideo(videoInfo, mse);
    } else {
        vdrClient->StartVideo(videoInfo, mse);
    }

    sendMessageToProcess("VideoStarted");
}

V8Handler::V8Handler(BrowserParameter bParam) : bParam(bParam)
{
    DEBUG("Create new V8Handler");
    transcoderClient = new TranscoderClient(bParam.transcoderIp, bParam.transcoderPort);
    vdrClient = new VdrClient(bParam.vdrIp, bParam.vdrPort);

    isVideoPaused = false;
}

V8Handler::~V8Handler() {
    delete transcoderClient;
    delete vdrClient;
}

void V8Handler::sendMessageToProcess(std::string message) {
    sendMessageToProcess(message, "");
}

void V8Handler::sendMessageToProcess(std::string message, std::string parameter) {
    CefRefPtr<CefV8Context> ctx = CefV8Context::GetCurrentContext();
    CefRefPtr<CefBrowser> browser = ctx->GetBrowser();

    CefRefPtr<CefProcessMessage> msg= CefProcessMessage::Create(message);
    CefRefPtr<CefListValue> args = msg->GetArgumentList();
    if (!parameter.empty()) {
        args->SetString(0, parameter);
    }

    browser->GetMainFrame()->SendProcessMessage(PID_BROWSER, msg);
}

void V8Handler::sendMessageToProcess(std::string message, std::vector<std::string>& parameter) {
    CefRefPtr<CefV8Context> ctx = CefV8Context::GetCurrentContext();
    CefRefPtr<CefBrowser> browser = ctx->GetBrowser();

    CefRefPtr<CefProcessMessage> msg= CefProcessMessage::Create(message);
    CefRefPtr<CefListValue> args = msg->GetArgumentList();

    int idx = 0;
    for (const auto &item: parameter) {
        args->SetString(idx, item);
        idx++;
    }

    browser->GetMainFrame()->SendProcessMessage(PID_BROWSER, msg);
}

bool V8Handler::Execute(const CefString &name, CefRefPtr<CefV8Value> object, const CefV8ValueList &arguments, CefRefPtr<CefV8Value> &retval, CefString &exception) {
    DEBUG("V8Handler::Execute: {}", name.ToString());
    time_t now = time(nullptr);

    std::string streamId = bParam.browserIp + "_" + std::to_string(bParam.browserPort);

    // a missing argument of a page is undefined: at() would throw and end the renderer
    auto arg = [&arguments](size_t i) -> CefRefPtr<CefV8Value> {
        return i < arguments.size() && arguments[i] != nullptr ? arguments[i] : CefV8Value::CreateUndefined();
    };

    if (name == "PlayPrime") {
        // only the browser process checks the page and the id of the video
        if (arg(0)->IsString()) {
            std::vector<std::string> parameter = { arg(0)->GetStringValue().ToString(),
                                                   arg(1)->IsString() ? arg(1)->GetStringValue().ToString() : "" };
            sendMessageToProcess("PlayPrime", parameter);
        }
        return true;
    }

    if (name == "StreamVideo") {
        videoMse = false;

        if (!arguments.empty()) {
            const auto& urlParam = arg(0);
            auto url = urlParam.get()->GetStringValue();

            const auto& cookiesParam = arg(1);
            auto cookies = cookiesParam.get()->GetStringValue();

            const auto& refererParam = arg(2);
            auto referer = refererParam.get()->GetStringValue();

            const auto& userAgentParam = arg(3);
            auto userAgent = userAgentParam.get()->GetStringValue();

            const auto& mpdStartParam = arg(4);
            auto mpdStart = mpdStartParam.get()->GetIntValue();

            // if video is pause, then some special handling is necessary
            bool playerReset = prepareVideo();
            if (isVideoPaused) {
                std::string reason = "Javascript StopVideo (Start after Pause)";
                transcoderClient->Stop(streamId, reason);
                playerReset = true;

                // the VDR player is still paused and would drop all packets of the new video
                vdrClient->Resume();
                isVideoPaused = false;
            }

            TRACE("Video URL: {}", url.ToString());

            // 1. Step call Probe
            // videoInfo is not touched by a failed request, don't keep the old value
            oldVideoInfo = videoInfo;
            videoInfo.clear();
            int probeCode = 0;
            if (!transcoderClient->Probe(videoInfo, url, cookies, referer, userAgent, bParam.browserIp, std::to_string(bParam.browserPort), bParam.vdrIp, std::to_string(bParam.vdrPort), std::to_string(now), &probeCode)) {
                videoInfo.clear();
            }

            if (videoInfo.empty()) {
                ERROR("Probe failed: Wrong video URL, a server error or another error ({}).", probeCode);

                // The transcoder reports the error of an A/V object as 600 + error, an old one always 401.
                // Without an answer of the transcoder the reason is unknown (2).
                int videoError = probeCode >= 600 && probeCode <= 607 ? probeCode - 600 : (probeCode == 0 ? 2 : 5);
                CefV8Context::GetCurrentContext()->GetGlobal()->SetValue("_vdrVideoError", CefV8Value::CreateInt(videoError), V8_PROPERTY_ATTRIBUTE_NONE);
                videoFailed();
                retval = CefV8Value::CreateNull(); // javascript sets the error state
                return true;
            }

            TRACE("Video Info:  {} -> {}", oldVideoInfo, videoInfo);
            if (!oldVideoInfo.empty() && oldVideoInfo != videoInfo) {
                INFO("--> Video format change");
            } else {
                INFO("--> Video format equal");
            }

            if (videoInfo.empty()) {
                // transcoder not available
                ERROR("Probe failed: Transcoder not available, wrong video URL or another error.");
                videoFailed();
                retval = CefV8Value::CreateNull(); // javascript sets the error state
                return true;
            }

            // 2. Step call StreamUrl
            if (!transcoderClient->StreamUrl(url, cookies, referer, userAgent, bParam.browserIp, std::to_string(bParam.browserPort), bParam.vdrIp, std::to_string(bParam.vdrPort), std::to_string(mpdStart))) {
                // transcoder not available
                ERROR("Unable to send request to transcoder");
                videoFailed();
                retval = CefV8Value::CreateNull(); // javascript sets the error state
                return true;
            }

            startVdrVideo(false, playerReset);
        }

        std::string newVideoUrl = "http://localhost/movie/transparent-video-" + bParam.browserIp + "_" + std::to_string(bParam.browserPort) + "-" + std::to_string(now) + ".webm";

        TRACE("Javascript return new Video URL: {}", newVideoUrl);

        retval = CefV8Value::CreateString(newVideoUrl);
        return true;
    } else if (name == "MseStart") {
        // Media Source Extensions: the segments of the player follow by http requests
        videoMse = true;

        std::vector<std::string> tracks;
        std::string duration = "N/A";

        if (!arguments.empty() && arg(0)->IsArray()) {
            for (int i = 0; i < arg(0)->GetArrayLength(); ++i) {
                tracks.push_back(arg(0)->GetValue(i)->GetStringValue().ToString());
            }
        }

        if (arguments.size() >= 2 && arg(1)->IsString()) {
            duration = arg(1)->GetStringValue().ToString();
        }

        bool playerReset = prepareVideo();
        if (isVideoPaused) {
            std::string reason = "Javascript StopVideo (Start after Pause)";
            transcoderClient->Stop(streamId, reason);
            playerReset = true;

            // the VDR player is still paused and would drop all packets of the new video
            vdrClient->Resume();
            isVideoPaused = false;
        }

        oldVideoInfo = videoInfo;
        videoInfo.clear();
        if (tracks.empty() || !transcoderClient->MseStart(videoInfo, bParam.browserIp, std::to_string(bParam.browserPort), bParam.vdrIp, std::to_string(bParam.vdrPort), std::to_string(now), duration, tracks)) {
            videoInfo.clear();
        }

        if (videoInfo.empty()) {
            ERROR("MseStart failed: Transcoder not available or another error.");
            videoFailed();
            retval = CefV8Value::CreateNull();
            return true;
        }

        startVdrVideo(true, playerReset);

        std::string newVideoUrl = "http://localhost/movie/transparent-video-" + bParam.browserIp + "_" + std::to_string(bParam.browserPort) + "-" + std::to_string(now) + ".webm";
        retval = CefV8Value::CreateString(newVideoUrl);
        return true;
    } else if (name == "StopVideo") {
        isVideoPaused = false;

        DEBUG("V8Handler::Execute: in {}", name.ToString());
        std::string reason = "Javascript StopVideo";
        transcoderClient->Stop(streamId, reason);

        DEBUG("V8Handler::Execute: Trancoder finished {}", name.ToString());

        // the browser process stops the player if no new video follows
        stopPending = true;
        stopTime = std::chrono::steady_clock::now();
        sendMessageToProcess("VideoStopped");

        retval = CefV8Value::CreateBool(true);
        return true;
    } else if (name == "PauseVideo") {
        isVideoPaused = true;

        if (videoMse) {
            // the transcoder stops sending first, VDR keeps the data of a MSE stream
            transcoderClient->Pause(streamId);
            vdrClient->Pause();
        } else {
            vdrClient->Pause();
            transcoderClient->Pause(streamId);
        }

        retval = CefV8Value::CreateBool(true);
        return true;
    } else if (name == "ResumeVideo") {
        isVideoPaused = false;

        const auto &param = arg(0);
        auto position = param.get()->GetStringValue().ToString();

        DEBUG("RESUME at timestamp {}", position);

        vdrClient->Resume();
        transcoderClient->Resume(streamId, position);

        retval = CefV8Value::CreateBool(true);
        return true;
    } else if (name == "UnfreezeDevice") {
        isVideoPaused = false;
        DEBUG("UnfreezeDevice");

        vdrClient->Resume();
        retval = CefV8Value::CreateBool(true);
        return true;
    } else if (name == "SeekVideo") {
        isVideoPaused = false;

        if (!arguments.empty()) {
            const auto& param = arg(0);
            auto position = param.get()->GetStringValue().ToString();

            DEBUG("V8Handler::Execute SeekVideo Argument Pos {}", position);

            // The transcoder stops the old stream, resets the device in VDR (Seeked)
            // and starts the new one. A ResetVideo here came too early and, with a
            // changed video info, created a new player in VDR.
            transcoderClient->SeekTo(streamId, position);
        }

        retval = CefV8Value::CreateBool(true);
        return true;
    } else if (name == "RedButton") {
        if (!arguments.empty()) {
            const auto& param = arg(0);
            auto channelId = param.get()->GetStringValue().ToString();

            DEBUG("V8Handler::Execute RedButton Argument ChannelId {}", channelId);

            sendMessageToProcess("RedButton", channelId);
        }

        retval = CefV8Value::CreateBool(true);
        return true;
    } else if (name == "SetKeySet") {
        if (!arguments.empty() && (arg(0)->IsInt() || arg(0)->IsUInt() || arg(0)->IsDouble())) {
            int value = static_cast<int>(arg(0)->GetDoubleValue());
            sendMessageToProcess("KeySet", std::to_string(value));
        }

        retval = CefV8Value::CreateBool(true);
        return true;
    } else if (name == "DestroyApp") {
        std::string channelId;
        if (!arguments.empty() && arg(0)->IsString()) {
            channelId = arg(0)->GetStringValue().ToString();
        }

        DEBUG("V8Handler::Execute DestroyApp ChannelId {}", channelId);
        sendMessageToProcess("DestroyApp", channelId);

        retval = CefV8Value::CreateBool(true);
        return true;
    } else if (name == "LoadUrl") {
        if (!arguments.empty()) {
            const auto& param = arg(0);
            auto url = param.get()->GetStringValue().ToString();

            DEBUG("V8Handler::Execute LoadUrl {}", url);

            sendMessageToProcess("LoadUrl", url);
        }

        retval = CefV8Value::CreateBool(true);
        return true;
    }  else if (name == "VideoSize") {
        if (!arguments.empty()) {
            const auto x = arg(0)->GetIntValue();
            const auto y = arg(1)->GetIntValue();
            const auto w = arg(2)->GetIntValue();
            const auto h = arg(3)->GetIntValue();

            // The page reports CSS pixels, but the OSD updates the plugin maps
            // this against are graphics plane pixels, so scale it the same way
            // the renderer scales the page. devicePixelRatio is that factor and
            // follows a size set at runtime (SetRenderParameters).
            double s = 1.0;
            CefRefPtr<CefV8Context> context = CefV8Context::GetCurrentContext();
            if (context.get() != nullptr) {
                CefRefPtr<CefV8Value> ratio = context->GetGlobal()->GetValue("devicePixelRatio");
                if (ratio.get() != nullptr && ratio->IsDouble() && ratio->GetDoubleValue() > 0) {
                    s = ratio->GetDoubleValue();
                }
            }

            DEBUG("VideoSize New({}, {}, {}, {}) scaled by {}", x, y, w, h, s);
            vdrClient->VideoSize((int)(x * s), (int)(y * s), (int)(w * s), (int)(h * s));
        }

        retval = CefV8Value::CreateBool(true);
        return true;
    } else if (name == "VideoFullscreen") {
        DEBUG("Set VideoFullScreen");
        vdrClient->VideoFullscreen();

        retval = CefV8Value::CreateBool(true);
        return true;
    } else if (name == "StartApp") {
        if (!arguments.empty()) {
            const auto channelId = arg(0)->GetStringValue();
            const auto appId = arg(1)->GetStringValue();
            const auto args = arg(2)->GetStringValue();

            std::vector<std::string> params;
            params.push_back(channelId);
            params.push_back(appId);
            params.push_back(args);

            sendMessageToProcess("StartApp", params);
        }

        retval = CefV8Value::CreateBool(true);
        return true;
    } else if (name == "AudioInfo") {
        std::string result;
        transcoderClient->AudioInfo(result, streamId);
        retval = CefV8Value::CreateString(result);
        return true;
    } else if (name == "SetChannel") {
        // setChannel() of video/broadcast: channel id, onid, tsid, sid. VDR switches synchronously.
        // nextChannel(), prevChannel(): the direction (1, -1) as 5th parameter
        bool result = vdrClient->SwitchChannel(arg(0)->IsString() ? arg(0)->GetStringValue().ToString() : "",
                                               arg(1)->GetIntValue(), arg(2)->GetIntValue(), arg(3)->GetIntValue(),
                                               arg(4)->IsInt() ? arg(4)->GetIntValue() : 0);
        retval = CefV8Value::CreateBool(result);
        return true;
    } else if (name == "StreamEventFilter") {
        bool result = false;
        if (arguments.size() >= 2) {
            result = vdrClient->StreamEventFilter(arg(0)->GetIntValue(), arg(1)->GetBoolValue());
        }
        retval = CefV8Value::CreateBool(result);
        return true;
    } else if (name == "SelectSubtitleTrack") {
        bool result = false;
        if (!arguments.empty()) {
            // -1 switches the subtitles off
            result = vdrClient->SelectSubtitleTrack(std::to_string(arg(0)->GetIntValue()));
        }
        retval = CefV8Value::CreateBool(result);
        return true;
    } else if (name == "SelectAudioTrack") {
        if (!arguments.empty()) {
            auto nr = std::to_string(arg(0)->GetIntValue());
            bool result = vdrClient->SelectAudioTrack(nr);
            retval = CefV8Value::CreateBool(result);
            return true;
        }
        retval = CefV8Value::CreateBool(true);
        return true;
    } else {
        ERROR("Javascript function {} is not implemented.", name.ToString());
    }

    // Function does not exist.
    return false;
}
