#!/bin/bash


CEF_FILE_X86="https://cef-builds.spotifycdn.com/cef_binary_158.0.7%2Bg8900448%2Bchromium-158.0.8127.108_linux64_minimal.tar.bz2"
CEF_FILE_ARM64="https://cef-builds.spotifycdn.com/cef_binary_158.0.7%2Bg8900448%2Bchromium-158.0.8127.108_linuxarm64_minimal.tar.bz2"
CEF_FILE_ARM="https://cef-builds.spotifycdn.com/cef_binary_158.0.7%2Bg8900448%2Bchromium-158.0.8127.108_linuxarm_minimal.tar.bz2"

# Default
CEF_FILE=${CEF_FILE_X86}

if [ "$1" = "x86" ]; then
  CEF_FILE=${CEF_FILE_X86}
elif [ "$1" = "arm64" ]; then
  CEF_FILE=${CEF_FILE_ARM64}
elif [ "$1" = "arm" ]; then
  CEF_FILE=${CEF_FILE_ARM}
fi

# version and architecture of the wanted CEF
CEF_VERSION=$(basename "${CEF_FILE}" | sed -e 's/%2B/+/g' -e 's/^cef_binary_//' -e 's/_linux.*//')

case "${CEF_FILE}" in
  *_linuxarm64_*) CEF_ARCH="arm64" ;;
  *_linuxarm_*)   CEF_ARCH="arm" ;;
  *)              CEF_ARCH="x86" ;;
esac

# version of the CEF in a directory
cef_version() {
  sed -n 's/^#define CEF_VERSION "\(.*\)"/\1/p' "$1/include/cef_version.h" 2>/dev/null
}

# architecture of the CEF in a directory: the machine in the ELF header
cef_arch() {
  case "$(od -An -tx1 -j18 -N2 "$1/Release/libcef.so" 2>/dev/null | tr -d ' ')" in
    3e00) echo "x86" ;;
    b700) echo "arm64" ;;
    2800) echo "arm" ;;
    *)    echo "unknown" ;;
  esac
}

is_wanted_cef() {
  [ "$(cef_version "$1")" = "${CEF_VERSION}" ] && [ "$(cef_arch "$1")" = "${CEF_ARCH}" ]
}

#
# download cef
#
# Another version (e.g. after an upgrade) is kept as subprojects/cef-<version>-<arch>
# and used again as soon as it is wanted. A link belongs to the packager, it isn't changed.
#
if [ -L subprojects/cef ]; then
  if ! is_wanted_cef subprojects/cef; then
    echo "Warning: subprojects/cef is a link to CEF $(cef_version subprojects/cef), expected is ${CEF_VERSION}" >&2
  fi
elif ! is_wanted_cef subprojects/cef; then
  CEF_NEW="subprojects/cef-${CEF_VERSION}-${CEF_ARCH}"

  if ! is_wanted_cef "${CEF_NEW}"; then
    echo "Download CEF ${CEF_VERSION} (${CEF_ARCH})"
    CEF_TMP=$(mktemp -d subprojects/cef_download.XXXXXX) || exit 1
    trap 'rm -rf "${CEF_TMP}"' EXIT

    if ! curl -fL "${CEF_FILE}" -o "${CEF_TMP}/cef_minimal.tar.bz2" ||
       ! tar -C "${CEF_TMP}" -xf "${CEF_TMP}/cef_minimal.tar.bz2" ||
       ! is_wanted_cef "${CEF_TMP}"/cef_binary*; then
      echo "Error: the download of CEF ${CEF_VERSION} (${CEF_ARCH}) failed" >&2
      exit 1
    fi

    rm -rf "${CEF_NEW}"
    mv "${CEF_TMP}"/cef_binary* "${CEF_NEW}" || exit 1
  fi

  if [ -d subprojects/cef ]; then
    CEF_OLD="subprojects/cef-$(cef_version subprojects/cef)-$(cef_arch subprojects/cef)"
    if [ -e "${CEF_OLD}" ]; then
      CEF_OLD="${CEF_OLD}-$(date +%Y%m%d%H%M%S)"
    fi
    echo "Keep the previous CEF as ${CEF_OLD}"
    mv subprojects/cef "${CEF_OLD}" || exit 1
  fi
  mv "${CEF_NEW}" subprojects/cef || exit 1

  # an existing build folder has to compile everything again, the files of the archive are older
  find subprojects/cef -type f -exec touch {} +
fi

#
# Prepare cef release
#
if [[ "$#" -gt 1 ]]; then
  if ! cmp -s subprojects/cef/Release/libcef.so "$2/Release/libcef.so"; then
      mkdir -p "$2/Release"
      # a running browser keeps its files
      cp -a --remove-destination subprojects/cef/Resources/* "$2/Release"
      cp -a --remove-destination subprojects/cef/Release/* "$2/Release"
  fi
fi

exit 0
