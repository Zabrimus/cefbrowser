const _VDR_PLAY_STATES = {
    stopped: 0,
    playing: 1,
    paused: 2,
    connecting: 3,
    buffering: 4,
    finished: 5,
    error: 6,
};

window.addVideoOverlay = (node) => {
    let tv = document.createElement('div');
    tv.id = "_video_color_overlay_";
    tv.style.width = "100%";
    tv.style.height = "100%";
    tv.style.background = "rgb(254, 46, 154)";
    tv.style.zIndex = 999;
    tv.style.position = "relative";
    node.style.visibility = "hidden";
    node.append(tv);
}

window.displayVideoOverlay = (x,y,w,h) => {
    if (document.URL.includes("hbbtv-apps.redbutton.de")) {
        h = h - 8;
    }

    let el = document.getElementById("_video_color_overlay_");
    if (el) {
        el.style.visibility = "visible";
    }
}

window.hideVideoOverlay = () => {
    let el = document.getElementById("_video_color_overlay_");
    if (el) {
        el.style.visibility = "hidden";
    }
}

// The layout of the page moves a video without changing the video itself, e.g. a
// stylesheet that is loaded later. Like a TV, follow the video while it is in the page.
let _vdrPositionNode = null;
let _vdrPositionKey = '';

// The video fills the content box of its element, without border and padding.
function _vdrContentBox(node) {
    let rect = node.getBoundingClientRect();
    let cs = getComputedStyle(node);
    let px = (v) => parseFloat(v) || 0;
    let left = px(cs.borderLeftWidth) + px(cs.paddingLeft);
    let right = px(cs.borderRightWidth) + px(cs.paddingRight);
    let top = px(cs.borderTopWidth) + px(cs.paddingTop);
    let bottom = px(cs.borderBottomWidth) + px(cs.paddingBottom);
    // border and padding are scaled with a transform of the element
    let sx = node.offsetWidth ? rect.width / node.offsetWidth : 1;
    let sy = node.offsetHeight ? rect.height / node.offsetHeight : 1;
    return {
        x: rect.x + left * sx,
        y: rect.y + top * sy,
        width: Math.max(0, rect.width - (left + right) * sx),
        height: Math.max(0, rect.height - (top + bottom) * sy)
    };
}

function _vdrPositionOf(node) {
    let position = _vdrContentBox(node);
    let bodyPos = document.getElementsByTagName('body')[0].getBoundingClientRect();
    let key = [position.x, position.y, position.width, position.height,
               bodyPos.x, bodyPos.y, bodyPos.width, bodyPos.height].map((v) => v | 0).join(',');
    return { position, bodyPos, key };
}

// A video until it is stopped. An OIPF object counts from its data on.
function _vdrVideoRuns(node) {
    return (node._vdrManaged && !node._vdrStopped) || _vdrIsActiveVideo(node);
}

// An application may replace the object of the TV, the new one is followed then.
// A stopped video may stay in the page (ZDF keeps its player in full size behind
// the pages): the TV is shown again then, so its object is followed again.
setInterval(() => {
    let node = _vdrPositionNode;
    if (!node || !node.isConnected || (node.type !== 'video/broadcast' && !_vdrVideoRuns(node))) {
        node = document.querySelector('object[type="video/broadcast"]');
    }
    if (node && (node !== _vdrPositionNode || _vdrPositionOf(node).key !== _vdrPositionKey)) {
        promoteVideoSize(node);
    }
}, 500);

window.promoteVideoSize = (node) => {
    // a removed object has no position, it must not replace the one in the page
    if (!node.isConnected) {
        return;
    }

    let { position, bodyPos, key } = _vdrPositionOf(node);
    _vdrPositionNode = node;
    _vdrPositionKey = key;

    if ( // video and body have nearly the same size
        ((Math.abs(position.x - bodyPos.x) < 20) &&
            (Math.abs(position.y - bodyPos.y) < 20) &&
            (Math.abs(position.height - bodyPos.height) < 20) &&
            (Math.abs(position.width - bodyPos.width) < 20)) ||

        // special case: if video width = 1280 and heigth = 720 is also fullscreen
        ( position.width === 1280 && position.height === 720)
    ) {
        console.log("window.cefVideoFullscreen()");
        window.cefVideoFullscreen();

        window.hideVideoOverlay();
        window._vdrHtml5Fullscreen && window._vdrHtml5Fullscreen(node, true);
        window.start_video_quirk_Fullscreen();
    } else {
        let posx = position.x | 0;
        let posy = position.y | 0;
        let posw = position.width | 0;
        let posh = position.height | 0;

        console.log("Body:  " + bodyPos.x + "," + bodyPos.y + " -> " + bodyPos.width + " x " + bodyPos.height);
        console.log("Video: " + posx + "," + posy + " -> " + posw + " x " + posh);

        window.displayVideoOverlay(posx, posy, posw, posh);
        window._vdrHtml5Fullscreen && window._vdrHtml5Fullscreen(node, false);
        window.stop_video_quirk_Fullscreen();

        console.log("window.cefVideoSize()");
        window.cefVideoSize(posx, posy, posw, posh);
    }
}

async function checkMpd(nodedata) {
    let mpdStart = 0;

    if (nodedata.endsWith(".mpd") || nodedata.indexOf("hbbtv.zdf.de/zdfm3/dyn/mpd.php") !== -1) {
        // A VOD manifest has no timeShiftBufferDepth and often no Period@start.
        // Any problem here must not prevent the start of the video.
        try {
            const mpd = await fetch(nodedata);
            const data = await mpd.text();

            let parser = new DOMParser();
            let xmlDoc = parser.parseFromString(data, "text/xml");

            let timeShiftBufferDepth = xmlDoc.documentElement.getAttribute("timeShiftBufferDepth");
            let period = xmlDoc.getElementsByTagName("Period")[0];
            let periodStart = period ? period.getAttribute("start") : null;

            if (timeShiftBufferDepth) {
                let startTime = periodStart ? durationToSeconds(parseWithTinyDuration(periodStart)) : 0;
                mpdStart = durationToSeconds(parseWithTinyDuration(timeShiftBufferDepth)) - startTime;
            }

            console.log("timeShiftBufferDepth: " + timeShiftBufferDepth + ", periodStart: " + periodStart + ", mpdStart: " + mpdStart);
        } catch (e) {
            console.log("checkMpd: unable to evaluate " + nodedata + ": " + e);
            mpdStart = 0;
        }
    }

    return Math.max(0, Math.floor(mpdStart));
}

// --- programmes and parental rating of the current channel (from VDR's EPG) ---

function _vdrRatings(list) {
    let ratings = (list || []).map((r) => ({
        name: r.name,
        scheme: r.scheme,
        value: r.value,
        labels: 0,
        region: r.region
    }));
    ratings.item = (i) => ratings[i] || null;
    return ratings;
}

// OIPF Programme objects of the present and following event
function _vdrProgrammes() {
    let channel = window.HBBTV_POLYFILL_NS.currentChannel;
    let list = ((channel && channel.programmes) || []).map((p) => ({
        programmeID: p.programmeID,
        programmeIDType: 2,          // ID_DVB_EVENT
        name: p.name,
        description: p.description,
        longDescription: p.longDescription,
        startTime: p.startTime,
        duration: p.duration,
        channelID: channel.channelId,
        parentalRatings: _vdrRatings(p.parentalRatings),
        getField: () => undefined
    }));
    list.item = (i) => list[i] || null;
    return list;
}

window._vdrBroadcastNodes = new Set();

