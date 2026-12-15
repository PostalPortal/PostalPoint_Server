#!/bin/bash

mkdir -p out

VERSION=$(cat versionname)
REVISION=1
FILENAME="postalpoint-server-embedded_$VERSION-${REVISION}_arm64.deb"
INSTALLSIZE=0

# sdmon (https://github.com/Ognian/sdmon, GPL-2.0) reads SD card health.
# Built from a pinned upstream commit as a static arm64 binary.
# Set SKIP_SDMON=1 to build without it; the backup service then logs that
# card health can't be checked and carries on.
SDMON_VERSION=v0.9.0
SDMON_COMMIT=4dff9b690e8d4454fada6abfbb6b32fcb794968c
SDMON_BIN=debian/usr/lib/postalpoint-server-embedded/bin/sdmon
SDMON_DOC=debian/usr/share/doc/postalpoint-server-embedded/sdmon

function build_sdmon() {
	if [ -n "$SKIP_SDMON" ]; then
		echo "SKIP_SDMON set; building without sdmon"
		return 0
	fi
	echo "Building sdmon $SDMON_VERSION"
	rm -rf build/sdmon
	git clone --quiet https://github.com/Ognian/sdmon.git build/sdmon || return 1
	git -C build/sdmon checkout --quiet "$SDMON_COMMIT" || return 1
	docker run --rm --platform linux/arm64 \
		-e VERSION_STRING="$SDMON_VERSION (${SDMON_COMMIT:0:7}) arm64" \
		-v "$PWD/build/sdmon/src:/src" -w /src alpine:3.20 \
		sh -c "apk add --no-cache build-base linux-headers >/dev/null && make && chown $(id -u):$(id -g) sdmon *.o" || return 1
	file build/sdmon/src/sdmon | grep -q "ARM aarch64" || { echo "sdmon build is not arm64" >&2; return 1; }
	install -D -m 0755 build/sdmon/src/sdmon "$SDMON_BIN"
	install -D -m 0644 build/sdmon/LICENSE "$SDMON_DOC/LICENSE"
	printf 'sdmon %s\nSource: https://github.com/Ognian/sdmon/tree/%s\nLicense: GPL-2.0 (see LICENSE)\n' \
		"$SDMON_VERSION" "$SDMON_COMMIT" > "$SDMON_DOC/SOURCE"
}

function clean_exit() {
	echo "Cleaning up"
	rm -rf debian/usr/lib/postalpoint-server-embedded/bin debian/usr/share/doc/postalpoint-server-embedded/sdmon
	sed -i "s/$VERSION/VERSION/" debian/DEBIAN/control
    sed -i "s/$INSTALLSIZE/INSTALLSIZE/" debian/DEBIAN/control
	exit "${1:-0}"
}

trap "clean_exit" 2

sed -i "s/VERSION/$VERSION/" debian/DEBIAN/control

build_sdmon || { echo "sdmon build failed (set SKIP_SDMON=1 to build without it)" >&2; clean_exit 1; }

INSTALLSIZE=$(du -ks debian|cut -f 1)

sed -i "s/INSTALLSIZE/$INSTALLSIZE/" debian/DEBIAN/control

chmod 755 debian/DEBIAN/{postinst,prerm,postrm}
chmod 644 debian/DEBIAN/conffiles
chmod -R 755 debian/boot
chmod -R 755 debian/etc
chmod -R 755 debian/usr
chmod -R 644 debian/usr/lib/systemd/system/*
chmod 644 debian/etc/postalpoint-server-embedded/sd-backup.json
chmod 644 debian/etc/udev/rules.d/*.rules
chmod 644 debian/etc/default/postalpoint-server-embedded
chown -R root:root debian/boot
chown -R root:root debian/etc
chown -R root:root debian/usr

mkdir -p out

dpkg-deb -b debian "out/$FILENAME" || clean_exit 1

clean_exit
