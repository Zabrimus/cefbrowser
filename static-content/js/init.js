window._HBBTV_APPURL_ = new Map();

window.HBBTV_POLYFILL_NS = window.HBBTV_POLYFILL_NS || {
};

window.HBBTV_POLYFILL_NS = {
    ...window.HBBTV_POLYFILL_NS, ...{
        keysetSetValueCount: 0,
        streamEventListeners: [],
    }
};

// OIPF DAE 7.13.11.1: the constants of a Channel object. As prototype they aren't part
// of the data of the channel (JSON, loops over the properties).
window._vdrChannelPrototype = Object.create(Object.prototype);
for (const [name, value] of Object.entries({
    TYPE_TV: 0, TYPE_RADIO: 1, TYPE_OTHER: 2,
    ID_ANALOG: 0,
    ID_DVB_C: 10, ID_DVB_S: 11, ID_DVB_T: 12, ID_DVB_SI_DIRECT: 13, ID_DVB_C2: 14, ID_DVB_S2: 15, ID_DVB_T2: 16,
    ID_ISDB_C: 20, ID_ISDB_S: 21, ID_ISDB_T: 22,
    ID_ATSC_T: 30,
    ID_IPTV_SDS: 40, ID_IPTV_URI: 41
})) {
    Object.defineProperty(window._vdrChannelPrototype, name, { value: value, enumerable: false });
}

window._vdrChannel = function (channel) {
    if (channel && typeof channel === 'object') {
        Object.setPrototypeOf(channel, window._vdrChannelPrototype);
    }
    return channel;
};

// each current channel gets them, regardless of who sets it (_dynamic.js, VDR)
(function () {
    let current = window._vdrChannel(window.HBBTV_POLYFILL_NS.currentChannel);
    Object.defineProperty(window.HBBTV_POLYFILL_NS, 'currentChannel', {
        configurable: true,
        enumerable: true,
        get: () => current,
        set: (channel) => { current = window._vdrChannel(channel); }
    });
})();