// VDR sends new data of the current channel, e.g. a new present programme
// a channel of setChannel() or createChannelObject(): the DVB triplet, VDR finds the channel
function _vdrChannelObject(idType, onid, tsid, sid) {
    return window._vdrChannel({ channelType: 0, idType: idType, onid: onid, tsid: tsid, sid: sid, nid: onid, name: '', longName: '', ccid: '', channelId: '' });
}

function _vdrSameChannel(a, b) {
    if (a.channelId && b.channelId) {
        return a.channelId === b.channelId;
    }
    return Number(a.onid) === Number(b.onid) && Number(a.tsid) === Number(b.tsid) && Number(a.sid) === Number(b.sid);
}

function _vdrChannelEvent(node, type, channel, error) {
    let handler = node['on' + type];
    if (typeof handler === 'function') {
        if (error === undefined) {
            handler.call(node, channel);
        } else {
            handler.call(node, channel, error);
        }
    }

    let event = new Event(type);
    event.channel = channel;
    if (error !== undefined) {
        event.errorState = error;
    }
    node.dispatchEvent(event);
}

// VDR has switched the channel (setChannel() or the user): the bound video/broadcast
// objects present the new channel
window._vdrChannelSwitched = function (channel) {
    if (!channel) {
        return;
    }
    window.HBBTV_POLYFILL_NS.currentChannel = channel;

    window._vdrBroadcastNodes.forEach((node) => {
        if (!node.isConnected) {
            window._vdrBroadcastNodes.delete(node);
            return;
        }

        if (node.playState === 0 && !node._vdrPendingChannel) {
            return;
        }

        node._vdrPendingChannel = null;
        node._vdrSetState(2);
        _vdrChannelEvent(node, 'ChannelChangeSucceeded', channel);
    });
};

window._vdrChannelUpdate = function (channel) {
    let current = window.HBBTV_POLYFILL_NS.currentChannel;
    if (!channel || !current || channel.channelId !== current.channelId) {
        return;
    }

    let oldPresent = (current.programmes || [])[0];
    let newPresent = (channel.programmes || [])[0];

    // keep the object, the application may hold a reference
    Object.assign(current, channel);

    window._vdrBroadcastNodes.forEach((node) => {
        if (!node.isConnected) {
            window._vdrBroadcastNodes.delete(node);
            return;
        }

        if (typeof node.onProgrammesChanged === 'function') {
            node.onProgrammesChanged();
        }
        node.dispatchEvent(new Event('ProgrammesChanged'));

        let oldRating = oldPresent && oldPresent.parentalRatings && oldPresent.parentalRatings[0] ? oldPresent.parentalRatings[0].value : -1;
        let newRating = newPresent && newPresent.parentalRatings && newPresent.parentalRatings[0] ? newPresent.parentalRatings[0].value : -1;

        if (newPresent && oldRating !== newRating) {
            let rating = newRating >= 0 ? _vdrRatings(newPresent.parentalRatings)[0] : null;
            let contentID = newPresent.programmeID;

            // VDR doesn't block content, blocked is always false
            if (typeof node.onParentalRatingChange === 'function') {
                node.onParentalRatingChange(contentID, rating, null, false);
            }
            let event = new Event('ParentalRatingChange');
            event.contentID = contentID;
            event.ratings = rating ? _vdrRatings(newPresent.parentalRatings) : _vdrRatings([]);
            event.DRMSystemID = null;
            event.blocked = false;
            node.dispatchEvent(event);
        }
    });
};

// --- stream events (DSM-CC do-it-now events, filtered by VDR) ---

// registered listeners: { node, componentTag, eventId, name, listener }
window._vdrStreamEventListeners = [];

function _vdrHexToText(hex) {
    let bytes = new Uint8Array(hex.length / 2);
    for (let i = 0; i < bytes.length; ++i) {
        bytes[i] = parseInt(hex.substr(i * 2, 2), 16);
    }
    try {
        return new TextDecoder("utf-8").decode(bytes);
    } catch (e) {
        return String.fromCharCode.apply(null, bytes);
    }
}

function _vdrCallStreamEventListener(listener, event) {
    try {
        if (typeof listener === 'function') {
            listener(event);
        } else if (listener && typeof listener.handleEvent === 'function') {
            listener.handleEvent(event);
        }
    } catch (e) {
        console.error(e);
    }
}

window._vdrStreamEvent = function (componentTag, eventId, data, status) {
    window._vdrStreamEventListeners.forEach((l) => {
        if (l.componentTag === componentTag && l.eventId === eventId) {
            _vdrCallStreamEventListener(l.listener, {
                type: 'StreamEvent',
                name: l.name,
                data: data,
                text: _vdrHexToText(data),
                status: status
            });
        }
    });
};

// resolve the event name with the stream event description file (TS 102 809)
async function _vdrResolveStreamEvent(targetURL, eventName) {
    const response = await fetch(new URL(targetURL, document.baseURI).href);
    const xml = new DOMParser().parseFromString(await response.text(), "text/xml");

    for (const object of xml.getElementsByTagName("dsmcc_object")) {
        for (const event of object.getElementsByTagName("stream_event")) {
            if (event.getAttribute("stream_event_name") === eventName) {
                return {
                    componentTag: Number(object.getAttribute("component_tag")),
                    eventId: Number(event.getAttribute("stream_event_id"))
                };
            }
        }
    }

    return null;
}

function _vdrStreamEventError(name, listener) {
    _vdrCallStreamEventListener(listener, { type: 'StreamEvent', name: name, data: "", text: "", status: "error" });
}

function addStreamEventFunctions(node) {
    node.addStreamEventListener = function (targetURL, eventName, listener) {
        console.log('addStreamEventListener ' + targetURL + ', ' + eventName);

        // events of the object carousel are not supported
        if (String(targetURL).startsWith("dvb:")) {
            setTimeout(() => _vdrStreamEventError(eventName, listener), 0);
            return;
        }

        (async () => {
            let event = null;
            try {
                event = await _vdrResolveStreamEvent(targetURL, eventName);
            } catch (e) {
                console.log("stream event description " + targetURL + ": " + e);
            }

            if (!event || isNaN(event.componentTag) || isNaN(event.eventId)) {
                _vdrStreamEventError(eventName, listener);
                return;
            }

            window._vdrStreamEventListeners.push({ node, targetURL, name: eventName, listener,
                                                    componentTag: event.componentTag, eventId: event.eventId });

            if (!window.cefStreamEventFilter || !window.cefStreamEventFilter(event.componentTag, true)) {
                _vdrStreamEventError(eventName, listener);
            }
        })();
    };

    node.removeStreamEventListener = function (targetURL, eventName, listener) {
        let removed = window._vdrStreamEventListeners.filter((l) =>
            l.node === node && l.targetURL === targetURL && l.name === eventName && l.listener === listener);

        window._vdrStreamEventListeners = window._vdrStreamEventListeners.filter((l) => !removed.includes(l));

        // stop the filter if nobody needs the component anymore
        removed.forEach((r) => {
            if (!window._vdrStreamEventListeners.some((l) => l.componentTag === r.componentTag) && window.cefStreamEventFilter) {
                window.cefStreamEventFilter(r.componentTag, false);
            }
        });
    };
}

