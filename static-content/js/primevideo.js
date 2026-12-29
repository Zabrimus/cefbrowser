// Controls the website of Prime Video with the remote control. The browser process adds it to
// every page of Prime Video and Amazon.
//
// arrows   move the focus
// OK       opens the focused element, plays an episode, shows a keyboard for a text field
// Back     closes the keyboard, a menu or dialog or leaves the page
// Play     plays the video of the page, or the episode with the focus
//
// VDR can't show the videos: cefPlayPrime gives the id of the video to the command of
// --primecommand.
(function() {
    'use strict';

    if (window.cefPrimeVideo) {
        return;
    }
    window.cefPrimeVideo = true;

    // functions of the browser, the page shall not see them
    var playPrime = window.cefPlayPrime;
    Object.getOwnPropertyNames(window).forEach(function(name) {
        if (/^cef[A-Z]/.test(name) && name !== 'cefPrimeVideo') {
            delete window[name];
        }
    });

    var FOCUSABLE = 'a[href], button, input:not([type=hidden]), select, textarea, [role=button], [role=link], [role=tab], [role=menuitem], [tabindex]';
    var CARD = 'article[data-card-title], article[data-testid=card], article[data-testid$="-card"]:not([data-testid=top-hero-card])';
    // an episode of a series: one element, too. Its buttons are only visible below a mouse.
    var EPISODE = 'li[id^="av-ep-episode"], [data-testid=episode-list-item]';
    // the banner: it shows one of its titles, the others are invisible below it
    var BANNER = '[data-testid=top-hero]';
    var BANNER_ACTIVE = 'li[data-active=true]';
    // the last two ask for the cookies
    var DIALOG = '[role=dialog], [role=alertdialog], [aria-modal=true], dialog[open], [data-testid=critical-notification], #sp-cc';
    var GTI = /amzn1\.dv\.gti\.[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/;
    var DETAIL = /\/(?:detail|dp)\/([A-Z0-9]{26}|[A-Z0-9]{10})(?=[\/?#]|$)/;

    // ---- no previews: their picture can't be shown, and the sound would be heard

    HTMLMediaElement.prototype.play = function() {
        return Promise.reject(new DOMException('no video', 'NotAllowedError'));
    };
    Object.defineProperty(HTMLMediaElement.prototype, 'autoplay', {
        configurable: true, get: function() { return false; }, set: function() {}
    });

    // ---- focus

    var frame = null;       // drawn around the focused element
    var message = null;
    var messageTimer = 0;
    var last = '';

    function setup() {
        var style = document.createElement('style');
        style.textContent =
            'video { visibility: hidden !important; }' +
            '#cef-prime-focus { position: fixed; z-index: 2147483646; pointer-events: none; box-sizing: border-box;' +
            ' border: 4px solid #ffd000; border-radius: 6px; box-shadow: 0 0 0 2px #000; display: none; }' +
            '#cef-prime-message { position: fixed; z-index: 2147483647; left: 50%; bottom: 60px; transform: translateX(-50%);' +
            ' padding: 16px 32px; border-radius: 8px; background: #10141f; color: #fff; font: 24px sans-serif; display: none; }' +
            '#cef-prime-keyboard { position: fixed; inset: auto auto 2vh 50%; transform: translateX(-50%); z-index: 2147483647;' +
            ' width: 62vw; margin: 0; padding: 1vw; border: 2px solid #ffd000; border-radius: 1vw; box-sizing: border-box;' +
            ' background: #10141f; color: #fff; font: 1.5vw sans-serif; }' +
            '#cef-prime-keyboard .cef-text { height: 2.8vw; line-height: 2.8vw; margin-bottom: .6vw; padding: 0 .8vw; background: #fff;' +
            ' color: #000; border-radius: .4vw; white-space: pre; overflow: hidden; display: flex; justify-content: flex-end; }' +
            '#cef-prime-keyboard .cef-text span { flex: 1 0 auto; border: 0; }' +
            '#cef-prime-keyboard .cef-keys { display: grid; grid-template-columns: repeat(11, 1fr); gap: .4vw; }' +
            '#cef-prime-keyboard .cef-keys div { height: 2.8vw; line-height: 2.8vw; text-align: center; background: #2b3348; border-radius: .4vw; }' +
            '#cef-prime-keyboard .cef-keys div.cef-selected { background: #ffd000; color: #000; }';
        document.head.appendChild(style);

        frame = document.createElement('div');
        frame.id = 'cef-prime-focus';
        message = document.createElement('div');
        message.id = 'cef-prime-message';
        // not in the body, the page replaces its content
        document.documentElement.appendChild(frame);
        document.documentElement.appendChild(message);

        restoreFocus(20);
        // Back within the page or to a page still in memory
        ['popstate', 'pageshow'].forEach(function(name) {
            window.addEventListener(name, function() {
                keyPressed = false;
                setTimeout(function() { restoreFocus(20); }, 300);
            });
        });

        // the page moves its elements itself, e.g. rows
        setInterval(drawFocus, 100);
    }

    function show(text) {
        message.textContent = text;
        message.style.display = 'block';
        clearTimeout(messageTimer);
        messageTimer = setTimeout(function() { message.style.display = 'none'; }, 5000);
    }

    // a tile has several links to the same page, it is one element for the user
    function areaOf(element) {
        // the list of the seasons: an invisible input, only its label can be seen
        if (element.matches('input[aria-haspopup]') && element.labels.length > 0) {
            return element.labels[0];
        }
        return element.closest(CARD) || element.closest(EPISODE) || element;
    }

    function current() {
        var element = document.activeElement;
        return element && element !== document.body && element !== document.documentElement ? element : null;
    }

    // Back: the focus returns to the link which has been opened
    function focusKey() {
        return 'cef-prime-focus ' + location.pathname;
    }

    // until the next key: the page may replace its content once more
    var keyPressed = false;

    function restoreFocus(tries) {
        var link = sessionStorage.getItem(focusKey());
        if (!link || tries === 0 || keyPressed) {
            return;
        }
        if (!current()) {
            var element = Array.from(document.links).find(function(a) { return linkId(a) === link; });
            if (element) {
                focus(element);
            }
        }
        setTimeout(function() { restoreFocus(tries - 1); }, 250);
    }

    // without the parameters, they change with every request
    function linkId(a) {
        return a.pathname;
    }

    function drawFocus() {
        var element = current();
        var state = '';
        if (element) {
            var r = areaOf(element).getBoundingClientRect();
            if (r.width > 0 && r.height > 0) {
                state = [Math.max(r.left - 6, 0), Math.max(r.top - 6, 0),
                         Math.min(r.right + 6, innerWidth), Math.min(r.bottom + 6, innerHeight)].map(Math.round).join(' ');
            }
        }
        if (state === last) {
            return;
        }
        last = state;

        var p = state.split(' ').map(Number);
        if (state === '' || p[2] <= p[0] || p[3] <= p[1]) {
            frame.style.display = 'none';
            return;
        }
        frame.style.left = p[0] + 'px';
        frame.style.top = p[1] + 'px';
        frame.style.width = (p[2] - p[0]) + 'px';
        frame.style.height = (p[3] - p[1]) + 'px';
        frame.style.display = 'block';
    }

    function dialog() {
        var all = Array.from(document.querySelectorAll(DIALOG)).filter(isVisible);
        return all.length ? all[all.length - 1] : null;
    }

    function isVisible(element) {
        var r = element.getBoundingClientRect();
        return r.width > 1 && r.height > 1 && element.checkVisibility({ opacityProperty: true, visibilityProperty: true });
    }

    // Something else of the page is over the element, e.g. another picture of the banner
    function isCovered(element, r) {
        var x = (Math.max(r.left, 0) + Math.min(r.right, innerWidth)) / 2;
        var y = (Math.max(r.top, 0) + Math.min(r.bottom, innerHeight)) / 2;
        if (r.right <= 0 || r.left >= innerWidth || r.bottom <= 0 || r.top >= innerHeight) {
            return false;   // outside, not known
        }
        var top = document.elementFromPoint(x, y);
        return !!top && !element.contains(top) && !top.contains(element) && areaOf(top) !== element;
    }

    // The page gives also boxes the focus, but only their content is of interest
    function isBox(element) {
        return element.matches('[tabindex]:not(a, button, input, select, textarea, [role=button], ' + EPISODE + ')') &&
            element.querySelector('a[href], button') !== null;
    }

    // ---- menus: {trigger, box}, the arrows stay in an open one

    var menu = null;

    function openMenu() {
        if (menu && (!menu.trigger.isConnected || menu.trigger.getAttribute('aria-expanded') !== 'true')) {
            menu = null;
        }
        return menu;
    }

    function hover(element, inside) {
        var names = inside ? ['pointerover', 'mouseover'] : ['pointerout', 'mouseout'];
        element.dispatchEvent(new PointerEvent(names[0], { bubbles: true, pointerType: 'mouse', relatedTarget: document.body }));
        element.dispatchEvent(new MouseEvent(names[1], { bubbles: true, relatedTarget: document.body }));
    }

    // Some menus open below a mouse, the others with a click
    function toggleMenu(trigger) {
        var expanded = trigger.getAttribute('aria-expanded');
        hover(trigger, expanded !== 'true');
        setTimeout(function() {
            if (trigger.getAttribute('aria-expanded') === expanded) {
                trigger.click();
            }
            setTimeout(function() { enterMenu(trigger); }, 300);
        }, 150);
    }

    function enterMenu(trigger) {
        if (!trigger.isConnected || trigger.getAttribute('aria-expanded') !== 'true') {
            return;
        }
        // the smallest element which contains the trigger and the entries
        for (var box = trigger.parentElement, i = 0; box && i < 4; box = box.parentElement, i++) {
            var entry = Array.from(box.querySelectorAll(FOCUSABLE)).find(function(e) {
                return e !== trigger && !trigger.contains(e) && !isBox(e) && isVisible(e);
            });
            if (entry) {
                menu = { trigger: trigger, box: box };
                focus(entry);
                return;
            }
        }
    }

    function closeMenu() {
        var trigger = menu.trigger;
        menu = null;
        focus(trigger);
        toggleMenu(trigger);
    }

    // [the element for the focus, its rectangle]
    function candidates() {
        var root = dialog() || openMenu() && menu.box || document;
        var cards = new Set();
        var result = [];

        root.querySelectorAll(FOCUSABLE + ', ' + EPISODE).forEach(function(element) {
            if (element.disabled || element.tabIndex < 0 && !element.matches('a, button, ' + EPISODE) || element.closest('[inert]') || isBox(element)) {
                return;
            }
            var area = areaOf(element);
            var banner = element.closest(BANNER);
            if (banner && (!element.closest(BANNER_ACTIVE) || element.offsetHeight > 100)) {
                // its arrows, the logo and the link behind everything: there is a button for it
                return;
            }
            if (area !== element && area.matches(EPISODE)) {
                return;
            }
            if (area !== element) {
                // one element for a tile
                if (cards.has(area)) {
                    return;
                }
                cards.add(area);
                element = area.querySelector('a[href]') || element;
            } else if (!isVisible(element)) {
                return;
            }
            var r = area.getBoundingClientRect();
            if (r.width > 1 && r.height > 1 && !isCovered(area, r)) {
                result.push([element, r]);
            }
        });
        return result;
    }

    function focus(element) {
        element.focus({ preventScroll: true });
        if (document.activeElement !== element) {
            element.setAttribute('tabindex', '-1');
            element.focus({ preventScroll: true });
        }

        var smooth = { block: 'nearest', inline: 'nearest' };
        var r = areaOf(element).getBoundingClientRect();
        // keep the title of a row and the fixed header visible
        if (r.top < 140 || r.bottom > innerHeight - 40) {
            smooth.block = r.height < innerHeight - 200 ? 'center' : 'start';
        }
        areaOf(element).scrollIntoView(smooth);
    }

    function focusBanner(banner) {
        var button = candidates().find(function(c) { return banner.contains(c[0]); });
        if (button) {
            focus(button[0]);
        }
    }

    // the gap between two ranges, 0 if they overlap
    function gap(a1, a2, b1, b2) {
        return Math.max(0, b1 - a2, a1 - b2);
    }

    function move(key) {
        var list = candidates();
        var element = current();
        var banner = element && element.closest(BANNER);
        if (banner && !element.closest(BANNER_ACTIVE)) {
            // the banner has changed its title itself
            focusBanner(banner);
            element = current();
        }
        var from = element ? areaOf(element).getBoundingClientRect() : null;
        var box = dialog();

        if (!from || from.width === 0 || box && !box.contains(element)) {
            // the button to play, else the first one of the page itself, not of its header
            var first = !box && scrollY < 50 && DETAIL.test(location.pathname) && list.find(function(c) {
                return isPlayButton(c[0]);
            }) || list.find(function(c) {
                return box ? c[0].matches('button, input') : !c[0].closest('header, nav') && c[1].bottom > 0;
            }) || list[0];
            if (first) {
                focus(first[0]);
            }
            return;
        }

        var best = null;
        var bestScore = Infinity;
        var vertical = key === 'ArrowUp' || key === 'ArrowDown';
        var sign = key === 'ArrowDown' || key === 'ArrowRight' ? 1 : -1;

        list.forEach(function(c) {
            var r = c[1];
            if (c[0] === element || areaOf(c[0]) === areaOf(element)) {
                return;
            }
            // the header stays at the top while the page is scrolled
            if (key === 'ArrowUp' && scrollY > 50 && c[0].closest('header, nav')) {
                return;
            }
            var ahead;
            var beside;
            if (vertical) {
                ahead = sign > 0 ? r.top - from.bottom : from.top - r.bottom;
                beside = gap(from.left, from.right, r.left, r.right);
                // another column at the same height: it is beside, not above or below
                if (beside > 0 && ahead < 0) {
                    return;
                }
                // the hidden part of a row
                if (r.right <= 0 || r.left >= innerWidth) {
                    return;
                }
            } else {
                ahead = sign > 0 ? r.left - from.right : from.left - r.right;
                beside = gap(from.top, from.bottom, r.top, r.bottom);
                // left and right stay in the row
                if (beside > 0) {
                    return;
                }
                beside = Math.abs((r.top + r.bottom - from.top - from.bottom) / 2) / 4;
            }
            // they may overlap a little, but the centre must be ahead
            var centre = vertical ? (r.top + r.bottom - from.top - from.bottom) / 2 : (r.left + r.right - from.left - from.right) / 2;
            var size = vertical ? Math.min(r.height, from.height) : Math.min(r.width, from.width);
            if (centre * sign <= 0 || ahead < -size / 2) {
                return;
            }
            var score = Math.max(ahead, 0) + (vertical ? beside + Math.abs(r.left - from.left) * 0.02 : beside);
            if (score < bestScore) {
                bestScore = score;
                best = c[0];
            }
        });

        if (best) {
            focus(best);
        } else if (banner && !vertical) {
            var arrow = banner.querySelector(sign > 0 ? '[data-testid=right-arrow]' : '[data-testid=left-arrow]');
            if (arrow) {
                arrow.click();
                setTimeout(function() { focusBanner(banner); }, 700);
            }
        } else if (vertical && !openMenu()) {
            // the page loads more, or a text without links
            scrollBy({ top: sign * innerHeight / 2 });
        }
    }

    // ---- play

    function gtiOf(element) {
        for (var i = 0; i < element.attributes.length; i++) {
            var match = GTI.exec(decodeURIComponentSafe(element.attributes[i].value));
            if (match) {
                return match[0];
            }
        }
        return null;
    }

    function decodeURIComponentSafe(text) {
        try {
            return decodeURIComponent(text);
        } catch (e) {
            return text;
        }
    }

    function episodeOf(element) {
        var item = element && element.closest(EPISODE);
        var selector = item && item.querySelector('[id^="selector-amzn1.dv.gti."]');
        return selector ? { id: GTI.exec(selector.id)[0], title: textOf(item.querySelector('h3')) } : null;
    }

    function textOf(element) {
        return element ? element.textContent.trim().slice(0, 200) : '';
    }

    function pageTitle() {
        var heading = document.querySelector('h1');
        return textOf(heading) || (heading && heading.querySelector('img') || {}).alt || document.title;
    }

    // The link of a button to play contains the video, for a series the episode. Without an account
    // in the browser it is part of the link to sign in: the player has its own account.
    function playLinkId(element) {
        if (!element.matches('a[href]')) {
            return null;
        }
        var link = decodeURIComponentSafe(element.getAttribute('href'));
        var match = /[?&]autoplay=1(?=&|$)/.test(link) && DETAIL.exec(link);
        return match ? match[1] : null;
    }

    function videoOf(element) {
        var video = episodeOf(element);
        if (video) {
            return video;
        }
        var id = playLinkId(element);
        if (id) {
            var tile = areaOf(element);
            return { id: id, title: tile !== element && (tile.dataset.cardTitle || element.getAttribute('aria-label')) || pageTitle() };
        }
        for (var e = element; e && e !== document.body && e.attributes.length < 40; e = e.parentElement) {
            var gti = gtiOf(e);
            if (gti) {
                return { id: gti, title: pageTitle() };
            }
            if (e.matches(CARD)) {
                break;
            }
        }
        return videoOfPage();
    }

    function videoOfPage() {
        var match = DETAIL.exec(location.pathname);
        if (!match) {
            return null;
        }
        var button = document.querySelector('a[data-testid^="dp-atf"][data-testid*="play"]');
        return { id: button && playLinkId(button) || match[1], title: pageTitle() };
    }

    function play(video) {
        if (!video) {
            show('Kein Video gefunden');
            return;
        }
        show('Wird abgespielt: ' + video.title);
        playPrime(video.id, video.title);
    }

    function isTrailer(element) {
        return element.matches('a[href*="autoplay=trailer"]');
    }

    function isLive(element) {
        return element.matches('button') && /live ansehen$/i.test(element.getAttribute('aria-label') || '');
    }

    function isPlayButton(element) {
        if (playLinkId(element)) {
            return true;
        }
        if (element.matches('a[href]')) {
            // to subscribe, buy or sign in
            if (/\/(offers|signup|auth-redirect|ap)(\/|$)/.test(element.pathname)) {
                return false;
            }
        }
        var names = (element.dataset.testid || '') + ' ' + (element.dataset.automationId || '');
        return element.hasAttribute('data-pv-play-key') ||
            /(^|[\s_-])play(-?button|-?btn|-?icon)?([\s_-]|$)/i.test(names) ||
            /^(abspielen|weiterschauen|fortsetzen|wiedergeben|jetzt ansehen|play\b|resume\b|watch now\b|(staffel \d+[,:]? )?(folge|episode) \d+ (abspielen|ansehen|wiedergeben|fortsetzen|weiterschauen))/i
                .test((element.getAttribute('aria-label') || element.textContent).trim());
    }

    document.addEventListener('click', function(event) {
        var button = event.target.closest && event.target.closest('a, button, [role=button], [data-pv-play-key]');
        if (button && button.matches('a[href]')) {
            sessionStorage.setItem(focusKey(), linkId(button));
        }
        if (button && button.matches('button, [role=button], input') && /\d[.,]\d\d\s*(€|EUR)|(€|\$|£)\s*\d/.test(button.textContent) && !isPlayButton(button)) {
            // one key too much would buy it
            event.preventDefault();
            event.stopImmediatePropagation();
            show('Kaufen und Leihen ist mit der Fernbedienung gesperrt');
            return;
        }
        if (!button || !isPlayButton(button) && !isLive(button) && !isTrailer(button)) {
            return;
        }
        event.preventDefault();
        event.stopImmediatePropagation();
        if (isTrailer(button) || isLive(button)) {
            show((isLive(button) ? 'Live-Sender' : 'Trailer') + ' werden noch nicht unterstützt');
            return;
        }
        play(videoOf(button));
    }, true);

    // ---- keyboard on the screen

    var LAYOUTS = {
        lower: ['1234567890ß', 'qwertzuiopü', 'asdfghjklöä', 'yxcvbnm.-_@'],
        upper: ['1234567890ẞ', 'QWERTZUIOPÜ', 'ASDFGHJKLÖÄ', 'YXCVBNM.-_@'],
        signs: ['1234567890€', '!"#$%&\'()*+', ',-./:;<=>?@', '[\\]^_`{|}~§']
    };
    // [name, columns], the last row of all layouts
    var FUNCTIONS = [['shift', 2], ['signs', 2], ['space', 3], ['delete', 2], ['done', 2]];
    var COLUMNS = 11;

    var keyboard = null;    // {field, layout, row, column, box}

    function hasKeyboard(element) {
        return element.matches('textarea, input:not([type]), input[type=text], input[type=search], input[type=email], input[type=password], ' +
            'input[type=tel], input[type=url], input[type=number]') && !element.readOnly;
    }

    function openKeyboard(field) {
        var box = document.createElement('div');
        box.id = 'cef-prime-keyboard';
        box.setAttribute('popover', 'manual');
        document.documentElement.appendChild(box);
        // above the dialogs of the page, too
        box.showPopover();
        keyboard = { field: field, layout: 'lower', row: 1, column: 0, box: box };
        drawKeyboard();

        var hidden = field.getBoundingClientRect().bottom + 20 - box.getBoundingClientRect().top;
        if (hidden > 0) {
            scrollBy({ top: hidden });
        }
    }

    function closeKeyboard() {
        keyboard.box.remove();
        keyboard = null;
    }

    // the page may have replaced its text field
    function keyboardField() {
        if (!keyboard.field.isConnected && current() && hasKeyboard(current())) {
            keyboard.field = current();
        }
        return keyboard.field;
    }

    function functionAt(column) {
        for (var i = 0, end = 0; i < FUNCTIONS.length; i++) {
            end += FUNCTIONS[i][1];
            if (column < end) {
                return i;
            }
        }
    }

    function drawKeyboard() {
        var field = keyboardField();
        var rows = LAYOUTS[keyboard.layout];
        var names = {
            shift: keyboard.layout === 'upper' ? 'abc' : 'ABC',
            signs: keyboard.layout === 'signs' ? 'abc' : '#+=',
            space: 'Leerzeichen',
            delete: 'Löschen',
            done: nextField(field) ? 'Weiter' : 'Fertig'
        };

        var text = document.createElement('div');
        text.className = 'cef-text';
        var content = document.createElement('span');
        content.textContent = (field.type === 'password' ? '•'.repeat(field.value.length) : field.value) + '|';
        text.appendChild(content);

        var keys = document.createElement('div');
        keys.className = 'cef-keys';
        function add(name, columns, selected) {
            var key = document.createElement('div');
            key.textContent = name;
            key.style.gridColumn = 'span ' + columns;
            key.classList.toggle('cef-selected', selected);
            keys.appendChild(key);
        }
        rows.forEach(function(row, y) {
            Array.from(row).forEach(function(character, x) {
                add(character, 1, y === keyboard.row && x === keyboard.column);
            });
        });
        FUNCTIONS.forEach(function(f, i) {
            add(names[f[0]], f[1], keyboard.row === rows.length && functionAt(keyboard.column) === i);
        });
        keyboard.box.replaceChildren(text, keys);
    }

    // The page must notice it: some replace the setter of their fields
    function setText(field, value) {
        if (field.maxLength >= 0 && value.length > field.maxLength) {
            return;
        }
        var type = field.matches('textarea') ? HTMLTextAreaElement : HTMLInputElement;
        Object.getOwnPropertyDescriptor(type.prototype, 'value').set.call(field, value);
        field.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText' }));
    }

    function nextField(field) {
        return field.form && Array.from(field.form.elements).find(function(e) {
            return e !== field && hasKeyboard(e) && !e.disabled && e.value === '' && isVisible(e) &&
                (field.compareDocumentPosition(e) & Node.DOCUMENT_POSITION_FOLLOWING);
        }) || null;
    }

    function finishText() {
        var field = keyboardField();
        var next = nextField(field);
        closeKeyboard();
        field.dispatchEvent(new Event('change', { bubbles: true }));
        if (next) {
            focus(next);
            openKeyboard(next);
        } else if (field.form) {
            var button = Array.from(field.form.elements).find(function(e) {
                return e.type === 'submit' && !e.disabled && isVisible(e);
            });
            if (button) {
                button.click();
            } else {
                field.form.requestSubmit();
            }
        }
    }

    function pressKey(repeat) {
        var field = keyboardField();
        var rows = LAYOUTS[keyboard.layout];
        var name = keyboard.row === rows.length ? FUNCTIONS[functionAt(keyboard.column)][0] : '';
        if (repeat && name !== 'delete') {
            return;
        }
        switch (name) {
            case 'shift':
                keyboard.layout = keyboard.layout === 'upper' ? 'lower' : 'upper';
                break;
            case 'signs':
                keyboard.layout = keyboard.layout === 'signs' ? 'lower' : 'signs';
                break;
            case 'space':
                setText(field, field.value + ' ');
                break;
            case 'delete':
                setText(field, Array.from(field.value).slice(0, -1).join(''));
                break;
            case 'done':
                finishText();
                return;
            default:
                setText(field, field.value + rows[keyboard.row][keyboard.column]);
        }
        drawKeyboard();
    }

    function moveKey(key) {
        var rows = LAYOUTS[keyboard.layout].length + 1;
        if (key === 'ArrowUp' || key === 'ArrowDown') {
            keyboard.row = (keyboard.row + (key === 'ArrowDown' ? 1 : -1) + rows) % rows;
        } else {
            var step = key === 'ArrowRight' ? 1 : -1;
            var before = functionAt(keyboard.column);
            do {
                keyboard.column = (keyboard.column + step + COLUMNS) % COLUMNS;
            } while (keyboard.row === rows - 1 && functionAt(keyboard.column) === before);
        }
        drawKeyboard();
    }

    // true: the key was for the keyboard
    function keyboardKey(event) {
        if (!keyboardField().isConnected) {
            closeKeyboard();
            return false;
        }
        if (event.key === 'Enter') {
            pressKey(event.repeat);
        } else if (/^Arrow(Left|Right|Up|Down)$/.test(event.key)) {
            moveKey(event.key);
        } else {
            return false;
        }
        return true;
    }

    // ---- keys

    function isText(element) {
        return !!element && element.matches('input:not([type=checkbox]):not([type=radio]):not([type=submit]):not([type=button]), textarea, select');
    }

    // window: before all functions of the page
    window.addEventListener('keydown', function(event) {
        keyPressed = true;
        if (keyboard && keyboardKey(event)) {
            event.preventDefault();
            event.stopImmediatePropagation();
            return;
        }
        var element = current();
        if (event.key === 'Enter' && element && !element.matches('select')) {
            // The key of the remote control has no character. A button needs it, a link doesn't.
            event.preventDefault();
            event.stopImmediatePropagation();
            if (event.repeat) {
                return;
            }
            if (element.matches(EPISODE)) {
                play(videoOf(element));
            } else if (element.hasAttribute('aria-expanded') && element.matches('button, [role=button]')) {
                toggleMenu(element);
            } else if (hasKeyboard(element)) {
                openKeyboard(element);
            } else {
                element.click();
            }
            return;
        }
        if (!/^Arrow(Left|Right|Up|Down)$/.test(event.key)) {
            return;
        }
        if (isText(element) && (/Left|Right/.test(event.key) || element.matches('select'))) {
            return;
        }
        event.preventDefault();
        event.stopImmediatePropagation();
        move(event.key);
    }, true);

    // the search moves the selection of its suggestions with it
    window.addEventListener('keyup', function(event) {
        if (keyboard) {
            event.preventDefault();
            event.stopImmediatePropagation();
        }
    }, true);

    function back() {
        if (keyboard) {
            closeKeyboard();
            return;
        }
        if (openMenu()) {
            closeMenu();
            return;
        }
        if (dialog()) {
            var before = dialog();
            var escape = { key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true, cancelable: true };
            (current() || document.body).dispatchEvent(new KeyboardEvent('keydown', escape));
            (current() || document.body).dispatchEvent(new KeyboardEvent('keyup', escape));
            setTimeout(function() {
                // e.g. the question for the cookies can't be closed
                if (dialog() === before) {
                    history.back();
                }
            }, 300);
            return;
        }
        // the page before the first one is the list of the applications
        history.back();
    }

    window.cefKeyPress = function(key) {
        switch (key) {
            case 'VK_BACK':
                back();
                break;
            case 'VK_PLAY':
            case 'VK_PLAY_PAUSE':
                var video = episodeOf(current()) || videoOfPage();
                if (!video && current()) {
                    // e.g. a tile: a series has no video itself, its page shows what can be played
                    current().click();
                } else {
                    play(video);
                }
                break;
        }
    };

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', setup);
    } else {
        setup();
    }
})();
