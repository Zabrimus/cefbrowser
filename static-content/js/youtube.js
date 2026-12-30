// The website of YouTube for TVs with the remote control of VDR. It handles the arrows and OK
// itself, mse.js plays the videos. Added to the page by the renderer process (youtube.cpp).
(function () {
    'use strict';

    // the keys known by the page, the others are sent as in HbbTV
    const KEYS = { VK_BACK: 27 };

    const hbbtvKey = window.cefKeyPress;
    window.cefKeyPress = function (key) {
        if (!(key in KEYS)) {
            hbbtvKey(key);
            return;
        }
        window[key] = KEYS[key];
        hbbtvKey(key);
    };

    // The video of VDR is behind the page: the elements around the video element (the player,
    // the body) must not cover it with their black background. Only while there is a video,
    // otherwise the live TV would be seen. An attribute: the page sets its classes again.
    const MARK = 'data-vdr-video';
    const style = document.createElement('style');
    style.textContent = '[' + MARK + '] { background: transparent !important; }';

    function update() {
        const root = document.documentElement;
        if (!root) {
            return;
        }
        if (!style.isConnected) {
            root.appendChild(style);
        }

        const parents = new Set();
        for (const video of document.querySelectorAll('video')) {
            if (video._vdrMse && video._vdrMse._started) {
                for (let node = video; node; node = node.parentElement) {
                    parents.add(node);
                }
            }
        }
        for (const node of document.querySelectorAll('[' + MARK + ']')) {
            if (!parents.has(node)) {
                node.removeAttribute(MARK);
            }
        }
        for (const node of parents) {
            if (!node.hasAttribute(MARK)) {
                node.setAttribute(MARK, '');
            }
        }
    }
    setInterval(update, 200);
})();