// video/broadcast: channel information and play state
function addBroadcastFunctions(node) {
    window._vdrBroadcastNodes.add(node);
    if (node._vdrBroadcast) {
        return;
    }
    node._vdrBroadcast = true;
    window.addComponentFunctions(node, true);

    try {
        Object.defineProperty(node, 'currentChannel', {
            configurable: true,
            get: () => window.HBBTV_POLYFILL_NS.currentChannel || null
        });

        // present and following programme (META_EIT)
        Object.defineProperty(node, 'programmes', {
            configurable: true,
            get: () => _vdrProgrammes()
        });
    } catch (e) {
        console.log("currentChannel: " + e);
    }

    addStreamEventFunctions(node);

    // 0 = unrealized, 2 = presenting, 3 = stopped
    node.playState = 0;

    const setState = function (state) {
        if (node.playState === state) {
            return;
        }
        node.playState = state;
        if (typeof node.onPlayStateChange === 'function') {
            node.onPlayStateChange(node.playState, 0);
        }
        let event = new Event('PlayStateChange');
        event.state = node.playState;
        event.error = 0;
        node.dispatchEvent(event);
    };

    const bind = node.bindToCurrentChannel;
    node.bindToCurrentChannel = function () {
        setState(2);
        return bind ? bind.call(node) : window.HBBTV_POLYFILL_NS.currentChannel;
    };

    // Applications stop the broadcast before a video. VDR shows the live TV until
    // the video starts, the state is what the application expects.
    node.stop = function () {
        if (node.playState !== 0 && node.playState !== 3) {
            setState(3);
        }
    };

    node.release = function () {
        if (node.playState !== 0) {
            setState(0);
        }
    };

    node._vdrSetState = setState;

    // setChannel(null) releases the broadcast, another channel is switched by VDR.
    // The success follows with the new channel (_vdrChannelSwitched).
    node.setChannel = function (channel) {
        if (channel === null || channel === undefined) {
            node.release();
            return;
        }

        let current = window.HBBTV_POLYFILL_NS.currentChannel;
        if (current && _vdrSameChannel(channel, current)) {
            setState(2);
            _vdrChannelEvent(node, 'ChannelChangeSucceeded', current);
            return;
        }

        setState(1);
        node._vdrPendingChannel = channel;

        let switched = typeof window.cefSetChannel === 'function' &&
            window.cefSetChannel(channel.channelId || '', Number(channel.onid) || 0, Number(channel.tsid) || 0, Number(channel.sid) || 0);

        if (!switched) {
            // 5: unknown channel
            node._vdrPendingChannel = null;
            setState(0);
            _vdrChannelEvent(node, 'ChannelChangeError', channel, 5);
        }
    };

    // The neighbour in the channel list of VDR. The success follows with the new channel
    // (_vdrChannelSwitched).
    function changeChannel(direction) {
        let switched = typeof window.cefSetChannel === 'function' &&
            window.cefSetChannel('', 0, 0, 0, direction);

        if (switched) {
            node._vdrPendingChannel = true;
            setState(1);
        } else {
            // 10: no other channel, the current one stays
            _vdrChannelEvent(node, 'ChannelChangeError', null, 10);
        }
    }

    node.nextChannel = function () {
        changeChannel(1);
    };

    node.prevChannel = function () {
        changeChannel(-1);
    };

    // createChannelObject(idType, onid, tsid, sid, ...) or (idType, dsd, sid)
    node.createChannelObject = function (idType, a, b, c) {
        if (arguments.length >= 4) {
            return _vdrChannelObject(idType, Number(a), Number(b), Number(c));
        }
        return _vdrChannelObject(idType, 0, 0, Number(b));
    };

    node.getChannelConfig = node.getChannelConfig || function () {
        let channel = window.HBBTV_POLYFILL_NS.currentChannel;
        let list = channel ? [channel] : [];

        list.item = (i) => list[i] || null;
        list.getChannel = (id) => list.find((c) => c.ccid === id || c.channelId === id) || null;
        // only the current channel is known, another one is found by VDR at setChannel()
        list.getChannelByTriplet = (onid, tsid, sid) => list.find((c) => c.onid === onid && c.tsid === tsid && c.sid === sid) ||
            _vdrChannelObject(channel ? channel.idType : 12, onid, tsid, sid);

        return {
            channelList: list,
            favouriteLists: [],
            currentFavouriteList: null
        };
    };
}

function addNodeFunctions(node) {
    node.bindToCurrentChannel = node.bindToCurrentChannel || function() {
        console.log('Node bindToCurrentChannel');
        return window.HBBTV_POLYFILL_NS.currentChannel;
    }

    node.setChannel = node.setChannel || function () {
        console.log('Node setChannel() ...');
    };

    node.prevChannel = node.prevChannel || function () {
        console.log('Node prevChannel() ...');
        return window.HBBTV_POLYFILL_NS.currentChannel;
    };

    node.nextChannel = node.nextChannel || function () {
        console.log('Node BroadcastVideo nextChannel() ...');
        return window.HBBTV_POLYFILL_NS.currentChannel;
    };

    node.release = node.release || function () {
        console.log('Node BroadcastVideo release() ...');
    };

    node.setFullScreen = node.setFullScreen || function() {
        let bodyPos = document.getElementsByTagName('body')[0].getBoundingClientRect();

        node.x = 0;
        node.y = 0;
        node.width = bodyPos.width;
        node.height = bodyPos.height;
    }

    node.createChannelObject = node.createChannelObject || function () {
        console.log('Node createChannelObject() ...');
    };

    node.addStreamEventListener = node.addStreamEventListener || function (url, eventName, listener) {
        console.log('Node register listener -', eventName);
        window.HBBTV_POLYFILL_NS.streamEventListeners.push({ url, eventName, listener });
    };

    node.removeStreamEventListener = node.removeStreamEventListener || function (url, eventName, listener) {
        console.log('Node remove listener -', eventName);

        let idx = window.HBBTV_POLYFILL_NS.streamEventListeners.findIndex((e) => {
            return e.listener === listener && e.eventName === eventName && e.url === url;
        });

        if (idx >= 0) {
            window.HBBTV_POLYFILL_NS.streamEventListeners.splice(idx, 1);
        }
    };
}

// data of an object which is not set by this script
// VDR plays the stream in real time: a HTML5 video managed by VDR keeps the rate 1.
// Another rate is not taken, the application gets a ratechange and reads 1 again.
window._vdrLimitPlaybackRate = function (video) {
    if (video._vdrRateLimited) {
        return;
    }
    video._vdrRateLimited = true;

    const rate = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'playbackRate');
    Object.defineProperty(video, 'playbackRate', {
        configurable: true,
        get: function () {
            return rate.get.call(video);
        },
        set: function (value) {
            if (Number(value) === 1) {
                rate.set.call(video, 1);
                return;
            }
            console.log("Playback rate " + value + " is not supported");
            setTimeout(() => {
                let event = new Event('ratechange');
                event._vdrSynthetic = true;
                video.dispatchEvent(event);
            }, 0);
        }
    });
};

// special handling of the ZDF applications (VDR setup)
function _vdrZdfQuirks() {
    return !window._vdrOptions || window._vdrOptions.zdfQuirks !== false;
}

function isNewObjectData(node) {
    let data = node.data;
    // node.data is the resolved URL: the placeholder is read back as "http://gibbet.nix/"
    return !!data && !/^https?:\/\/gibbet\.nix\/?$/.test(data) && !data.startsWith("http://localhost/movie/");
}

const _VDR_AV_OBJECT_TYPES = ['video/mpeg4', 'video/mp4', 'audio/mp4', 'audio/mpeg', 'application/dash+xml', 'video/mpeg'];

