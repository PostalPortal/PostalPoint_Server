#!/bin/bash

cd packaging

mkdir -p out

VERSION=$(cat ../versionname)
REVISION=1
FILENAME="postalpoint-server_$VERSION-${REVISION}_all.deb"
INSTALLSIZE=0

mkdir -p debian/usr/lib/postalpoint-server
mkdir -p debian/var/lib/postalpoint-server
mkdir -p debian/etc/postalpoint-server

function clean_exit() {
	echo "Cleaning up"
	sed -i "s/$VERSION/VERSION/" debian/DEBIAN/control
    sed -i "s/$INSTALLSIZE/INSTALLSIZE/" debian/DEBIAN/control
    rm -rf debian/usr/lib/postalpoint-server
	exit 0
}

trap "clean_exit" 2

sed -i "s/VERSION/$VERSION/" debian/DEBIAN/control

echo "Copying files from ../build"

rsync -r ../build/ debian/usr/lib/postalpoint-server

cd debian/usr/lib/postalpoint-server
clean-modules --yes
sed -i 's/"installsource": "source"/"installsource": "debian"/' package.json
cd ../../../../

INSTALLSIZE=$(du -ks debian/usr|cut -f 1)

sed -i "s/INSTALLSIZE/$INSTALLSIZE/" debian/DEBIAN/control

chmod -R 755 debian/usr/lib/postalpoint-server
chown -R root:root debian/usr/lib/postalpoint-server

chmod 755 debian/usr/bin/postalpoint-server
chown root:root debian/usr/bin/postalpoint-server

mkdir -p out

dpkg-deb -b debian "out/$FILENAME"

clean_exit