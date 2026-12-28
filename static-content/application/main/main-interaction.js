// The start page: the applications of apps.json in groups, each a grid with some columns.

var COLUMNS = 3;

var scene = {
    // the rows of all groups, each an array of the elements
    rows: [],
    row: 0,
    column: 0,

    initialize: function(groups) {
        var list = document.getElementById('applist');

        groups.forEach(function(group) {
            var title = document.createElement('div');
            title.className = 'group_title';
            title.textContent = group.title;
            list.appendChild(title);

            var grid = document.createElement('div');
            grid.className = 'group';
            list.appendChild(grid);

            group.apps.forEach(function(app, index) {
                var item = document.createElement('div');
                item.className = 'app';
                item.textContent = app.name;
                item.setAttribute('data-url', app.url);
                grid.appendChild(item);

                if (index % COLUMNS === 0) {
                    scene.rows.push([]);
                }
                scene.rows[scene.rows.length - 1].push(item);
            });
        });

        this.select(0, 0);
    },

    selected: function() {
        var row = this.rows[this.row];
        // a short row keeps the column for the next one
        return row ? row[Math.min(this.column, row.length - 1)] : null;
    },

    select: function(row, column) {
        if (this.rows.length === 0) {
            return;
        }

        var old = this.selected();
        if (old) {
            old.classList.remove('selected');
        }

        this.row = (row + this.rows.length) % this.rows.length;
        this.column = column;

        var item = this.selected();
        item.classList.add('selected');
        item.scrollIntoView({ block: 'nearest' });
    },

    // left and right continue in the previous and next row
    move: function(step) {
        var column = Math.min(this.column, this.rows[this.row].length - 1) + step;

        if (column < 0) {
            var previous = (this.row - 1 + this.rows.length) % this.rows.length;
            this.select(previous, this.rows[previous].length - 1);
        } else if (column >= this.rows[this.row].length) {
            this.select(this.row + 1, 0);
        } else {
            this.select(this.row, column);
        }
    }
};

// returns true, if the key is used
function handleKeyCode(kc) {
    if (kc === VK_RED) {
        // load TV Station Application
        window.cefRedButton(window.HBBTV_POLYFILL_NS.currentChannel.channelId);
        return true;
    }

    if (scene.rows.length === 0) {
        return false;
    }

    switch (kc) {
        case VK_UP:
            scene.select(scene.row - 1, scene.column);
            return true;
        case VK_DOWN:
            scene.select(scene.row + 1, scene.column);
            return true;
        case VK_LEFT:
            scene.move(-1);
            return true;
        case VK_RIGHT:
            scene.move(1);
            return true;
        case VK_ENTER:
            window.cefLoadUrl(scene.selected().getAttribute('data-url'));
            return true;
    }

    return false;
}

function loadApps() {
    var request = new XMLHttpRequest();

    request.onloadend = function() {
        try {
            if (request.status !== 200) {
                throw new Error('status ' + request.status);
            }
            scene.initialize(JSON.parse(request.responseText));
        } catch (e) {
            console.error('apps.json: ' + e);
            document.getElementById('applist').textContent = 'apps.json: ' + e.message;
        }
    };

    request.open('GET', 'apps.json');
    request.send();
}

// app entry function
function start() {
    document.addEventListener('keydown', function(e) {
        if (handleKeyCode(e.keyCode)) {
            e.preventDefault();
        }
    }, false);

    loadApps();

    try {
        var appManager = document.getElementById('applicationManager');
        var appObject = appManager.getOwnerApplication(document);
        if (appObject !== null) {
            appObject.show();
        }
    } catch (e) {
        // this is not an HbbTV client
    }
}