// HbbTV: an A/V object plays after play(). The application may call play() before
// the MutationSummary has found the object, the call is remembered until then.
(function () {
    const early = {
        play: function (speed) {
            speed = (speed === undefined) ? 1 : Number(speed);
            if (speed !== 0 && speed !== 1) {
                return false;
            }
            this._vdrPendingSpeed = speed;
            return true;
        },
        stop: function () {
            this._vdrPendingSpeed = undefined;
            return true;
        },
        seek: function () {
            return false;
        },
    };

    Object.keys(early).forEach((name) => {
        if (name in HTMLObjectElement.prototype) {
            return;
        }
        Object.defineProperty(HTMLObjectElement.prototype, name, {
            configurable: true,
            get: function () {
                return (this._vdrManaged || _VDR_AV_OBJECT_TYPES.includes(this.type)) ? early[name] : undefined;
            },
            set: function (value) {
                Object.defineProperty(this, name, { value: value, writable: true, configurable: true, enumerable: true });
            },
        });
    });
})();

// An application inserts a video/broadcast object and uses it at once, e.g. calls
// bindToCurrentChannel(). The MutationSummary finds the object later: it gets its
// functions with the first access to one of them.
(function () {
    const names = ['bindToCurrentChannel', 'setChannel', 'prevChannel', 'nextChannel', 'release', 'stop',
        'setFullScreen', 'createChannelObject', 'getChannelConfig', 'currentChannel', 'programmes', 'playState',
        'addStreamEventListener', 'removeStreamEventListener', 'getComponents', 'getCurrentActiveComponents',
        'selectComponent', 'unselectComponent', 'COMPONENT_TYPE_VIDEO', 'COMPONENT_TYPE_AUDIO', 'COMPONENT_TYPE_SUBTITLE'];

    names.forEach((name) => {
        // stop() of an A/V object
        const other = Object.getOwnPropertyDescriptor(HTMLObjectElement.prototype, name);

        Object.defineProperty(HTMLObjectElement.prototype, name, {
            configurable: true,
            get: function () {
                if (this.type !== 'video/broadcast') {
                    return other && other.get ? other.get.call(this) : undefined;
                }
                // the setup itself asks for the functions
                if (this._vdrBroadcastSetup) {
                    return undefined;
                }
                this._vdrBroadcastSetup = true;
                addNodeFunctions(this);
                addBroadcastFunctions(this);
                return this[name];
            },
            set: function (value) {
                Object.defineProperty(this, name, { value: value, writable: true, configurable: true, enumerable: true });
            }
        });
    });
})();

// Playback status reported by VDR: the position of the displayed picture, buffering
// and the end of the video. The transparent video in the browser runs independently.
function VdrStatus() {
    this.base = 0;            // position of the (re)start in ms
    this.elapsed = -1;        // ms since the (re)start, reported by VDR, -1 = unknown
    this.waitReset = false;   // after a seek/resume, ignore the status of the old stream
    this.state = -1;
    this.active = false;
    this.running = false;     // VDR reported this stream as not ended
}

VdrStatus.prototype.restart = function (positionMs) {
    this.base = positionMs;
    this.waitReset = this.elapsed >= 0;
};

// returns false if the status belongs to the previous stream
VdrStatus.prototype.update = function (position, state) {
    // A new stream takes over the player of the previous one, and until VDR has
    // reset it, VDR still reports that one: an ENDED before the stream ever ran
    // is the end of the previous video. VDR reports a reset player as playing.
    if (state === VDR_STATE_ENDED && !this.running) {
        return false;
    }
    this.running = true;

    if (this.waitReset) {
        if (position >= 0 && position >= this.elapsed) {
            this.elapsed = position;
            return false;
        }
        this.waitReset = false;
    }

    this.elapsed = position;
    this.active = true;
    return true;
};

VdrStatus.prototype.position = function () {
    return (this.active && this.elapsed >= 0 && !this.waitReset) ? this.base + this.elapsed : -1;
};

// the media element which gets the status of VDR
window._vdrActiveMedia = null;
window._vdrPlayerStatus = function (position, state) {
    if (window._vdrActiveMedia) {
        window._vdrActiveMedia(position, state);
    }
};

const VDR_STATE_PLAYING = 0;
const VDR_STATE_BUFFERING = 2;
const VDR_STATE_ENDED = 3;

