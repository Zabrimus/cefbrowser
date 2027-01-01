// Skips the advertisements of YouTube: jumps once to the end of each one. Every jump may reset
// the transcoder (mse.js), and mse.js can't handle the duration NaN. Added by youtube.cpp.
(() => {
    'use strict';

    let skipped = null;
    setInterval(() => {
        const video = document.querySelector('.ad-showing') && document.querySelector('video');
        if (!video) {
            skipped = null;
            return;
        }
        const ad = video.src + '|' + video.duration;
        if (isFinite(video.duration) && video.duration > 0 && ad !== skipped) {
            skipped = ad;
            video.currentTime = video.duration;
        }
    }, 500);
})();
