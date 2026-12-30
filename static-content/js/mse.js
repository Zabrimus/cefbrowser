// Media Source Extensions for VDR
//
// The browser can't decode the videos of MSE players (dash.js, hls.js, ...). This
// MediaSource replaces the one of the browser: the appended segments (fragmented MP4)
// are posted to the origin of the page, cefbrowser forwards them to the transcoder,
// which remuxes them to TS for VDR. The media element plays a transparent video,
// its time and state are taken from VDR.
(function () {
    'use strict';

    if (window._vdrMse) {
        return;
    }

    const MSE_PATH = '/__vdrmse__/';
    const SUPPORTED_CODECS = /^(avc1|avc3|hev1|hvc1|mp4a|ac-3|ec-3)(\.|$)/i;
    const RANGE_GAP = 0.1;      // ranges closer than this are merged (seconds)
    // a jump of the media time, the mode 'sequence' closes it (seconds)
    const SEQUENCE_GAP = 0.1;
    const STALE_MARGIN = 1;     // distance of the stale ranges to the seek position (seconds)
    const START_GAP = 1;        // audio and video of a segment start at most this far apart (seconds)
    const TIME_BASE = 10;       // added to the times VDR gets, they must not become negative (seconds)
    const NUDGE = 0.5;          // shorter seeks are attempts of the player to get over a stall (seconds)
    const RETRY_DELAY = 500;    // the transcoder buffer is full (ms)
    const CACHE_SIZE = 64 * 1024 * 1024;    // fragments kept for a seek, all SourceBuffers together
    const CACHE_GAP = 0.25;     // fragments closer than this follow each other (seconds)

    const log = (msg) => console.log('[mse] ' + msg);

    // --- types --------------------------------------------------------------------------

    function isSupportedType(type) {
        if (typeof type !== 'string') {
            return false;
        }

        if (!/^\s*(video|audio)\/mp4\s*(;|$)/i.test(type)) {
            return false;
        }

        const codecs = /codecs\s*=\s*"?([^";]*)"?/i.exec(type);
        if (!codecs) {
            return true;
        }

        return codecs[1].split(',').every((c) => SUPPORTED_CODECS.test(c.trim()));
    }

    // --- time ranges ----------------------------------------------------------------------

    class VdrTimeRanges {
        constructor(ranges) {
            this._r = ranges.map((r) => [r[0], r[1]]);
        }

        get length() {
            return this._r.length;
        }

        _check(i) {
            if (i < 0 || i >= this._r.length) {
                throw new DOMException('Index ' + i + ' out of range', 'IndexSizeError');
            }
        }

        start(i) {
            this._check(i);
            return this._r[i][0];
        }

        end(i) {
            this._check(i);
            return this._r[i][1];
        }
    }

    function addRange(ranges, start, end) {
        if (!(end > start)) {
            return ranges;
        }

        let result = [];
        let s = start, e = end;
        for (const r of ranges) {
            if (r[1] + RANGE_GAP < s || r[0] - RANGE_GAP > e) {
                result.push(r);
            } else {
                s = Math.min(s, r[0]);
                e = Math.max(e, r[1]);
            }
        }
        result.push([s, e]);
        return result.sort((a, b) => a[0] - b[0]);
    }

    function removeRange(ranges, start, end) {
        let result = [];
        for (const r of ranges) {
            if (r[1] <= start || r[0] >= end) {
                result.push(r);
                continue;
            }
            if (r[0] < start) {
                result.push([r[0], start]);
            }
            if (r[1] > end) {
                result.push([end, r[1]]);
            }
        }
        return result;
    }

    function intersectRanges(a, b) {
        let result = [];
        for (const x of a) {
            for (const y of b) {
                const s = Math.max(x[0], y[0]);
                const e = Math.min(x[1], y[1]);
                if (e > s) {
                    result.push([s, e]);
                }
            }
        }
        return result.sort((p, q) => p[0] - q[0]);
    }

    // --- fragmented MP4: only the times of the segments ----------------------------------

    function readBoxes(view, start, end, callback) {
        let p = start;
        while (p + 8 <= end) {
            let size = view.getUint32(p);
            const type = String.fromCharCode(view.getUint8(p + 4), view.getUint8(p + 5), view.getUint8(p + 6), view.getUint8(p + 7));
            let header = 8;

            if (size === 1) {
                if (p + 16 > end) {
                    return p;
                }
                size = view.getUint32(p + 8) * 4294967296 + view.getUint32(p + 12);
                header = 16;
            } else if (size === 0) {
                size = end - p;
            }

            if (size < header || p + size > end) {
                return p;   // incomplete
            }

            callback(type, p + header, p + size, p);
            p += size;
        }
        return p;
    }

    function findBox(view, start, end, name) {
        let found = null;
        readBoxes(view, start, end, (type, s, e) => {
            if (found === null && type === name) {
                found = [s, e];
            }
        });
        return found;
    }

    // Parses the init segments (timescales) and returns the time span of the media segments.
    class Mp4Times {
        constructor() {
            this.tracks = new Map();   // track id -> { timescale, defaultDuration }
            this.pending = null;       // the beginning of an incomplete box
            this.skip = 0;             // bytes until the next box
            this.data = null;          // the last segment as it has to be sent
            this.decodeTimes = [];     // the decode times in it: { pos, version, timescale }
            this.boxes = [];           // the moov and moof boxes in it: { pos, span, tracks }, span is null for moov
        }

        // a new segment follows, the last one is incomplete
        reset() {
            this.pending = null;
            this.skip = 0;
        }

        parse(bytes) {
            let data = bytes;
            this.decodeTimes = [];
            this.boxes = [];
            if (this.pending) {
                data = new Uint8Array(this.pending.length + bytes.length);
                data.set(this.pending, 0);
                data.set(bytes, this.pending.length);
                this.pending = null;
            }

            const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
            let span = null;

            // the rest of the box at the end of the previous segment
            const start = Math.min(this.skip, data.length);
            this.skip -= start;

            const consumed = readBoxes(view, start, data.length, (type, s, e, pos) => {
                if (type === 'moov') {
                    this.parseInit(view, s, e);
                    this.boxes.push({ pos, span: null, tracks: '' });
                } else if (type === 'moof') {
                    this.fragmentTracks = [];
                    const t = this.parseFragment(view, s, e);
                    this.boxes.push({ pos, span: t || [NaN, NaN, NaN], tracks: this.fragmentTracks.join() });
                    if (t) {
                        span = span ? [Math.min(span[0], t[0]), Math.max(span[1], t[1]), span[2]] : t;
                    }
                }
            });

            this.data = data;

            // The segment ends within a box. Keep its beginning back until the rest follows
            // if the content is needed or the type is still unknown, otherwise skip the rest.
            const rest = data.length - consumed;
            if (rest > 0) {
                const size = rest >= 8 ? view.getUint32(consumed) : 0;
                const type = rest >= 8 ? String.fromCharCode(...data.subarray(consumed + 4, consumed + 8)) : '';

                if (rest < 8 || (size === 1 && rest < 16) || ((type === 'moof' || type === 'moov') && rest < 1024 * 1024)) {
                    this.pending = data.slice(consumed);
                    this.data = data.subarray(0, consumed);
                } else {
                    const length = size === 1 ? view.getUint32(consumed + 8) * 4294967296 + view.getUint32(consumed + 12) : size;
                    this.skip = Math.max(length - rest, 0);
                }
            }

            return span;
        }

        // Moves the times of the last segment. The transcoder doesn't know the timestampOffset:
        // without it the times jump at the start of a new period (e.g. after the intro of
        // Joyn), and so does the position reported by VDR.
        shift(seconds) {
            const view = new DataView(this.data.buffer, this.data.byteOffset, this.data.byteLength);
            for (const t of this.decodeTimes) {
                const add = Math.round(seconds * t.timescale);
                if (t.version === 1) {
                    const time = Math.max(view.getUint32(t.pos) * 4294967296 + view.getUint32(t.pos + 4) + add, 0);
                    view.setUint32(t.pos, Math.floor(time / 4294967296));
                    view.setUint32(t.pos + 4, time % 4294967296);
                } else {
                    view.setUint32(t.pos, Math.max(view.getUint32(t.pos) + add, 0));
                }
            }
        }

        parseInit(view, start, end) {
            readBoxes(view, start, end, (type, s, e) => {
                if (type === 'trak') {
                    let id = 0, timescale = 0;
                    const tkhd = findBox(view, s, e, 'tkhd');
                    if (tkhd) {
                        id = view.getUint32(tkhd[0] + (view.getUint8(tkhd[0]) === 1 ? 20 : 12));
                    }
                    const mdia = findBox(view, s, e, 'mdia');
                    const mdhd = mdia ? findBox(view, mdia[0], mdia[1], 'mdhd') : null;
                    if (mdhd) {
                        timescale = view.getUint32(mdhd[0] + (view.getUint8(mdhd[0]) === 1 ? 20 : 12));
                    }
                    const old = this.tracks.get(id) || {};
                    this.tracks.set(id, { timescale: timescale || 90000, defaultDuration: old.defaultDuration || 0 });
                } else if (type === 'mvex') {
                    readBoxes(view, s, e, (t, ts) => {
                        if (t === 'trex') {
                            const track = this.tracks.get(view.getUint32(ts + 4));
                            if (track) {
                                track.defaultDuration = view.getUint32(ts + 12);
                            }
                        }
                    });
                }
            });
        }

        // [start, end, first presentation time] in seconds
        parseFragment(view, start, end) {
            let span = null;

            readBoxes(view, start, end, (type, s, e) => {
                if (type !== 'traf') {
                    return;
                }

                const tfhd = findBox(view, s, e, 'tfhd');
                if (!tfhd) {
                    return;
                }

                const flags = view.getUint32(tfhd[0]) & 0xFFFFFF;
                this.fragmentTracks.push(view.getUint32(tfhd[0] + 4));
                let track = this.tracks.get(view.getUint32(tfhd[0] + 4));
                if (!track && this.tracks.size === 1) {
                    track = this.tracks.values().next().value;
                }
                if (!track) {
                    return;
                }

                let defaultDuration = track.defaultDuration;
                let q = tfhd[0] + 8;
                if (flags & 0x01) q += 8;
                if (flags & 0x02) q += 4;
                if (flags & 0x08) defaultDuration = view.getUint32(q);

                const tfdt = findBox(view, s, e, 'tfdt');
                if (!tfdt) {
                    return;
                }
                const decodeTime = view.getUint8(tfdt[0]) === 1
                    ? view.getUint32(tfdt[0] + 4) * 4294967296 + view.getUint32(tfdt[0] + 8)
                    : view.getUint32(tfdt[0] + 4);

                this.decodeTimes.push({ pos: tfdt[0] + 4, version: view.getUint8(tfdt[0]), timescale: track.timescale });

                let duration = 0;
                let firstCto = null;
                readBoxes(view, s, e, (t, ts, te) => {
                    if (t !== 'trun') {
                        return;
                    }
                    const version = view.getUint8(ts);
                    const f = view.getUint32(ts) & 0xFFFFFF;
                    const count = view.getUint32(ts + 4);
                    let p = ts + 8;
                    if (f & 0x01) p += 4;
                    if (f & 0x04) p += 4;
                    for (let i = 0; i < count && p <= te; ++i) {
                        let d = defaultDuration;
                        if (f & 0x100) { d = view.getUint32(p); p += 4; }
                        if (f & 0x200) p += 4;
                        if (f & 0x400) p += 4;
                        if (f & 0x800) {
                            if (firstCto === null) {
                                firstCto = version === 0 ? view.getUint32(p) : view.getInt32(p);
                            }
                            p += 4;
                        }
                        duration += d;
                    }
                });

                const ts = track.timescale;
                const t = [decodeTime / ts, (decodeTime + duration) / ts, (decodeTime + (firstCto || 0)) / ts];
                span = span ? [Math.min(span[0], t[0]), Math.max(span[1], t[1]), Math.min(span[2], t[2])] : t;
            });

            return span;
        }
    }

    // The fragments of a SourceBuffer. VDR gets the data only once, after a seek within the
    // buffered data the player doesn't load it again (e.g. the loop of the YouTube Shorts).
    class FragmentCache {
        constructor() {
            this.fragments = [];       // { start, end, pts, tracks, init, parts, size }, ordered by start
            this.init = null;          // the current init segment: { parts, size }
            this.current = null;       // the fragment or init segment the next data belongs to
            this.size = 0;
        }

        clear() {
            this.fragments = [];
            this.current = null;
            this.size = 0;
        }

        // the data as it is sent, with the boxes found in it
        add(data, boxes, offset) {
            const append = (from, to) => {
                if (this.current && to > from) {
                    this.current.parts.push(data.subarray(from, to));
                    this.current.size += to - from;
                    if (this.fragments.includes(this.current)) {
                        this.size += to - from;
                    }
                }
            };

            append(0, boxes.length ? boxes[0].pos : data.length);
            boxes.forEach((box, i) => {
                if (!box.span) {
                    this.current = this.init = { parts: [], size: 0 };
                } else {
                    this.current = {
                        start: box.span[0] + offset, end: box.span[1] + offset, pts: box.span[2] + offset,
                        tracks: box.tracks, init: this.init, parts: [], size: 0
                    };
                    if (this.current.end > this.current.start) {
                        this._insert(this.current);
                    }
                }
                append(box.pos, i + 1 < boxes.length ? boxes[i + 1].pos : data.length);
            });
        }

        _insert(f) {
            // the new fragment replaces the old ones, e.g. with another quality
            this._drop((o) => (o.tracks === f.tracks || o.init !== f.init) &&
                o.start >= f.start - 0.05 && o.start < f.end - 0.05);
            let i = this.fragments.length;
            while (i > 0 && this.fragments[i - 1].start > f.start) {
                --i;
            }
            this.fragments.splice(i, 0, f);
        }

        _drop(condition) {
            this.fragments = this.fragments.filter((f) => {
                if (condition(f)) {
                    this.size -= f.size;
                    return false;
                }
                return true;
            });
        }

        remove(start, end) {
            this._drop((f) => f.start >= start - 0.05 && f.start < end);
        }

        // the fragments from this time on without a gap, null if the data is not here
        from(time, incomplete) {
            const first = this.fragments.findIndex((f) => f.end > time && f.start <= time + CACHE_GAP);
            if (first < 0) {
                return null;
            }

            const run = [];
            let end = this.fragments[first].end;
            for (let i = first; i < this.fragments.length && this.fragments[i].start <= end + CACHE_GAP; ++i) {
                run.push(this.fragments[i]);
                end = Math.max(end, this.fragments[i].end);
            }

            // the player goes on with the rest of the last fragment
            return incomplete && run[run.length - 1] !== this.current ? null : run;
        }

        // the ranges up to the end of these fragments, the data behind a gap is dropped
        keep(run) {
            const last = this.fragments.indexOf(run[run.length - 1]);
            const kept = new Set(this.fragments.slice(0, last + 1));
            this._drop((f) => !kept.has(f));
            return this.fragments.reduce((ranges, f) => addRange(ranges, f.start, f.end), []);
        }
    }

    function joinParts(parts) {
        const result = new Uint8Array(parts.reduce((size, p) => size + p.length, 0));
        let pos = 0;
        for (const p of parts) {
            result.set(p, pos);
            pos += p.length;
        }
        return result;
    }

    // --- events ---------------------------------------------------------------------------

    function fire(target, type) {
        const event = new Event(type);
        target.dispatchEvent(event);
        const handler = target['on' + type];
        if (typeof handler === 'function') {
            try {
                handler.call(target, event);
            } catch (e) {
                console.error(e);
            }
        }
    }

    function fireAsync(target, type) {
        setTimeout(() => fire(target, type), 0);
    }

    function fireMedia(video, type) {
        const event = new Event(type);
        event._vdrSynthetic = true;
        video.dispatchEvent(event);
    }

    // --- SourceBuffer -----------------------------------------------------------------------

    class VdrSourceBuffer extends EventTarget {
        constructor(mediaSource, type, index) {
            super();
            this._ms = mediaSource;
            this._type = type;
            this._index = index;
            this._ranges = [];
            this._stale = false;       // the ranges are from before a seek, the data is gone
            this._times = new Mp4Times();
            this._cache = new FragmentCache();
            this._updating = false;
            this._abortCount = 0;
            this._removed = false;
            this._video = /^\s*video\//i.test(type);

            this._mode = 'segments';
            this._offset = 0;
            // mode 'sequence': where the next segment begins (null = after the last one),
            // the end of the last one, and the same as time of the media data
            this._groupStart = null;
            this._groupEnd = 0;
            this._mediaEnd = null;

            this.appendWindowStart = 0;
            this.appendWindowEnd = Infinity;
            this.audioTracks = [];
            this.videoTracks = [];
            this.textTracks = [];

            this.onupdatestart = null;
            this.onupdate = null;
            this.onupdateend = null;
            this.onerror = null;
            this.onabort = null;
        }

        get updating() {
            return this._updating;
        }

        get mode() {
            return this._mode;
        }

        set mode(value) {
            if (value !== 'segments' && value !== 'sequence') {
                return;
            }
            if (value === 'sequence') {
                this._groupStart = this._groupEnd;
            }
            this._mode = value;
        }

        get timestampOffset() {
            return this._offset;
        }

        set timestampOffset(value) {
            this._offset = Number(value) || 0;
            if (this._mode === 'sequence') {
                this._groupStart = this._offset;
            }
        }

        // The offset of a segment. In the mode 'sequence' (e.g. Joyn) the times in the
        // data don't count: timestampOffset is the position of the next segment, and
        // the following ones are appended to it.
        _offsetOf(span) {
            if (this._mode === 'sequence') {
                if (this._groupStart === null && this._mediaEnd !== null && Math.abs(span[0] - this._mediaEnd) > SEQUENCE_GAP) {
                    this._groupStart = this._groupEnd;
                }
                if (this._groupStart !== null) {
                    this._offset = this._groupStart - span[2];
                    this._groupEnd = this._groupStart;
                    this._groupStart = null;
                }
            }
            this._mediaEnd = span[1];
            this._groupEnd = Math.max(this._groupEnd, span[1] + this._offset);
            return this._offset;
        }

        get buffered() {
            if (this._removed) {
                throw new DOMException('SourceBuffer has been removed', 'InvalidStateError');
            }
            return new VdrTimeRanges(this._ranges);
        }

        appendBuffer(data) {
            if (this._removed || this._updating) {
                throw new DOMException('SourceBuffer is not ready', 'InvalidStateError');
            }

            let bytes;
            if (data instanceof ArrayBuffer) {
                bytes = new Uint8Array(data.slice(0));
            } else if (ArrayBuffer.isView(data)) {
                bytes = new Uint8Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength));
            } else {
                throw new TypeError('appendBuffer needs an ArrayBuffer or ArrayBufferView');
            }

            const ms = this._ms;
            if (ms.readyState === 'ended') {
                ms._readyState = 'open';
                fireAsync(ms, 'sourceopen');
            }

            this._updating = true;
            fireAsync(this, 'updatestart');

            if (!ms._start()) {
                this._finish(this._abortCount, false);
                return;
            }

            const span = this._times.parse(bytes);
            const offset = span ? this._offsetOf(span) : 0;
            this._times.shift(offset + TIME_BASE);
            this._cache.add(this._times.data, this._times.boxes, offset);
            ms._limitCache();
            const abortCount = this._abortCount;
            const generation = ms._generation;

            ms._send('append/' + this._index, this._times.data, generation).then((ok) => {
                if (ok && span && generation === ms._generation) {
                    if (this._stale) {
                        this._stale = false;
                        this._ranges = [];
                    }
                    this._ranges = addRange(this._ranges, span[0] + offset, span[1] + offset);
                    ms._segmentAppended(this, span[2] + offset);
                }
                this._finish(abortCount, ok);
            });
        }

        _finish(abortCount, ok) {
            // abort() has finished this append already
            if (abortCount !== this._abortCount) {
                return;
            }

            setTimeout(() => {
                if (abortCount !== this._abortCount) {
                    return;
                }
                this._updating = false;
                fire(this, ok ? 'update' : 'error');
                fire(this, 'updateend');
            }, 0);
        }

        // A seek drops all data, but the player has to notice that: Shaka loads on from the
        // old position if nothing at all is buffered anymore. Keep the ranges on one side of
        // the new position until the player removes them or appends the first new segment.
        _seekTo(time) {
            const before = removeRange(this._ranges, time - STALE_MARGIN, Infinity);
            this._ranges = before.length ? before : removeRange(this._ranges, 0, time + STALE_MARGIN);
            this._stale = true;
            this._times.reset();
            this._cache.clear();
        }

        remove(start, end) {
            if (this._removed || this._updating) {
                throw new DOMException('SourceBuffer is not ready', 'InvalidStateError');
            }

            // the data has been sent already, only the ranges change
            this._updating = true;
            fireAsync(this, 'updatestart');
            this._ranges = removeRange(this._ranges, start, end);
            this._cache.remove(start, end);

            const abortCount = this._abortCount;
            setTimeout(() => {
                if (abortCount !== this._abortCount) {
                    return;
                }
                this._updating = false;
                fire(this, 'update');
                fire(this, 'updateend');
            }, 0);
        }

        abort() {
            if (this._removed) {
                throw new DOMException('SourceBuffer has been removed', 'InvalidStateError');
            }

            // the rest of the last fragment won't follow
            if (this._times.skip > 0) {
                this._cache._drop((f) => f === this._cache.current);
            }
            this._times.reset();
            if (this._mode === 'sequence') {
                this._groupStart = this._groupEnd;
            }
            if (this._updating) {
                this._abortCount++;
                this._updating = false;
                fireAsync(this, 'abort');
                fireAsync(this, 'updateend');
            }
        }

        changeType(type) {
            if (!isSupportedType(type)) {
                throw new DOMException('Unsupported type ' + type, 'NotSupportedError');
            }
            this._type = type;
        }
    }

    class VdrSourceBufferList extends EventTarget {
        constructor() {
            super();
            this._list = [];
            this.onaddsourcebuffer = null;
            this.onremovesourcebuffer = null;
        }

        get length() {
            return this._list.length;
        }

        _update(list) {
            for (let i = 0; i < Math.max(list.length, this._list.length); ++i) {
                if (i < list.length) {
                    this[i] = list[i];
                } else {
                    delete this[i];
                }
            }
            this._list = list.slice();
        }

        [Symbol.iterator]() {
            return this._list[Symbol.iterator]();
        }
    }

    // --- MediaSource ------------------------------------------------------------------------

    class VdrMediaSource extends EventTarget {
        constructor() {
            super();
            this._readyState = 'closed';
            this._duration = NaN;
            this._buffers = [];
            this._sourceBuffers = new VdrSourceBufferList();
            this._video = null;
            this._started = false;
            this._generation = 0;
            this._queue = Promise.resolve();
            this._liveRange = null;
            this._time = 0;            // position until VDR reports one
            this._needBase = true;     // the first segment after start/seek gives the position
            this._vdrPaused = false;
            this._replayed = false;    // VDR got the data of the last seek from the cache

            this.onsourceopen = null;
            this.onsourceended = null;
            this.onsourceclose = null;
        }

        static isTypeSupported(type) {
            return isSupportedType(type);
        }

        get readyState() {
            return this._readyState;
        }

        get sourceBuffers() {
            return this._sourceBuffers;
        }

        get activeSourceBuffers() {
            return this._sourceBuffers;
        }

        get duration() {
            return this._readyState === 'closed' ? NaN : this._duration;
        }

        set duration(value) {
            if (this._readyState !== 'open') {
                throw new DOMException('MediaSource is not open', 'InvalidStateError');
            }
            value = Number(value);
            if (isNaN(value) || value < 0) {
                throw new TypeError('Invalid duration');
            }
            if (value !== this._duration) {
                this._duration = value;
                if (this._video) {
                    fireMedia(this._video, 'durationchange');
                }
            }
        }

        addSourceBuffer(type) {
            if (!isSupportedType(type)) {
                throw new DOMException('Unsupported type ' + type, 'NotSupportedError');
            }
            if (this._readyState !== 'open') {
                throw new DOMException('MediaSource is not open', 'InvalidStateError');
            }
            if (this._started) {
                // the TS of VDR has been started with the existing buffers
                throw new DOMException('No more SourceBuffers', 'QuotaExceededError');
            }

            const sb = new VdrSourceBuffer(this, type, this._buffers.length);
            this._buffers.push(sb);
            this._sourceBuffers._update(this._buffers);
            fireAsync(this._sourceBuffers, 'addsourcebuffer');
            log('addSourceBuffer ' + type);
            return sb;
        }

        removeSourceBuffer(sb) {
            const i = this._buffers.indexOf(sb);
            if (i < 0) {
                throw new DOMException('Unknown SourceBuffer', 'NotFoundError');
            }
            sb.abort();
            sb._removed = true;
            this._buffers.splice(i, 1);
            this._sourceBuffers._update(this._buffers);
            fireAsync(this._sourceBuffers, 'removesourcebuffer');
        }

        endOfStream(error) {
            if (this._readyState !== 'open') {
                throw new DOMException('MediaSource is not open', 'InvalidStateError');
            }
            if (this._buffers.some((sb) => sb._updating)) {
                throw new DOMException('A SourceBuffer is updating', 'InvalidStateError');
            }

            this._readyState = 'ended';
            fireAsync(this, 'sourceended');

            if (error) {
                log('endOfStream with error ' + error);
                return;
            }

            const end = this._bufferedEnd();
            if (end > 0 && (isNaN(this._duration) || end < this._duration)) {
                this._duration = end;
            }

            if (this._started) {
                this._send('end', null, this._generation);
            }
        }

        setLiveSeekableRange(start, end) {
            this._liveRange = [start, end];
        }

        clearLiveSeekableRange() {
            this._liveRange = null;
        }

        // --- internal ---

        _bufferedEnd() {
            let end = 0;
            for (const sb of this._buffers) {
                if (sb._ranges.length && !sb._stale) {
                    end = Math.max(end, sb._ranges[sb._ranges.length - 1][1]);
                }
            }
            return end;
        }

        _buffered() {
            let ranges = null;
            for (const sb of this._buffers) {
                const r = sb._stale ? [] : sb._ranges;
                ranges = ranges === null ? r : intersectRanges(ranges, r);
            }
            return ranges || [];
        }

        // the position of VDR in seconds
        _position() {
            const position = this._video._vdrStatus ? this._video._vdrStatus.position() : -1;
            if (position < 0) {
                return this._time;
            }

            // The audio of the first segment may start later than its video. A position
            // before the buffered range is a gap for the player, it would seek.
            const time = position / 1000;
            const ranges = this._buffered();
            return ranges.length && time < ranges[0][0] && ranges[0][0] - time < START_GAP ? ranges[0][0] : time;
        }

        _positionBuffer() {
            return this._buffers.find((sb) => sb._video) || this._buffers[0];
        }

        // all requests in the order of the calls
        _send(path, bytes, generation) {
            const run = async () => {
                // the data before a seek is not needed anymore
                if (generation !== this._generation) {
                    return true;
                }

                while (true) {
                    try {
                        const response = await fetch(location.origin + MSE_PATH + path, {
                            method: 'POST',
                            body: typeof bytes === 'function' ? bytes() : bytes,
                            headers: { 'Content-Type': 'application/octet-stream' },
                            cache: 'no-store',
                            credentials: 'omit',
                        });

                        if (response.status !== 507) {
                            return response.ok;
                        }
                    } catch (e) {
                        log('request ' + path + ' failed: ' + e);
                        return false;
                    }

                    // the buffer of the transcoder is full, the player waits
                    await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY));
                    if (generation !== this._generation || this._readyState === 'closed') {
                        return true;
                    }
                }
            };

            const result = this._queue.then(run);
            this._queue = result.catch(() => false);
            return result;
        }

        // starts the stream in VDR with the first segment
        _start() {
            if (this._started) {
                return true;
            }

            const video = this._video;
            if (!video || typeof window.cefMseStart !== 'function') {
                return false;
            }

            const types = this._buffers.map((sb) => sb._type);
            const duration = isFinite(this._duration) && this._duration > 0 ? String(this._duration) : 'N/A';

            log('start ' + JSON.stringify(types) + ', duration ' + duration);
            const url = window.cefMseStart(types, duration);
            if (!url) {
                log('start failed');
                return false;
            }

            this._started = true;
            this._needBase = true;

            video._vdrStatus = new VdrStatus();
            video._vdrEnded = false;
            this._statusFunction = (position, state) => html5VdrStatus(video, position, state);
            window._vdrActiveMedia = this._statusFunction;

            // the transparent video
            const wasPlaying = !video.paused;
            nativeSrc.set.call(video, url);
            startPendingPlay(video, wasPlaying);
            window.start_video_quirk && window.start_video_quirk();
            window.promoteVideoSize && window.promoteVideoSize(video);

            // VDR plays as soon as it gets data, a paused element waits for play()
            if (video.paused && !video.autoplay) {
                window.cefPauseVideo();
                this._vdrPaused = true;
            }

            return true;
        }

        // the start of the stream in VDR after a start or seek
        _segmentAppended(sb, presentationTime) {
            if (!this._needBase || sb !== this._positionBuffer()) {
                return;
            }

            this._needBase = false;

            // VDR counts from the first picture of the stream. A reset after a seek
            // has been requested already, only the position changes.
            const status = this._video && this._video._vdrStatus;
            if (status) {
                status.base = presentationTime * 1000;
            }
        }

        // drops the oldest fragments, the player seeks back at most to the last ones
        _limitCache() {
            let size = this._buffers.reduce((sum, sb) => sum + sb._cache.size, 0);
            while (size > CACHE_SIZE) {
                const caches = this._buffers.map((sb) => sb._cache).filter((c) => c.fragments.length);
                const cache = caches.reduce((a, b) => b.fragments[0].start < a.fragments[0].start ? b : a);
                const oldest = cache.fragments[0];
                cache._drop((f) => f === oldest);
                size -= oldest.size;
            }
        }

        // Sends the buffered data from this time on again, like a browser which still has it.
        // Returns false if it isn't complete: the player has to load it.
        _replay(time) {
            const runs = this._buffers.map((sb) => sb._cache.from(time, sb._times.skip > 0));
            if (!runs.length || runs.some((run) => !run)) {
                return false;
            }

            const end = this._bufferedEnd();
            const list = [];
            this._buffers.forEach((sb, i) => {
                sb._ranges = sb._cache.keep(runs[i]);
                sb._stale = false;
                runs[i].forEach((f) => list.push({ sb, f }));
            });
            // both streams in the order of the time (stable: the fragments of a buffer keep theirs)
            list.sort((a, b) => a.f.start - b.f.start);

            const generation = this._generation;
            const init = new Map();
            for (const { sb, f } of list) {
                const parts = f.init && init.get(sb) !== f.init ? f.init.parts.concat(f.parts) : f.parts.slice();
                init.set(sb, f.init);
                this._send('append/' + sb._index, () => joinParts(parts), generation);
                this._segmentAppended(sb, f.pts);
            }

            // everything has been appended already, VDR has to report the end again
            if (this._readyState === 'ended' && this._bufferedEnd() > end - 0.5) {
                this._send('end', null, generation);
            }
            return true;
        }

        _seek(time) {
            const video = this._video;
            const previous = this._time;
            this._time = time;

            if (!this._started) {
                return;
            }

            // VDR has not shown anything yet: the start position of the player is
            // in the sent data or its first segment follows
            const status = video._vdrStatus;
            const sb = this._positionBuffer();
            if (status && status.elapsed < 0 && sb && !sb._stale &&
                (!this._replayed || Math.abs(time - previous) < NUDGE) &&
                (sb._ranges.length === 0 || sb._ranges.some((r) => time >= r[0] - RANGE_GAP && time < r[1]))) {
                return;
            }

            // The player pushes a stalled video a little. VDR plays on by itself, a reset
            // would only throw the data away and start at an earlier segment.
            if (status && status.elapsed >= 0 && Math.abs(time - this._position()) < NUDGE &&
                this._buffered().some((r) => time >= r[0] && time < r[1])) {
                return;
            }

            this._generation++;
            this._needBase = true;

            video._vdrEnded = false;
            if (status) {
                status.restart(time * 1000);
            }

            this._send('reset', null, this._generation);

            this._replayed = this._replay(time);
            if (!this._replayed) {
                for (const b of this._buffers) {
                    b._seekTo(time);
                }
            }
            log('seek to ' + time + (this._replayed ? ', the data is still buffered' : ''));
        }

        _close() {
            if (this._readyState === 'closed') {
                return;
            }

            this._readyState = 'closed';
            this._generation++;

            // a detached MediaSource can't be attached again, the URL is not needed anymore
            for (const [url, ms] of objectUrls) {
                if (ms === this) {
                    objectUrls.delete(url);
                }
            }

            for (const sb of this._buffers) {
                sb._removed = true;
                sb._cache.clear();
            }
            this._buffers = [];
            this._sourceBuffers._update([]);
            fireAsync(this, 'sourceclose');
        }
    }

    VdrMediaSource.canConstructInDedicatedWorker = false;

    // --- media element ----------------------------------------------------------------------

    const objectUrls = new Map();
    let urlCounter = 0;

    const nativeSrc = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'src');
    const nativeSrcObject = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'srcObject');
    const nativeCurrentTime = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'currentTime');
    const nativeDuration = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'duration');
    const nativeBuffered = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'buffered');
    const nativeSeekable = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'seekable');
    const nativeSetAttribute = Element.prototype.setAttribute;
    const nativeRemoveAttribute = Element.prototype.removeAttribute;
    const nativeCreateObjectURL = URL.createObjectURL;
    const nativeRevokeObjectURL = URL.revokeObjectURL;

    function mediaSourceOf(video) {
        return video._vdrMse && video._vdrMse._video === video ? video._vdrMse : null;
    }

    // The player may call play() before the first segment (YouTube). The transparent video is
    // a new source, the browser then cancels this play(): repeat it and keep its promise.
    function startPendingPlay(video, wasPlaying) {
        const pending = video._vdrMsePlay || [];
        video._vdrMsePlay = null;
        if (pending.length > 0 || (wasPlaying && video.paused)) {
            HTMLMediaElement.prototype.play.call(video).then(
                () => pending.forEach((p) => p.resolve()),
                (e) => pending.forEach((p) => p.reject(e)));
        }
    }

    function cancelPendingPlay(video) {
        const pending = video._vdrMsePlay || [];
        video._vdrMsePlay = null;
        pending.forEach((p) => p.reject(new DOMException('The play() request was interrupted', 'AbortError')));
    }

    function installElement(video) {
        if (video._vdrMseInstalled) {
            return;
        }
        video._vdrMseInstalled = true;

        Object.defineProperty(video, 'play', {
            configurable: true,
            writable: true,
            value: function () {
                const ms = mediaSourceOf(video);
                const result = HTMLMediaElement.prototype.play.call(video);
                if (!ms || ms._started) {
                    return result;
                }
                result.catch(() => {});
                return new Promise((resolve, reject) => {
                    (video._vdrMsePlay = video._vdrMsePlay || []).push({ resolve, reject });
                });
            }
        });

        Object.defineProperty(video, 'pause', {
            configurable: true,
            writable: true,
            value: function () {
                cancelPendingPlay(video);
                return HTMLMediaElement.prototype.pause.call(video);
            }
        });

        // VDR plays in real time, only the rate 1 is possible
        if (window._vdrLimitPlaybackRate) {
            window._vdrLimitPlaybackRate(video);
        }

        Object.defineProperty(video, 'currentTime', {
            configurable: true,
            get() {
                const ms = mediaSourceOf(this);
                if (!ms) {
                    return nativeCurrentTime.get.call(this);
                }
                return ms._position();
            },
            set(value) {
                const ms = mediaSourceOf(this);
                if (!ms) {
                    nativeCurrentTime.set.call(this, value);
                    return;
                }

                value = Number(value);
                ms._seek(value);

                // the transparent video seeks too (seeking, seeked), a live stream gets the events only
                const duration = nativeDuration.get.call(this);
                if (ms._started && isFinite(ms._duration) && isFinite(duration) && duration > 0) {
                    nativeCurrentTime.set.call(this, Math.min(Math.max(value, 0), Math.max(duration - 0.5, 0)));
                } else {
                    setTimeout(() => {
                        fireMedia(this, 'seeking');
                        fireMedia(this, 'timeupdate');
                        fireMedia(this, 'seeked');
                    }, 0);
                }
            }
        });

        Object.defineProperty(video, 'duration', {
            configurable: true,
            get() {
                const ms = mediaSourceOf(this);
                return ms ? ms.duration : nativeDuration.get.call(this);
            }
        });

        Object.defineProperty(video, 'buffered', {
            configurable: true,
            get() {
                const ms = mediaSourceOf(this);
                return ms ? new VdrTimeRanges(ms._buffered()) : nativeBuffered.get.call(this);
            }
        });

        Object.defineProperty(video, 'seekable', {
            configurable: true,
            get() {
                const ms = mediaSourceOf(this);
                if (!ms) {
                    return nativeSeekable.get.call(this);
                }
                if (isFinite(ms._duration)) {
                    return new VdrTimeRanges([[0, ms._duration]]);
                }
                if (ms._liveRange) {
                    return new VdrTimeRanges([ms._liveRange]);
                }
                const b = ms._buffered();
                return new VdrTimeRanges(b.length ? [[b[0][0], b[b.length - 1][1]]] : []);
            }
        });

        // play and pause of the application
        video.addEventListener('playing', (e) => {
            const ms = mediaSourceOf(video);
            if (!ms || !ms._started || e._vdrSynthetic) {
                return;
            }
            if (ms._vdrPaused) {
                ms._vdrPaused = false;
                window.cefResumeVideo(String(video.currentTime));
            }
        });

        video.addEventListener('pause', (e) => {
            const ms = mediaSourceOf(video);
            if (!ms || !ms._started || e._vdrSynthetic) {
                return;
            }

            // the element has been removed from the page, the video ends
            if (!video.isConnected) {
                detach(video);
                return;
            }

            if (ms._vdrPaused || video._vdrEnded) {
                return;
            }
            ms._vdrPaused = true;
            window.cefPauseVideo();
        });

        // position and size of the video
        if (typeof ResizeObserver === 'function') {
            new ResizeObserver(() => {
                const ms = mediaSourceOf(video);
                if (ms && ms._started && window.promoteVideoSize) {
                    window.promoteVideoSize(video);
                }
            }).observe(video);
        }
    }

    function attach(video, ms, url) {
        detach(video);

        if (ms._readyState !== 'closed') {
            log('MediaSource is already attached');
            return;
        }

        installElement(video);
        video._vdrMse = ms;
        video._vdrMseUrl = url;
        ms._video = video;
        ms._readyState = 'open';

        log('attach ' + url);
        fireAsync(ms, 'sourceopen');
        fireMedia(video, 'loadstart');
    }

    function detach(video) {
        const ms = mediaSourceOf(video);
        if (!ms) {
            return;
        }

        log('detach');
        cancelPendingPlay(video);
        const started = ms._started;
        video._vdrMse = null;
        video._vdrMseUrl = null;
        if (video._vdrMseSource) {
            video._vdrMseSource._vdrMseVideo = null;
            video._vdrMseSource = null;
        }
        ms._close();

        if (started) {
            if (window._vdrActiveMedia === ms._statusFunction) {
                window._vdrActiveMedia = null;
            }
            window.stop_video_quirk && window.stop_video_quirk();
            window.cefStopVideo();
        }
    }

    Object.defineProperty(HTMLMediaElement.prototype, 'src', {
        configurable: true,
        enumerable: true,
        get() {
            return this._vdrMseUrl || nativeSrc.get.call(this);
        },
        set(value) {
            const ms = objectUrls.get(String(value));
            if (ms) {
                attach(this, ms, String(value));
                return;
            }
            detach(this);
            nativeSrc.set.call(this, value);
        }
    });

    if (nativeSrcObject) {
        Object.defineProperty(HTMLMediaElement.prototype, 'srcObject', {
            configurable: true,
            enumerable: true,
            get() {
                return mediaSourceOf(this) || nativeSrcObject.get.call(this);
            },
            set(value) {
                if (value instanceof VdrMediaSource) {
                    attach(this, value, '');
                    return;
                }
                detach(this);
                nativeSrcObject.set.call(this, value);
            }
        });
    }

    Element.prototype.setAttribute = function (name, value) {
        if (this instanceof HTMLMediaElement && String(name).toLowerCase() === 'src') {
            const ms = objectUrls.get(String(value));
            if (ms) {
                attach(this, ms, String(value));
                return;
            }
            detach(this);
        }
        return nativeSetAttribute.apply(this, arguments);
    };

    Element.prototype.removeAttribute = function (name) {
        if (this instanceof HTMLMediaElement && String(name).toLowerCase() === 'src') {
            detach(this);
        }
        return nativeRemoveAttribute.apply(this, arguments);
    };

    // Players may add the URL as <source> element instead of setting src (Shaka, used by
    // Joyn). The element is not inserted: the browser can't load the URL and would leave
    // the media element without source, a play() before the first segment gets lost then.
    function attachSource(video, node) {
        if (!(node instanceof HTMLSourceElement)) {
            return false;
        }

        const url = node.src;
        const ms = objectUrls.get(url);
        if (!ms) {
            return false;
        }

        attach(video, ms, url);
        if (mediaSourceOf(video) === ms) {
            video._vdrMseSource = node;
            node._vdrMseVideo = video;
        }
        return true;
    }

    const nativeAppendChild = Node.prototype.appendChild;
    const nativeInsertBefore = Node.prototype.insertBefore;
    const nativeRemoveChild = Node.prototype.removeChild;
    const nativeAppend = Element.prototype.append;
    const nativeRemove = Element.prototype.remove;

    HTMLMediaElement.prototype.appendChild = function (node) {
        return attachSource(this, node) ? node : nativeAppendChild.apply(this, arguments);
    };

    HTMLMediaElement.prototype.insertBefore = function (node) {
        return attachSource(this, node) ? node : nativeInsertBefore.apply(this, arguments);
    };

    HTMLMediaElement.prototype.append = function (...nodes) {
        nativeAppend.apply(this, nodes.filter((node) => !attachSource(this, node)));
    };

    HTMLMediaElement.prototype.removeChild = function (node) {
        if (node && node._vdrMseVideo === this) {
            detach(this);
            return node;
        }
        return nativeRemoveChild.apply(this, arguments);
    };

    HTMLSourceElement.prototype.remove = function () {
        if (this._vdrMseVideo) {
            detach(this._vdrMseVideo);
        }
        nativeRemove.call(this);
    };

    URL.createObjectURL = function (object) {
        if (object instanceof VdrMediaSource) {
            const url = 'blob:' + location.origin + '/vdr-mediasource-' + (++urlCounter);
            objectUrls.set(url, object);
            return url;
        }
        return nativeCreateObjectURL.apply(this, arguments);
    };

    URL.revokeObjectURL = function (url) {
        if (objectUrls.has(url)) {
            objectUrls.delete(url);
            return;
        }
        return nativeRevokeObjectURL.apply(this, arguments);
    };

    // the players check the codecs with the Media Capabilities API too
    if (navigator.mediaCapabilities && typeof navigator.mediaCapabilities.decodingInfo === 'function') {
        const nativeDecodingInfo = navigator.mediaCapabilities.decodingInfo.bind(navigator.mediaCapabilities);
        navigator.mediaCapabilities.decodingInfo = function (config) {
            if (config && config.type === 'media-source' && !config.keySystemConfiguration) {
                const types = [config.video, config.audio].filter((c) => c).map((c) => c.contentType);
                const supported = types.length > 0 && types.every(isSupportedType);
                return Promise.resolve({ supported, smooth: supported, powerEfficient: supported, configuration: config });
            }
            return nativeDecodingInfo(config);
        };
    }

    window.MediaSource = VdrMediaSource;
    window.WebKitMediaSource = VdrMediaSource;
    window.SourceBuffer = VdrSourceBuffer;
    window.WebKitSourceBuffer = VdrSourceBuffer;
    window.SourceBufferList = VdrSourceBufferList;

    window._vdrMse = { VdrMediaSource, isSupportedType };
})();