function addVideoNodeTypeObject(node, originalUrl) {
    // The application may set a new data at the same object for the next video.
    // Replace the functions and ignore the events of the previous internal video.
    // HbbTV: the running video stops, the next one starts with play().
    if (node._vdrManaged) {
        if (!node._vdrStopped) {
            console.log("window.cefStopVideo()");
            window.cefStopVideo();
        }

        let old = node.querySelector('video');
        if (old) {
            old._vdrDead = true;
            old.pause();
            old.removeAttribute('src');
            old.load();
        }

        delete node.play;
        delete node.stop;
        delete node.seek;
    }
    node._vdrManaged = true;
    window.addComponentFunctions(node, false);

    // HbbTV/CEA-2014: call the intrinsic handler and dispatch the DOM event
    function notifyPlayState() {
        if (typeof node.onPlayStateChange === 'function') {
            try {
                node.onPlayStateChange(node.playState);
            } catch (e) {
                console.error(e);
            }
        }

        let playerEvent = new Event('PlayStateChange');
        playerEvent.state = node.playState;
        node.dispatchEvent(playerEvent);
    }

    let video = document.createElement('video');
    let vdr = new VdrStatus();
    node._vdrEnded = false;

    function onVdrStatus(position, state) {
        if (node._vdrStopped || video._vdrDead || !vdr.update(position, state)) {
            return;
        }

        let pos = vdr.position();
        if (pos >= 0) {
            node.playPosition = pos;
            if (typeof node.onPlayPositionChanged === 'function') {
                node.onPlayPositionChanged(pos);
            }
            let event = new Event('PlayPositionChanged');
            event.position = pos;
            node.dispatchEvent(event);
        }

        if (state === vdr.state) {
            return;
        }
        vdr.state = state;

        if (state === VDR_STATE_ENDED && !node._vdrEnded) {
            node._vdrEnded = true;
            if (!video.paused) {
                video.pause();
            }
            node.playState = _VDR_PLAY_STATES.finished;
            notifyPlayState();
            window.stop_video_quirk();
        } else if (state === VDR_STATE_BUFFERING && node.playState === _VDR_PLAY_STATES.playing) {
            node.playState = _VDR_PLAY_STATES.buffering;
            notifyPlayState();
        } else if (state === VDR_STATE_PLAYING && node.playState === _VDR_PLAY_STATES.buffering) {
            node.playState = _VDR_PLAY_STATES.playing;
            notifyPlayState();
        }
    }

    video.type = "video/webm";
    // video.autoplay = false;
    video.style = 'top:0px; left:0px; width:100%; height:100%;';
    video.preload = "auto";

    // start the stream with play(), also again after stop() or an error
    function startStream() {
        node._vdrStopped = false;
        node._vdrEnded = false;
        vdr = new VdrStatus();
        window._vdrActiveMedia = onVdrStatus;
        node._vdrResetComponents();
        node.playState = _VDR_PLAY_STATES.connecting;
        notifyPlayState();

        (async () => {
            let mpdStart = await checkMpd(originalUrl);
            window._vdrVideoError = undefined;
            let newUrl = window.cefStreamVideo(originalUrl, document.cookie, document.referrer, navigator.userAgent, mpdStart);
            if (!newUrl) {
                startFailed();
                return;
            }
            video.src = newUrl;
            video.load();
            video.play().catch((e) => {
                console.log(e.message);
            });
        })();
    }

    // the transcoder can't play the url: the error state, play() tries again
    function startFailed() {
        console.log("Unable to start the video " + originalUrl);
        node._vdrStopped = true;
        if (window._vdrActiveMedia === onVdrStatus) {
            window._vdrActiveMedia = null;
        }
        // the reason told by the transcoder, or: content not available
        node.error = window._vdrVideoError === undefined ? 5 : window._vdrVideoError;
        node.playState = _VDR_PLAY_STATES.error;
        notifyPlayState();
    }

    // HbbTV: speed and onPlaySpeedChanged tell the speed which is really used
    function changeSpeed(speed) {
        if (node.speed === speed) {
            return;
        }
        node.speed = speed;

        if (typeof node.onPlaySpeedChanged === 'function') {
            try {
                node.onPlaySpeedChanged(speed);
            } catch (e) {
                console.error(e);
            }
        }

        let event = new Event('PlaySpeedChanged');
        event.speed = speed;
        node.dispatchEvent(event);
    }

    // Only pause and normal speed are supported: VDR gets the stream in real time.
    // The applications use seek() for other speeds.
    Object.defineProperty(node, 'playSpeeds', { configurable: true, get: () => [0, 1] });

    node.play = function (speed) {
        console.log("Node Play Speed " + speed);
        speed = (speed === undefined) ? 1 : Number(speed);

        if (speed !== 0 && speed !== 1) {
            console.log("Play speed " + speed + " is not supported");
            return false;
        }

        // the application has set a new data (maybe the same url again), the object isn't
        // set up for it yet
        if (isNewObjectData(node)) {
            node._vdrPendingSpeed = speed;
            return true;
        }

        if (node._vdrStopped) {
            if (speed === 1) {
                startStream();
                changeSpeed(1);
            }
            return true;
        }

        if (speed === 0) {
            setTimeout(() => {
                console.log("window.cefPauseVideo()");
                window.cefPauseVideo();

                video.pause();
                node.playState = _VDR_PLAY_STATES.paused;
                changeSpeed(0);
            }, 0);
        } else {
            setTimeout(() => {
                if (node.playState === _VDR_PLAY_STATES.paused) {
                    // the position shown by VDR (or of the last seek), not of the transparent video
                    let position = node.playPosition || 0;
                    console.log("window.cefResumeVideo()");
                    window.cefResumeVideo(String(position / 1000));
                    vdr.restart(position);
                }

                node.playState = _VDR_PLAY_STATES.playing;
                changeSpeed(1);
                video.play()
                    .then((v) => {
                        window.start_video_quirk();
                    })
                    .catch((e) => {
                        console.error(e.message);
                        node.error = 5;
                    });
            }, 0);
        }
        return true;
    };

    node.stop = function () {
        console.log("Node Stop ");
        node._vdrPendingSpeed = undefined;

        if (node._vdrStopped) {
            // nothing runs (stopped, error): don't stop the video of another object
            if (node.playState !== _VDR_PLAY_STATES.stopped) {
                node.playState = _VDR_PLAY_STATES.stopped;
                notifyPlayState();
            }
            return true;
        }

        console.log("window.cefStopVideo()");
        window.cefStopVideo();

        // The events of the internal video (pause, emptied, ...) must not change
        // the state anymore. Don't replace any element: the application keeps its
        // reference to this object, and a replaced object would be detected as new
        // video by the MutationSummary.
        node._vdrStopped = true;
        if (window._vdrActiveMedia === onVdrStatus) {
            window._vdrActiveMedia = null;
        }

        video.pause();
        video.removeAttribute('src'); // empty source
        video.load();

        node.playState = _VDR_PLAY_STATES.stopped;
        node.playPosition = 0;
        node.speed = 0;

        notifyPlayState();

        window.stop_video_quirk();
        return true;
    }

    node.seek = function (posInMs) {
        if (node._vdrStopped) {
            return false;
        }

        console.log("Node seek video " + video.currentTime + ", node " + node.playPosition + " --> " + posInMs + " ==> " + (posInMs / 1000));

        console.log("window.cefSeekVideo()");
        window.cefSeekVideo(String(posInMs / 1000));
        vdr.restart(posInMs);
        node._vdrEnded = false;

        video.currentTime = posInMs / 1000;
        node.playPosition = posInMs;

        console.log("Node nach seek video " + video.currentTime + ", node " + node.playPosition + " --> " + posInMs);
    }

    video && video.addEventListener && video.addEventListener('playing', function () {
        console.log("Video event playing");

        if (node._vdrStopped || video._vdrDead) {
            return;
        }

        node.playState = _VDR_PLAY_STATES.playing;
        notifyPlayState();

        window.start_video_quirk();

    }, false);

    video && video.addEventListener && video.addEventListener('pause', function () {
        console.log("Video event pause");

        if (node._vdrStopped || video._vdrDead || node._vdrEnded || node.playState === _VDR_PLAY_STATES.error) {
            return;
        }

        // the transparent video ended before VDR has shown the end
        if (vdr.active && video.ended) {
            return;
        }

        node.playState = _VDR_PLAY_STATES.paused;
        notifyPlayState();
    }, false);

    video && video.addEventListener && video.addEventListener('ended', function () {
        console.log("Video event ended");

        if (node._vdrStopped || video._vdrDead || node._vdrEnded) {
            return;
        }

        // VDR reports the real end of the video
        if (vdr.active) {
            return;
        }

        node.playState = _VDR_PLAY_STATES.finished;
        notifyPlayState();

        window.stop_video_quirk();

    }, false);

    video && video.addEventListener && video.addEventListener('error', function (e) {
        console.log("Video event error");

        if (node._vdrStopped || video._vdrDead) {
            return;
        }

        node.playState = _VDR_PLAY_STATES.error;
        node.error = 0; // 0 - A/V format not supported
        notifyPlayState();
    }, false);

    video && video.addEventListener && video.addEventListener('durationchange', () => {
        console.log("Video event durationchange to " + video.duration);
        node.duration = video.duration * 1000;
        // playTime is the duration of the A/V object in ms
        node.playTime = isFinite(video.duration) ? Math.floor(video.duration * 1000) : 0;
    }, false);

    video && video.addEventListener && video.addEventListener('timeupdate', function () {
        // console.log("Event timeupdate video " + video.currentTime + ", node " + node.playPosition);
        // console.log("Duration: " + node.duration + ", time: " + video.currentTime + ", left " + (node.duration - video.currentTime));

        // the position reported by VDR is used, if available. After a seek or a
        // resume VDR reports no position for a moment, the last one stays valid.
        if (vdr.position() >= 0 || vdr.active) {
            return;
        }

        var pos = Math.floor(video.currentTime * 1000);
        node.playPosition = pos;
        if (typeof node.onPlayPositionChanged === 'function') {
            node.onPlayPositionChanged(pos);
        }

        var playerEvent = new Event('PlayPositionChanged');
        playerEvent.position = pos;
        node.dispatchEvent(playerEvent);
    }, false);

    video && video.addEventListener && video.addEventListener('seeked', function () {
        console.log("Event seek video " + video.currentTime + ", node " + node.playPosition);

        // seek() has set the position, the transparent video may not have reached it
        // (e.g. while it is loading)
        var pos = node.playPosition;
        if (node.onPlayPositionChanged) {
            node.onPlayPositionChanged(pos);
        } else {
            var playerEvent = new Event('PlayPositionChanged');
            playerEvent.position = pos;
            node.dispatchEvent(playerEvent);
        }
    }, false);

    video && video.addEventListener && video.addEventListener('loadedmetadata', function () {
        console.log("Video loaded metadata, duration " + video.duration);
    }, false);

    console.log("video.duration: " + video.duration);

    // delete all children
    node.innerHTML = "";

    window.addVideoOverlay(node);

    node.playTime = 0;
    node.error = -1;
    node.type = "video/webm";
    node.data = "http://gibbet.nix"; // url;
    if (!/^https?:\/\/gibbet\.nix\/?$/.test(originalUrl)) {
        node.setAttribute("olddata", originalUrl);
    }
    node.style.visibility = 'hidden';

    node.append(video);

    // HbbTV: the object is stopped until play()
    let previousState = node.playState;
    node._vdrStopped = true;
    node.playState = _VDR_PLAY_STATES.stopped;
    node.playPosition = 0;
    node.speed = 0;
    if (previousState !== undefined && previousState !== _VDR_PLAY_STATES.stopped) {
        notifyPlayState();
    }

    let pendingSpeed = node._vdrPendingSpeed;
    delete node._vdrPendingSpeed;
    if (pendingSpeed === 1) {
        node.play(1);
    }
}

