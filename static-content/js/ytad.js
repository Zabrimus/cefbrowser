// Skips the advertisements of YouTube: jumps once to the end of each one. Every jump may reset
// the transcoder (mse.js), and mse.js can't handle the duration NaN. Added by youtube.cpp.
(() => {
    'use strict';

    let skippedSource = null;
    let skippedDuration = 0;

    function skip() {
        const video = document.querySelector('.ad-showing') && document.querySelector('video');
        if (!video) {
            skippedSource = null;
            return;
        }
        const source = video._vdrMse || video.src;
        const duration = video.duration;
        if (isFinite(duration) && duration > 0 && (source !== skippedSource || duration !== skippedDuration)) {
            skippedSource = source;
            skippedDuration = duration;
            video.currentTime = duration;
        }
    }

    // The player sets the duration before the first segment, only then mse.js starts the video in
    // VDR: a jump at this moment needs no reset. These events don't bubble, but can be captured.
    for (const type of ['durationchange', 'loadedmetadata', 'play']) {
        window.addEventListener(type, skip, true);
    }

    // if the page marks the advertisement later
    setInterval(skip, 250);
})();
