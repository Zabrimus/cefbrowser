# cefbrowser 
Works together with [vdr-plugin-web](https://github.com/Zabrimus/vdr-plugin-web) and [remotetranscode](https://github.com/Zabrimus/remotetranscode) to show HbbTV application and stream videos.

### Dependencies (cross compile, Ubuntu 22.04)
#### arm
```
apt install -y zlib1g-dev:armhf libssl-dev:armhf libcrypt-dev:armhf libglib2.0-dev:armhf libnss3-dev:armhf \
        libatk1.0-dev:armhf libatk-bridge2.0-dev:armhf libcups2-dev:armhf libxcomposite-dev:armhf libxdamage-dev:armhf \
        libxrandr-dev:armhf libgbm-dev:armhf libxkbcommon-dev:armhf libpango1.0-dev:armhf libasound2-dev:armhf
```

#### arm64
```
sudo apt install -y zlib1g-dev:arm64 libssl-dev:arm64 libcrypt-dev:arm64 libglib2.0-dev:arm64 libnss3-dev:arm64 \
        libatk1.0-dev:arm64 libatk-bridge2.0-dev:arm64 libcups2-dev:arm64 libxcomposite-dev:arm64 libxdamage-dev:arm64 \
        libxrandr-dev:arm64 libgbm-dev:arm64 libxkbcommon-dev:arm64 libpango1.0-dev:arm64 libasound2-dev:arm64
```

### Build (default is x86)
```
./setup.sh <arm, arm64 or x86>
meson setup build
cd build
meson compile
meson install
```
The whole binary including all necessary files/libs exists in folder ```build/Release```.

An update of CEF needs no manual steps: the next build notices the new version in ```setup.sh``` and downloads it.
The previous one is kept as ```subprojects/cef-<version>-<arch>``` and used again if it is needed, e.g. after a
change of the branch. If not, it can be deleted.

With ```meson setup -Drelease_dir=false build``` cefbrowser is installed into the ```bindir``` of the prefix
instead, its static content into ```staticdir``` (```<prefix>/cefbrowser``` by default). The browser writes
to the static content, so it must be writable; cefbrowser needs it as ```--staticPath```.
```-Dcef_libdir``` names the directory of an installed libcef.so.

### Configuration
A default configuration can be found in folder config: ```sockets.ini```.

:fire: All ports/ip addresses in ```sockets.ini``` must be the same as for ```vdr-plugin-web``` and ```remotetranscoder```.
It's safe to use the same sockets.ini for all of the three parts (vdr-plugin-web, cefbrowser, remotetranscoder). 

### Start
Change to directory ```build/Release```, or start the installed cefbrowser (```release_dir=false```) with ```--staticPath```.

```./cefbrowser  --config=/path/to/sockets.ini --remote-allow-origins=http://localhost:9222```

or if you don't need the possibility to debug the application in Chrome

```./cefbrowser  --config=/path/to/sockets.ini```

### Parameters
cefbrowser knows parameters which exists exclusively for the browser. 
Apart from these parameter a huge list of other parameters exists. 
Nearly of parameters of Chromium can be used. See e.g. [here](https://peter.sh/experiments/chromium-command-line-switches/). 
It's up to you to decide what you want to use and test ;)

```
-c / --config </path/to/sockets.ini>   (mandatory parameter)
-l / --loglevel <level> (from 0 to 4, where 4 means very, very verbose logging)
-z / --zoom <value> Zooms the http page to the desired width. 
         The result often looks much better than the default value 1280.
         The downside is, that more data needs to be processed or send.
         Valid values are: 1280, 1920, 2560 and 3840
-q / --osdqoi The images between the browser and VDR are compressed using 
         [qoi](https://qoiformat.org/) and are transferred via TCP/IP over 
         the network. With this option the browser can be started on a 
         different machine as VDR.                      
         With the setup option "OSD in shared memory" of vdr-plugin-web the
         browser writes the OSD into a file of /dev/shm and only tells VDR the
         changed regions. This needs VDR on the same machine, otherwise the
         OSD is sent via TCP/IP again.
-f / --fullosd Normally only changed parts of the OSD are exchanged between 
         the browser and VDR. With this option the full OSD will exchanged. 
         This is much slower but could lead to visual better results.
-p / --profilePath <path> Defines the path where cefbrowser shall 
         save his profile data
-s / --staticPath <path> Mandatory static content can be found in 
         this directory. E.g. css, html, javascript and so on.
-b / --bindall The browser uses every network interface. Could lead to 
         interesting effects if Docker/Incus/LXD is also installed.                  
-r / --remotedebug <port> Enables the Chromium DevTools on the given
         port (e.g. 9222). Disabled by default.
-m / --measure Logs (level info) the time from a key to the frame at VDR
         and every 5 seconds statistics of the OSD transfer.
-j / --joyncommand </path/to/command> VDR can't show videos with DRM. With this
         option the ones of Joyn are shown on the same device instead of VDR: the
         application leaves its player and the command is called. Its parameters are
         the url and the title of the page, the url of the manifest and the length of
         the video in seconds (empty if unknown). Live streams aren't supported.
         config/joyn-kodi.py is the command for VDR*ELEC: it detaches the output
         device of VDR, plays the video in Kodi and returns to VDR when the video is
         stopped. The requirements are described in the script.
         Kodi starts with its own small data directory /storage/.kodi-video to be faster:
         no scan of the library, no updates and only the necessary add-ons. Install,
         update and configure the add-ons in the normal Kodi, they are shared.
-v / --primecommand </path/to/command> Plays the videos of Amazon Prime Video, an
         entry of the application list. The browser shows its website, controlled with
         the arrows, OK, Back and Play (plays the video of the page or the episode with
         the focus). OK on a text field opens a keyboard on the screen, e.g. to search.
         The videos have DRM, so the command is called instead of a player.
         Its parameters are the url of the page, the title and the id of the video.
         config/joyn-kodi.py is the command for VDR*ELEC, too. It needs the add-on
         "Amazon VOD" in Kodi, signed in. The browser itself needs no account, but then
         it doesn't show personal lists. Buying, trailers and live channels aren't
         supported.
-k / --adblock </path/to/directory> Blocks the requests which match the filter lists
         (all *.txt files) in this directory, see "Filter lists". Without this
         option nothing is blocked.
```

### Filter lists
cefbrowser can block requests with filter lists in the syntax of EasyList and uBlock Origin. This needs
[adblock-rust](https://github.com/brave/adblock-rust) with a C interface, in VDR*ELEC the package ```_adblock-rust```.
The library is optional: ```meson setup``` uses it if pkg-config finds ```adblock```, otherwise cefbrowser is
built without it. ```-Dadblock=enabled``` stops with an error if it is missing, ```-Dadblock=disabled``` never uses it.

cefbrowser contains no lists. Copy them into the directory of ```--adblock``` and restart cefbrowser. Only requests
are blocked, elements of the page are not hidden. The lists don't apply to Prime Video, Amazon and YouTube.

### Logging
Log entries will be written to stdout/stderr.

### Tested channels
- Das Erste
- ZDF

#### Tested installation of cefbrowser in VDR*ELEC
Two zip files of https://github.com/Zabrimus/VDRSternELEC/releases are needed, choose the ones for your system:
```
<system>-addon.cefruntime-<version>.zip     the CEF binaries
<system>-addon.cefbrowser-<version>.zip     cefbrowser
```
Install both with
```
install.sh -R <URL of cefruntime>
install.sh -c <URL of cefbrowser>
```
Without an URL the files ```/storage/.update/addon-cefruntime.zip``` and ```/storage/.update/addon-cefbrowser.zip```
are used. A cefbrowser built with another version of CEF needs the matching cefruntime too.

Start the script ```/usr/local/bin/install.sh -w```
This script installs all necessary files.

Adapt the configuration file ```/storage/.config/vdropt/sockets.ini``` accordingly. The default configuration uses in all cases localhost.
  ```
  [vdr]
  http_ip = 127.0.0.1
  http_port = 50000

  [browser]
  http_ip = 127.0.0.1
  http_port = 50001

  [transcoder]
  http_ip = 127.0.0.1
  http_port = 50002
  ```
 
- Optional: hbbtv sqllite3 database

   For Vodafone West users a prefilled database exists in ```/storage/cefbrowser/data/database```.
   ```
   cp /storage/browser/cefbrowser/database/Vodafone_West_hbbtv_urls.db /storage/browser/cefbrowser/database/hbbtv_urls.db
   ```
   Everony else needs to copy an already existing database or have to prefill the database. 
   A channel switch to the desired channel and wait some minutes is sufficient.

reboot

- Choose a channel in VDR and goto Menu/Web. Wait or press directly the red button.

## YouTube
The application list contains YouTube: the website for TVs, controlled with the arrows, OK and
Back. VDR plays the videos, remotetranscode is needed for this. Sign in with the phone, with the
remote control or watch as guest. YouTube may ask guests to sign in before it plays a video.

## joyn
DRM Videos will be played in Kodi, Non-DRM Videos in VDR as usual.
(currently tested only in CoreELEC-22 with an odroid N2+)

- Start Kodi
- Install kodinerds repository (https://repo.kodinerds.net/) in Kodi.
- Install joyn Addon from kodinerds repository.
- Start a video in joyn to install/configure widevine
- Many videos needs a registration in Joyn. This needs to be done twice: 
  in cefbrowser and also in Kodi

### Pitfalls:
- The useragent.ini could contain a too old useragent. Then joyn will not be available.