// the end of the transparent video, "ended" of the element may tell the one of VDR
function _vdrNativeEnded(video) {
    return Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'ended').get.call(video);
}

function _vdrDispatch(video, type) {
    let event = new Event(type);
    event._vdrSynthetic = true;
    video.dispatchEvent(event);
}

// status of VDR for a HTML5 video element
function html5VdrStatus(video, position, state) {
    let vdr = video._vdrStatus;
    if (!vdr || !vdr.update(position, state)) {
        return;
    }

    // the transparent video may end before the real video, keep the time running
    if (_vdrNativeEnded(video) && state === VDR_STATE_PLAYING) {
        _vdrDispatch(video, 'timeupdate');
    }

    if (state === vdr.state) {
        return;
    }
    let previous = vdr.state;
    vdr.state = state;

    if (state === VDR_STATE_ENDED && !video._vdrEnded) {
        let pauseHidden = video._vdrPauseHidden;
        video._vdrPauseHidden = false;
        video._vdrEnded = true;
        if (!video.paused) {
            video.pause();
        } else if (pauseHidden) {
            // the transparent video has ended earlier
            _vdrDispatch(video, 'pause');
        }
        _vdrDispatch(video, 'ended');
        window.stop_video_quirk();
    } else if (state === VDR_STATE_BUFFERING) {
        _vdrDispatch(video, 'waiting');
    } else if (state === VDR_STATE_PLAYING && previous === VDR_STATE_BUFFERING) {
        _vdrDispatch(video, 'playing');
    }
}

// The transparent video ends after its own duration, maybe before VDR has shown the
// end of the real video. Hide its 'pause' and 'ended' events from the application
// (capture phase at window runs before all listeners at the element). html5VdrStatus
// sends them with the end of the real video.
['pause', 'ended'].forEach((type) => {
    window.addEventListener(type, (e) => {
        let t = e.target;
        if (e._vdrSynthetic || !t || !t._vdrStatus || t._vdrEnded) {
            return;
        }

        if (t._vdrStatus.active && _vdrNativeEnded(t)) {
            if (type === 'pause') {
                t._vdrPauseHidden = true;
            }
            e.stopImmediatePropagation();
        }
    }, true);
});

// A seek back after the end of the transparent video: it has to run again.
window._vdrSeekAfterEnd = function (video) {
    if (video._vdrPauseHidden) {
        video._vdrPauseHidden = false;
        video.play().catch(() => {});
    }
};

// The HTML5 video element VDR plays the video of (see addVideoNodeTypeVideo).
function _vdrIsActiveVideo(video) {
    return window._vdrActiveVideo === video;
}

function _vdrStopActiveVideo(reason) {
    console.log("Stop the video: " + reason);
    window._vdrActiveVideo = null;
    window.stop_video_quirk();
    console.log("window.cefStopVideo()");
    window.cefStopVideo();
}

// --- for html5video.js ---

// the start position of a live stream (seconds)
window._vdrHtml5Ready = (url) => checkMpd(url);

window._vdrHtml5Attach = function (video, position) {
    video._vdrStatus = new VdrStatus();
    video._vdrStatus.base = position * 1000;
    video._vdrEnded = false;
    video._vdrPauseHidden = false;
    window._vdrActiveVideo = video;
    window._vdrActiveMedia = (pos, state) => html5VdrStatus(video, pos, state);
    return window._vdrActiveMedia;
};

window._vdrStopHtml5 = function (video) {
    if (_vdrIsActiveVideo(video)) {
        _vdrStopActiveVideo("the application ended the video");
    }
};

// ZDF leaves its player by pausing the video and moving to another route, the
// video element stays. On a TV the pages then cover the paused video; here VDR
// kept showing it and the video quirk kept the pages hidden, so the application
// was gone until the next video. Stop the video once the player is left.
// Only the new interface (new-hbbtv.zdf.de) has routes. The old one (/zdfm3/) removes
// its video, there a paused video must not be stopped.
function _vdrZdfInPlayer() {
    return document.location.pathname.startsWith("/video/");
}

function _vdrZdfCheckLeftPlayer() {
    let video = window._vdrActiveVideo;
    if (!video || !video.paused || _vdrZdfInPlayer()) {
        return;
    }

    if (!document.location.hostname.endsWith("new-hbbtv.zdf.de") || !_vdrZdfQuirks()) {
        return;
    }

    _vdrStopActiveVideo("ZDF left the player");
}

// The route changes before or after the pause, check after both.
(function () {
    let check = () => setTimeout(_vdrZdfCheckLeftPlayer, 500);
    for (const name of ['pushState', 'replaceState']) {
        let original = history[name];
        history[name] = function () {
            let result = original.apply(this, arguments);
            check();
            return result;
        };
    }
    window.addEventListener('popstate', check);
})();

