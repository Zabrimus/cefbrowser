// Videos with DRM (cefbrowser --drmcommand)
//
// cefbrowser replaces the manifest of a video with DRM by the one of a free video. The
// player still asks for the DRM system the application has configured, and would give up
// without it. Only then it gets one which can do nothing: the free video needs no keys.
(function () {
    'use strict';

    if (window._vdrDrm || typeof navigator.requestMediaKeySystemAccess !== 'function') {
        return;
    }
    window._vdrDrm = true;

    const nativeAccess = navigator.requestMediaKeySystemAccess.bind(navigator);
    const nativeSetMediaKeys = HTMLMediaElement.prototype.setMediaKeys;

    // has cefbrowser just replaced a manifest?
    const replaced = () => fetch(location.origin + '/__vdrdrm__/active', { cache: 'no-store', credentials: 'omit' })
        .then((r) => r.text()).then((t) => t === '1').catch(() => false);

    class FreeSession extends EventTarget {
        constructor() {
            super();
            this.sessionId = '';
            this.expiration = NaN;
            this.keyStatuses = new Map();
            this.closed = new Promise((resolve) => { this._closed = resolve; });
        }
        generateRequest() { return Promise.resolve(); }
        load() { return Promise.resolve(false); }
        update() { return Promise.resolve(); }
        remove() { return Promise.resolve(); }
        close() { this._closed('closed-by-application'); return Promise.resolve(); }
    }

    class FreeMediaKeys {
        createSession() { return new FreeSession(); }
        setServerCertificate() { return Promise.resolve(true); }
        getStatusForPolicy() { return Promise.resolve('usable'); }
    }

    class FreeAccess {
        constructor(keySystem, configuration) {
            this.keySystem = keySystem;
            this._configuration = configuration;
        }
        getConfiguration() { return this._configuration; }
        createMediaKeys() { return Promise.resolve(new FreeMediaKeys()); }
    }

    navigator.requestMediaKeySystemAccess = function (keySystem, configurations) {
        return nativeAccess(keySystem, configurations).catch((error) => replaced().then((free) => {
            if (!free) {
                throw error;
            }

            const c = configurations[0] || {};
            return new FreeAccess(keySystem, {
                label: c.label || '',
                initDataTypes: c.initDataTypes || ['cenc'],
                audioCapabilities: c.audioCapabilities || [],
                videoCapabilities: c.videoCapabilities || [],
                distinctiveIdentifier: 'not-allowed',
                persistentState: 'not-allowed',
                sessionTypes: c.sessionTypes || ['temporary'],
            });
        }));
    };

    HTMLMediaElement.prototype.setMediaKeys = function (keys) {
        if (keys instanceof FreeMediaKeys) {
            this._vdrFreeKeys = keys;
            return Promise.resolve();
        }
        if (!keys && this._vdrFreeKeys) {
            this._vdrFreeKeys = null;
            return Promise.resolve();
        }
        return nativeSetMediaKeys.call(this, keys);
    };

    // the same question with the Media Capabilities API
    if (navigator.mediaCapabilities && typeof navigator.mediaCapabilities.decodingInfo === 'function') {
        const decodingInfo = navigator.mediaCapabilities.decodingInfo.bind(navigator.mediaCapabilities);
        navigator.mediaCapabilities.decodingInfo = async function (config) {
            const drm = config && config.keySystemConfiguration;
            if (!drm || !(await replaced())) {
                return decodingInfo(config);
            }

            const clear = Object.assign({}, config);
            delete clear.keySystemConfiguration;
            const info = await decodingInfo(clear);

            const capability = (c, type) => c ? [{ contentType: type.contentType, robustness: c.robustness || '' }] : [];
            const access = info.supported ? new FreeAccess(drm.keySystem, {
                label: '',
                initDataTypes: [drm.initDataType || 'cenc'],
                audioCapabilities: config.audio ? capability(drm.audio || {}, config.audio) : [],
                videoCapabilities: config.video ? capability(drm.video || {}, config.video) : [],
                distinctiveIdentifier: 'not-allowed',
                persistentState: 'not-allowed',
                sessionTypes: drm.sessionTypes || ['temporary'],
            }) : null;
            return { supported: info.supported, smooth: info.smooth, powerEfficient: info.powerEfficient, configuration: config, keySystemAccess: access };
        };
    }
})();
