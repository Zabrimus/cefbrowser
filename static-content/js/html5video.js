// HTML5 video elements with the URL of a video for VDR (HbbTV 2)
//
// The browser can't decode the videos of <video src="...mp4"> or of its <source>
// elements. VDR plays them, as those of the A/V objects: the media element shows a
// transparent video, its time and state are taken from VDR.
//
// MSE players (mse.js) and the ZDF applications (videoobserver.js) have their own handling.
(function () {
    'use strict';

    if (window._vdrHtml5) {
        return;
    }

    const VIDEO_COLOR = 'rgb(254, 46, 154)';    // VIDEO_KEY_COLOR in osdsender.cpp
    const HAVE_ENOUGH_DATA = 4;

    const log = (msg) => console.log('[html5] ' + msg);

    const media = HTMLMediaElement.prototype;
    const property = (name) => Object.getOwnPropertyDescriptor(media, name);
    const native = {};
    ['src', 'currentSrc', 'currentTime', 'paused', 'ended', 'error', 'readyState', 'networkState'].forEach((name) => {
        native[name] = property(name);
    });
    const nativePlay = media.play;
    const nativePause = media.pause;
    const nativeLoad = media.load;
    const nativeSetAttribute = media.setAttribute;
    const nativeGetAttribute = media.getAttribute;
    const nativeRemoveAttribute = media.removeAttribute;

    // The ZDF applications: videoobserver.js starts their videos
    function excluded() {
        return document.location.hostname.endsWith('hbbtv.zdf.de') &&
            (!window._vdrOptions || window._vdrOptions.zdfQuirks !== false);
    }

    // the absolute URL if VDR plays the video
    function videoUrl(value) {
        if (value === null || value === undefined || String(value).trim() === '') {
            return null;
        }
        let url;
        try {
            url = new URL(String(value), document.baseURI);
        } catch (e) {
            return null;
        }
        // not blob: and data:, the transparent video, and the formats of the browser
        if (!/^https?:$/.test(url.protocol) || url.hostname === 'localhost' || /\.(webm|og[gv])$/i.test(url.pathname)) {
            return null;
        }
        return url.href;
    }

    function isVideo(node) {
        return node instanceof HTMLVideoElement;
    }

    // --- state of an element ------------------------------------------------------------

    // The video of the element. It is set by the application (src) or found in the page:
    // the attribute of the parser or the first usable <source>.
    function find(video) {
        if (video._vdrHtml5) {
            return video._vdrHtml5;
        }
        // the transparent video of an A/V object and the elements of mse.js
        if (excluded() || video._vdrMse || video._vdrListeners) {
            return null;
        }

        const attribute = nativeGetAttribute.call(video, 'src');
        if (attribute !== null) {
            const url = videoUrl(attribute);
            return url ? adopt(video, url, attribute, null) : null;
        }

        for (const node of video.children) {
            if (node instanceof HTMLSourceElement) {
                const url = videoUrl(node.getAttribute('src'));
                if (url) {
                    return adopt(video, url, null, node);
                }
            }
        }
        return null;
    }

    function adopt(video, url, attribute, source) {
        const h = {
            url: url,
            attribute: attribute,
            source: source,
            starting: null,     // promise of the start
            started: false,     // VDR has got the video
            wantPlay: false,
            announced: false,   // the events before play() have been sent
            vdrPaused: false,
            seekTo: null,       // position of a seek without a running stream (seconds)
            error: null,
            status: null
        };
        video._vdrHtml5 = h;
        install(video);
        log('video ' + url);

        // An application may wait for these events before it calls play(). VDR gets the
        // video with play(): it shows the live TV until then.
        setTimeout(() => {
            if (video._vdrHtml5 !== h || h.starting || h.started || h.error) {
                return;
            }
            if (video.autoplay && video.isConnected) {
                video.play().catch((e) => log(e.message));
                return;
            }
            if (video.preload === 'none') {
                return;
            }
            h.announced = true;
            ['loadstart', 'loadedmetadata', 'loadeddata', 'canplay', 'canplaythrough'].forEach((type) => fire(video, type));
        }, 50);

        return h;
    }

    function fire(target, type) {
        const event = new Event(type);
        event._vdrSynthetic = true;
        target.dispatchEvent(event);
    }

    // the element still has the player of VDR, no other video has been started
    function owns(video, h) {
        return h.started && window._vdrActiveVideo === video && window._vdrActiveMedia === h.status;
    }

    // --- start and stop -----------------------------------------------------------------

    async function start(video, h) {
        // play() in a script of the page, the scripts at its end are not loaded yet
        while (typeof window._vdrHtml5Ready !== 'function') {
            await new Promise((resolve) => setTimeout(resolve, 20));
        }

        let position = await window._vdrHtml5Ready(h.url);
        if (h.seekTo !== null) {
            position = h.seekTo;
        }

        if (video._vdrHtml5 !== h || !h.wantPlay) {
            throw new DOMException('The play() request was interrupted', 'AbortError');
        }

        const previous = window._vdrActiveVideo;
        if (previous && previous !== video && previous._vdrHtml5) {
            previous._vdrHtml5.started = false;
            nativePause.call(previous);
        }

        log('start ' + h.url + ' at ' + position);
        const url = window.cefStreamVideo(h.url, document.cookie, document.referrer, navigator.userAgent, Math.floor(position));
        if (!url) {
            h.wantPlay = false;
            h.error = { code: 4, message: 'VDR can\'t play the video' };
            log('start failed');
            if (h.source) {
                fire(h.source, 'error');
            }
            fire(video, 'error');
            throw new DOMException(h.error.message, 'NotSupportedError');
        }

        h.started = true;
        h.vdrPaused = false;
        h.status = window._vdrHtml5Attach(video, h.seekTo === null ? 0 : Math.floor(h.seekTo));
        window.addHtml5TrackFunctions(video);
        window._vdrLimitPlaybackRate(video);
        native.src.set.call(video, url);
        window.start_video_quirk();
        window.promoteVideoSize(video);
    }

    // the application ends or replaces the video
    function release(video) {
        const h = video._vdrHtml5;
        if (!h) {
            return;
        }

        video._vdrHtml5 = null;
        video._vdrStatus = null;
        video._vdrEnded = false;
        video._vdrTime = undefined;
        h.wantPlay = false;
        const active = owns(video, h);
        log('release ' + h.url);

        nativeRemoveAttribute.call(video, 'src');
        nativeLoad.call(video);
        showBehind(video, null);

        if (active) {
            window._vdrActiveMedia = null;
            window._vdrStopHtml5(video);
        } else if (window._vdrActiveVideo === video) {
            // another video has the player of VDR, it must not be stopped
            window._vdrActiveVideo = null;
        }
    }

    // --- the picture of VDR is behind the OSD -------------------------------------------

    // On a TV the video covers everything behind it. In a window the element gets the
    // color which is transparent in VDR. In full size the controls of the application may
    // be translucent, the color would shine through: the elements behind get transparent.
    function showBehind(video, fullscreen) {
        (video._vdrBehind || []).forEach(([node, name, value, priority]) => {
            node.style.setProperty(name, value, priority);
        });
        video._vdrBehind = [];

        const set = (node, name, value) => {
            video._vdrBehind.push([node, name, node.style.getPropertyValue(name), node.style.getPropertyPriority(name)]);
            node.style.setProperty(name, value, 'important');
        };

        if (fullscreen === false) {
            set(video, 'background', VIDEO_COLOR);
        } else if (fullscreen === true) {
            for (let node = video; node; node = node.parentElement) {
                set(node, 'background', 'transparent');
            }
        }
        video._vdrBehindState = fullscreen;
    }

    // called by promoteVideoSize()
    window._vdrHtml5Fullscreen = function (video, fullscreen) {
        const h = isVideo(video) && video._vdrHtml5;
        if (h && h.started && video._vdrBehindState !== fullscreen) {
            showBehind(video, fullscreen);
        }
    };

    // --- functions of the element ---------------------------------------------------------

    media.play = function () {
        const h = isVideo(this) ? find(this) : null;
        if (!h) {
            return nativePlay.call(this);
        }

        // another video has taken the player of VDR, or the end: start again
        if (h.started && (!owns(this, h) || this._vdrEnded)) {
            h.seekTo = this._vdrEnded ? 0 : (this._vdrTime || 0);
            h.started = false;
            this._vdrEnded = false;
        }

        h.wantPlay = true;
        if (h.started) {
            return nativePlay.call(this);
        }

        if (!h.starting) {
            h.error = null;
            h.starting = start(this, h).finally(() => { h.starting = null; });
        }
        return h.starting.then(() => {
            if (!h.wantPlay) {
                if (owns(this, h) && !h.vdrPaused) {
                    h.vdrPaused = true;
                    window.cefPauseVideo();
                }
                throw new DOMException('The play() request was interrupted by a call to pause()', 'AbortError');
            }
            return nativePlay.call(this);
        });
    };

    media.pause = function () {
        const h = this._vdrHtml5;
        if (h) {
            h.wantPlay = false;
        }
        return nativePause.call(this);
    };

    media.load = function () {
        if (!isVideo(this)) {
            return nativeLoad.call(this);
        }

        // Read the sources again. The usual src=…, load(), play() has nothing running yet.
        const old = this._vdrHtml5;
        if (old) {
            const attribute = old.attribute;
            release(this);
            if (attribute !== null) {
                adopt(this, old.url, attribute, null);
                return;
            }
        }
        if (!find(this)) {
            nativeLoad.call(this);
        }
    };

    function setSource(video, value, setNative) {
        const url = isVideo(video) && !excluded() ? videoUrl(value) : null;
        release(video);
        if (!url) {
            setNative();
            return;
        }

        // ends the MediaSource of mse.js, and the browser doesn't load the video
        nativeRemoveAttribute.call(video, 'src');
        adopt(video, url, String(value), null);
    }

    Object.defineProperty(media, 'src', {
        configurable: true,
        enumerable: true,
        get() {
            const h = this._vdrHtml5;
            return h ? (h.attribute === null ? '' : h.url) : native.src.get.call(this);
        },
        set(value) {
            // the transparent video of an A/V object
            setSource(this, value, () => native.src.set.call(this, value));
        }
    });

    media.setAttribute = function (name, value) {
        if (String(name).toLowerCase() === 'src') {
            setSource(this, value, () => nativeSetAttribute.call(this, name, value));
            return;
        }
        nativeSetAttribute.apply(this, arguments);
    };

    media.getAttribute = function (name) {
        if (this._vdrHtml5 && String(name).toLowerCase() === 'src') {
            return this._vdrHtml5.attribute;
        }
        return nativeGetAttribute.apply(this, arguments);
    };

    media.removeAttribute = function (name) {
        if (this._vdrHtml5 && String(name).toLowerCase() === 'src') {
            if (this._vdrHtml5.attribute !== null) {
                release(this);
            }
            return;
        }
        nativeRemoveAttribute.apply(this, arguments);
    };

    // the properties which differ from those of the transparent video
    const own = {
        currentSrc: (video, h) => h.url,
        // the transparent video may have ended earlier than the one in VDR
        paused: (video, h) => (h.started ? native.paused.get.call(video) && !video._vdrPauseHidden : !(h.starting && h.wantPlay)),
        ended: (video, h) => !!video._vdrEnded || (!video._vdrStatus?.active && native.ended.get.call(video)),
        error: (video, h) => h.error || (h.started ? native.error.get.call(video) : null),
        readyState: (video, h) => (h.started ? native.readyState.get.call(video) : (h.announced ? HAVE_ENOUGH_DATA : 0)),
        networkState: (video, h) => (h.started ? native.networkState.get.call(video) : (h.error ? 3 : 1))
    };

    function installTime(video) {
        // mse.js has an own currentTime at its elements
        const inner = Object.getOwnPropertyDescriptor(video, 'currentTime') || native.currentTime;
        if (inner.get._vdrHtml5) {
            return;
        }
        const time = {
            configurable: true,
            get() {
                const h = this._vdrHtml5;
                if (!h) {
                    return inner.get.call(this);
                }
                if (h.seekTo !== null) {
                    return h.seekTo;
                }
                const position = this._vdrStatus ? this._vdrStatus.position() : -1;
                if (position >= 0) {
                    this._vdrTime = position / 1000;
                } else if (!this._vdrStatus || !this._vdrStatus.active) {
                    this._vdrTime = native.currentTime.get.call(this);
                }
                // after a seek VDR reports no position for a moment: the target
                return this._vdrTime || 0;
            },
            set(value) {
                const h = this._vdrHtml5;
                if (!h) {
                    inner.set.call(this, value);
                    return;
                }
                value = Math.max(Number(value) || 0, 0);

                if (!h.started) {
                    h.seekTo = value;
                    if (h.announced) {
                        setTimeout(() => ['seeking', 'timeupdate', 'seeked'].forEach((type) => fire(this, type)), 0);
                    }
                    return;
                }
                if (!owns(this, h)) {
                    this._vdrTime = value;
                    return;
                }

                this._vdrEnded = false;
                this._vdrTime = value;
                if (h.vdrPaused) {
                    // a seek starts the stream in VDR, wait for play()
                    h.seekTo = value;
                } else {
                    this._vdrStatus.restart(value * 1000);
                    window.cefSeekVideo(String(value));
                }
                native.currentTime.set.call(this, value);
                window._vdrSeekAfterEnd(this);
            }
        };
        time.get._vdrHtml5 = true;
        Object.defineProperty(video, 'currentTime', time);
    }

    function install(video) {
        installTime(video);
        if (video._vdrHtml5Installed) {
            return;
        }
        video._vdrHtml5Installed = true;

        Object.keys(own).forEach((name) => {
            Object.defineProperty(video, name, {
                configurable: true,
                get() {
                    const h = this._vdrHtml5;
                    return h ? own[name](this, h) : native[name].get.call(this);
                }
            });
        });

        // the start position, given before the transparent video was loaded
        video.addEventListener('loadedmetadata', (e) => {
            const h = video._vdrHtml5;
            if (h && h.started && !e._vdrSynthetic && h.seekTo !== null && !h.vdrPaused) {
                video._vdrTime = h.seekTo;
                h.seekTo = null;
                native.currentTime.set.call(video, video._vdrTime);
            }
        });

        video.addEventListener('playing', (e) => {
            const h = video._vdrHtml5;
            if (!h || e._vdrSynthetic || !owns(video, h) || !h.vdrPaused) {
                return;
            }
            h.vdrPaused = false;
            const position = video.currentTime;
            video._vdrStatus.restart(position * 1000);
            if (h.seekTo !== null) {
                h.seekTo = null;
                window.cefUnfreezeDevice();
                window.cefSeekVideo(String(position));
            } else {
                window.cefResumeVideo(String(position));
            }
        });

        video.addEventListener('pause', (e) => {
            const h = video._vdrHtml5;
            if (!h || e._vdrSynthetic || !owns(video, h)) {
                return;
            }
            // the element has been removed from the page, the video ends
            if (!video.isConnected) {
                release(video);
                return;
            }
            if (h.vdrPaused || video._vdrEnded || native.ended.get.call(video)) {
                return;
            }
            h.vdrPaused = true;
            window.cefPauseVideo();
        });
    }

    // --- events of the browser ----------------------------------------------------------

    // The browser tries to load the video itself and fails, and the transparent video
    // replaces it: nothing of that is an event of the video of the application.
    // The capture phase at window runs before all listeners at the element.
    const ONCE = ['loadstart', 'loadedmetadata', 'loadeddata', 'canplay', 'canplaythrough'];
    ['error', 'abort', 'emptied', 'suspend', 'stalled'].concat(ONCE).forEach((type) => {
        window.addEventListener(type, (e) => {
            let video = e.target;
            if (e._vdrSynthetic || !video) {
                return;
            }
            if (video instanceof HTMLSourceElement) {
                video = video.parentNode;
            }
            if (!isVideo(video)) {
                return;
            }

            const h = find(video);
            if (!h) {
                return;
            }

            let hide;
            if (!h.started) {
                hide = true;
            } else if (ONCE.includes(type)) {
                hide = h.announced;
                // the start position is set with this event
                if (hide && type === 'loadedmetadata' && h.seekTo !== null) {
                    video._vdrTime = h.seekTo;
                    h.seekTo = null;
                    native.currentTime.set.call(video, video._vdrTime);
                }
            } else {
                hide = type === 'abort' || type === 'emptied' || e.target !== video;
            }
            if (hide) {
                e.stopImmediatePropagation();
            }
        }, true);
    });

    // videos in the HTML of the page or inserted with innerHTML
    function inserted(node) {
        if (isVideo(node)) {
            find(node);
        } else if (node instanceof HTMLSourceElement) {
            if (isVideo(node.parentNode)) {
                find(node.parentNode);
            }
        } else if (node.getElementsByTagName) {
            for (const video of node.getElementsByTagName('video')) {
                find(video);
            }
        }
    }

    new MutationObserver((records) => {
        records.forEach((record) => record.addedNodes.forEach(inserted));
    }).observe(document, { childList: true, subtree: true });

    window._vdrHtml5 = { release, videoUrl };
})();