function addVideoNodeTypeVideo(node, url) {
    let video = node;

    // a new video, a new status
    node._vdrStatus = new VdrStatus();
    node._vdrEnded = false;
    node._vdrPauseHidden = false;
    window._vdrActiveMedia = (position, state) => html5VdrStatus(node, position, state);

    // ZDF inserts a new video element for the next video and only then empties
    // the old one. The old element's events must not act on VDR any more: its
    // 'abort' stopped the video that had just been started on the new one.
    window._vdrActiveVideo = node;

    // ZDF reuses the video element for the next video. Register the listeners
    // only once, they use the current url.
    node._vdrUrl = url;
    if (node._vdrListeners) {
        return;
    }
    node._vdrListeners = true;
    window.addHtml5TrackFunctions(node);
    window._vdrLimitPlaybackRate(node);

    // currentTime is the position of the picture displayed by VDR, if known
    const currentTime = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'currentTime');
    Object.defineProperty(node, 'currentTime', {
        configurable: true,
        get: function () {
            let pos = node._vdrStatus ? node._vdrStatus.position() : -1;
            if (pos >= 0) {
                node._vdrTime = pos / 1000;
                return node._vdrTime;
            }
            // after a seek VDR reports no position for a moment: the target, not the
            // time of the transparent video (it may not be seekable)
            if (node._vdrStatus && node._vdrStatus.active && node._vdrTime !== undefined) {
                return node._vdrTime;
            }
            return currentTime.get.call(node);
        },
        set: function (value) {
            if (node._vdrStatus) {
                node._vdrStatus.restart(value * 1000);
                node._vdrEnded = false;
            }
            node._vdrTime = Number(value);

            // the seek with the requested position, the 'seeked' event of the
            // transparent video may report another one
            node._vdrSeekSent = true;
            console.log("window.cefSeekVideo()");
            window.cefSeekVideo(String(value));

            currentTime.set.call(node, value);
            window._vdrSeekAfterEnd(node);
        }
    });

    // check if source element exists
    let videoSrc = video;
    let videoSrcElementArr = video.getElementsByTagName('source');

    if (videoSrcElementArr && videoSrcElementArr.length > 0) {
        videoSrc = videoSrcElementArr[0];
    }

    // videoSrc.src = url;
    // video.type = "video/webm";

    /*
    abort 	        Fires when the loading of an audio/video is aborted
    canplay 	    Fires when the browser can start playing the audio/video
    canplaythrough 	Fires when the browser can play through the audio/video without stopping for buffering
    durationchange(*)	Fires when the duration of the audio/video is changed
    emptied 	    Fires when the current playlist is empty
    ended(*)        Fires when the current playlist is ended
    error(*)        Fires when an error occurred during the loading of an audio/video
    loadeddata 	    Fires when the browser has loaded the current frame of the audio/video
    loadedmetadata(*)	Fires when the browser has loaded meta data for the audio/video
    loadstart 	    Fires when the browser starts looking for the audio/video
    pause(*)        Fires when the audio/video has been paused
    play 	        Fires when the audio/video has been started or is no longer paused
    playing(*) 	    Fires when the audio/video is playing after having been paused or stopped for buffering
    progress 	    Fires when the browser is downloading the audio/video
    ratechange(*)   Fires when the playing speed of the audio/video is changed
    seeked(*)        Fires when the user is finished moving/skipping to a new position in the audio/video
    seeking 	    Fires when the user starts moving/skipping to a new position in the audio/video
    stalled 	    Fires when the browser is trying to get media data, but data is not available
    suspend 	    Fires when the browser is intentionally not getting media data
    timeupdate(*)   Fires when the current playback position has changed
    volumechange 	Fires when the volume has been changed
    waiting         Fires when the video stops because it needs to buffer the next frame
    */

    video && video.addEventListener && video.addEventListener('abort', function (e) {
        console.log("video tag abort: " + video.playState + ", src = " + video.src);
        if (!_vdrIsActiveVideo(video)) {
            return;
        }

        if (video.src.includes("_muted_onl")) {
            console.log("Abort fake video -> cefStopVideo");
            window.cefStopVideo();
        } else if (video.src === "") {
            _vdrStopActiveVideo("the application emptied the video");
        } else if (video.src.includes("http://localhost")) {
            e.stopPropagation();
        }
    }, false);

    video && video.addEventListener && video.addEventListener('canplay', function () {
        console.log("video tag canplay: " + video.playState);
    }, false);

    video && video.addEventListener && video.addEventListener('canplaythrough', function () {
        console.log("video tag canplaythrough: " + video.playState);
    }, false);

    video && video.addEventListener && video.addEventListener('emptied', function () {
        console.log("video tag emptied: " + video.playState);
    }, false);

    video && video.addEventListener && video.addEventListener('loadeddata', function () {
        console.log("video tag loadeddata: " + video.playState);
    }, false);

    video && video.addEventListener && video.addEventListener('loadstart', function () {
        console.log("video tag loadstart: " + video.playState);
    }, false);

    video && video.addEventListener && video.addEventListener('play', function () {
        console.log("video tag play: " + video.playState);
        if (node._vdrUrl !== videoSrc.src) {
            if (videoSrc.src.includes("_muted_onl")) {
                videoSrc.src = "";
            } else {
                node._vdrOwnSrc = node._vdrUrl;
                videoSrc.src = node._vdrUrl;
                window.start_video_quirk();
            }
        }
    }, false);

    video && video.addEventListener && video.addEventListener('progress', function () {
        console.log("video tag progress: " + video.playState);
    }, false);

    video && video.addEventListener && video.addEventListener('seeking', function () {
        console.log("video tag seeking: " + video.playState);
    }, false);

    video && video.addEventListener && video.addEventListener('stalled', function () {
        console.log("video tag stalled: " + video.playState);
    }, false);

    video && video.addEventListener && video.addEventListener('suspend', function () {
        console.log("video tag suspend: " + video.playState);
    }, false);

    video && video.addEventListener && video.addEventListener('volumechange', function () {
        console.log("video tag volumechange: " + video.playState);
    }, false);

    video && video.addEventListener && video.addEventListener('waiting', function () {
        console.log("video tag waiting: " + video.playState);
    }, false);

    video && video.addEventListener && video.addEventListener('durationchange', () => {
        console.log("video tag durationchange");
    }, false);

    video && video.addEventListener && video.addEventListener('timeupdate', function () {
        // console.log("video tag timeupdate");
    }, false);

    video && video.addEventListener && video.addEventListener('ratechange', function () {
        console.log("video tag ratechange");
    }, false);

    video && video.addEventListener && video.addEventListener('loadedmetadata', function () {
        console.log("video tag loadedmetadata, duration " + video.duration);
    }, false);

    video && video.addEventListener && video.addEventListener('ended', function () {
        console.log("video tag ended: " + video.playState);
        if (!_vdrIsActiveVideo(video)) {
            return;
        }
        window.stop_video_quirk();
    }, false);


    video && video.addEventListener && video.addEventListener('playing', function (e) {
        console.log("video tag playing: " + video.playState);
        if (e._vdrSynthetic || !_vdrIsActiveVideo(video)) {
            return;
        }

        if (video.playState === _VDR_PLAY_STATES.paused) {
            let position = video.currentTime;
            console.log("window.cefResumeVideo()");
            window.cefResumeVideo(String(position));
            video._vdrStatus.restart(position * 1000);
        } else {
            console.log("window.cefUnfreezeVideo()");
            window.cefUnfreezeDevice();
        }

        video.playState = _VDR_PLAY_STATES.playing;
    }, false);

    video && video.addEventListener && video.addEventListener('pause', function (e) {
        console.log("video tag pause");
        video.playState = _VDR_PLAY_STATES.paused;
        if (e._vdrSynthetic || !_vdrIsActiveVideo(video)) {
            return;
        }
        console.log("window.cefPauseVideo()");
        window.cefPauseVideo();
        _vdrZdfCheckLeftPlayer();
    }, false);

    video && video.addEventListener && video.addEventListener('error', function (e) {
        console.log("error, URL: " + video.src);
        console.log("error, NEW: " + node._vdrUrl);
        console.log("Identisch: " + (video.src === node._vdrUrl));

        if (video.src !== node._vdrUrl || video.src.endsWith(".mpd")) {
            e.stopPropagation();
        }

        if (!_vdrIsActiveVideo(video)) {
            return;
        }

        // The application emptied the source to end the video (3sat on Back).
        // An empty src reads back as the page's URL, so this looked like a
        // video the browser cannot play and the transparent video was started
        // again - VDR played on behind the page until the next video.
        let attr = videoSrc.getAttribute('src');
        if (attr === null || attr === '') {
            _vdrStopActiveVideo("the application emptied the video");
            return;
        }

        // The browser can't play the original url (e.g. H.264 or a manifest), VDR plays
        // it already. Only an error of the transparent video ends the video.
        if (node._vdrUrl && video.src !== node._vdrUrl && !video.src.includes("_muted_onl")) {
            node._vdrOwnSrc = node._vdrUrl;
            videoSrc.src = node._vdrUrl;
            window.start_video_quirk();

            return;
        }

        console.log("video tag error: video.PlayState=" + video.playState);
        // if (video.playState === _VDR_PLAY_STATES.error) {
        console.log("window.cefStopVideo()");
        window.cefStopVideo();
        // }
    }, true);


    video && video.addEventListener && video.addEventListener('seeked', function () {
        console.log("video tag seeked" + video.currentTime);

        // currentTime has sent the seek already
        if (node._vdrSeekSent) {
            node._vdrSeekSent = false;
            return;
        }

        console.log("window.cefSeekVideo()");
        window.cefSeekVideo(String(video.currentTime));
    }, false);

    console.log("video.duration: " + video.duration);

    /*
    setTimeout(() => {
        video.load();
        video.play();
    }, 0);
    */
}


