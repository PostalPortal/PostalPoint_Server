#!/bin/bash

mkdir -p out

VERSION=$(cat versionname)
REVISION=1
FILENAME="postalpoint-server-embedded_$VERSION-${REVISION}_arm64.deb"
INSTALLSIZE=0

function clean_exit() {
	echo "Cleaning up"
	sed -i "s/$VERSION/VERSION/" debian/DEBIAN/control
    sed -i "s/$INSTALLSIZE/INSTALLSIZE/" debian/DEBIAN/control
	exit 0
}

trap "clean_exit" 2

sed -i "s/VERSION/$VERSION/" debian/DEBIAN/control

echo "Copying files from ../build"

INSTALLSIZE=$(du -ks debian|cut -f 1)

sed -i "s/INSTALLSIZE/$INSTALLSIZE/" debian/DEBIAN/control

chmod 755 debian/DEBIAN/postinst
chmod -R 755 debian/boot
chmod -R 755 debian/etc
chmod -R 755 debian/usr
chmod -R 644 debian/usr/lib/systemd/system/*
chown -R root:root debian/boot
chown -R root:root debian/etc
chown -R root:root debian/usr

mkdir -p out

dpkg-deb -b debian "out/$FILENAME"

clean_exit