// Applications set a new data at an existing object for the next video
function checkChangedObjectData(summary) {
    if (summary.attributeChanged === undefined || summary.attributeChanged.data === undefined) {
        return;
    }

    summary.attributeChanged.data.forEach((node) => {
        if (node.nodeName.toUpperCase() === 'OBJECT' && isNewObjectData(node)) {
            console.log("checkChangedObjectData: new data " + node.data);
            checkSingleObjectNode(node);
        }
    });
}

// ZDF sets a new src at the existing video element for the next video
function checkChangedVideoSrc(summary) {
    if (summary.attributeChanged === undefined || summary.attributeChanged.src === undefined) {
        return;
    }

    if (!document.location.toString().includes("hbbtv.zdf.de") || !_vdrZdfQuirks()) {
        return;
    }

    summary.attributeChanged.src.forEach((node) => {
        if (node.nodeName.toUpperCase() !== 'VIDEO' || !node.src) {
            return;
        }

        // ignore the changes done by this script
        if (node.src === node._vdrOwnSrc || node.src.startsWith("http://localhost/movie/")) {
            return;
        }

        console.log("checkChangedVideoSrc: new src " + node.src);
        node.data = undefined;
        checkSingleObjectNode(node);
    });
}

function checkPositionObjectNode(summary) {
    // collect all nodes
    let nodeSet = new Set();

    for (const attribute of ['width', 'height', 'left', 'top', 'style']) {
        if (summary.attributeChanged !== undefined) {
            let arr = summary.attributeChanged[attribute];
            if (arr !== undefined) {
                for (let i = 0; i < arr.length; ++i) {
                    nodeSet.add(arr[i]);
                }
            }
        }
    }

    nodeSet.forEach(node => {
        if ((node.type === 'video/mpeg4') ||             // mpeg4 video
            (node.type === 'video/mp4') ||               // h.264 video
            (node.type === 'audio/mp4') ||               // aac audio
            (node.type === 'audio/mpeg') ||              // mp3 audio
            (node.type === 'application/dash+xml') ||    // mpeg-dash
            (node.type === 'video/mpeg') ||              // ts
            (node.type === 'video/broadcast') ||         // TV
            (node.type === 'video/webm')) {              // webm

            console.log("checkPositionObjectNode: promoteVideoSize");
            promoteVideoSize(node);
        }
    })
}

function checkAddedObjectNode(summaries) {
    if (summaries.added.length === 0) {
        return;
    }

    // several objects may be added at once
    summaries.added.forEach((node) => checkSingleObjectNode(node));
}

// A removed A/V object ends its video, like on a TV. A moved object (reparented) keeps it.
function checkRemovedObjectNode(summary) {
    if (!summary.removed) {
        return;
    }

    summary.removed.forEach((node) => {
        if (node._vdrManaged && !node._vdrStopped && typeof node.stop === 'function') {
            console.log("checkRemovedObjectNode: stop the video of the removed object");
            node.stop();
        } else if (_vdrIsActiveVideo(node)) {
            // the same for a HTML5 video element, nothing else ends its video
            if (node._vdrHtml5) {
                window._vdrHtml5.release(node);
            } else {
                _vdrStopActiveVideo("the video element was removed");
            }
        }
    });
}

function checkSingleObjectNode(node) {
    if (node.type === 'video/broadcast') {
        console.log("Found TV on node: " + node);
        window.addVideoOverlay(node);

        addNodeFunctions(node);
        addBroadcastFunctions(node);
        promoteVideoSize(node);
    } else if ((node.type === 'video/mpeg4') ||             // mpeg4 video
        (node.type === 'video/mp4') ||               // h.264 video
        (node.type === 'audio/mp4') ||               // aac audio
        (node.type === 'audio/mpeg') ||              // mp3 audio
        (node.type === 'application/dash+xml') ||    // mpeg-dash
        (node.type === 'video/mpeg')) {              // mpeg-ts
        console.log("Found Video on node: " + node);
        console.log("Video URL: " + node.getAttribute('data'));
        console.log("Node HTML: " + node.outerHTML);

        let location = document.location.toString();
        let checkVideoTag = location.includes("hbbtv.zdf.de") && _vdrZdfQuirks();

        if (node.nodeName.toUpperCase() === 'object'.toUpperCase()) {
            console.log("node.data = " + node.data);
            // an object without data gets it later (attribute change)
            if (isNewObjectData(node)) {
                addVideoNodeTypeObject(node, node.data);
                addNodeFunctions(node);
                promoteVideoSize(node);
            }
        } else if (node.nodeName.toUpperCase() === 'video'.toUpperCase() && checkVideoTag) {
            (async() => {
                // ZDF inserts a video node itself
                console.log("node.data = " + node.data);
                console.log("node.type = " + node.type);
                console.log("node.src = " + node.src);

                // the final url is base64 encoded, to prevent starting a dash player
                if (node.src.includes("http://localhost/encoded/")) {
                    let url = node.src.substring(node.src.indexOf("http://localhost/encoded/") + "http://localhost/encoded/".length);
                    url = atob(url.substring(0, url.length - 4));
                    if (url.startsWith("//")) {
                        // scheme relative url
                        url = document.location.protocol + url;
                    }
                    node.data = node.src;
                    node._vdrOwnSrc = url;
                    node.src = url;
                }

                if (node.src.includes("_muted_onl")) {
                    // it's a fake video
                    // console.log("Ignore fake video");
                    // return;
                }

                if (node.src.includes("_muted_onl")) {
                    // addVideoNodeTypeVideo(node, node.src, node.src);
                } else if (node.data !== undefined) {
                    console.log("window.cefStreamVideo()");
                    // node.data is the encoded localhost url, the manifest is node.src
                    let mpdStart = await checkMpd(node.src);
                    let newUrl = window.cefStreamVideo(node.src, document.cookie, document.referrer, navigator.userAgent, mpdStart);
                    addVideoNodeTypeVideo(node, newUrl, node.src);
                    promoteVideoSize(node);
                } else if (node.src !== undefined) {
                    console.log("window.cefStreamVideo()");
                    let mpdStart = await checkMpd(node.src);
                    let newUrl = window.cefStreamVideo(node.src, document.cookie, document.referrer, navigator.userAgent, mpdStart);
                    addVideoNodeTypeVideo(node, newUrl, node.src);
                    promoteVideoSize(node);
                }
            })();
        }
    } else if (node.type === 'video/webm') { // webm video
        // RTL changes only data attribute, but not the type
        console.log("node.data = " + node.data);
        if (isNewObjectData(node)) {
            addVideoNodeTypeObject(node, node.data);
            addNodeFunctions(node);
            promoteVideoSize(node);
        }
    } else {
        // ignore all others
        console.log("Ignore type " + node.type);
    }
}

// not a global "ms": WELT declares "var ms" and its start script failed with a SyntaxError
window._vdrMutationSummary = new MutationSummary({
    callback(summaries) {
        summaries.forEach((summary) => {
            console.log(summary);

            checkAddedObjectNode(summary);
            checkRemovedObjectNode(summary);
            checkChangedVideoSrc(summary);
            checkChangedObjectData(summary);
            checkPositionObjectNode(summary);
        });
    },
    queries: [
        {
            element: 'object',
            elementAttributes: 'data type width height left top style',
        },
        {
            element: 'video',
            elementAttributes: 'src',
        },
    ]
});
