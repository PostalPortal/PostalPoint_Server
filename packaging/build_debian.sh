#!/bin/bash

# ARCH: "arm64" or "amd64"

case "$1" in
  arm64) ARCH=arm64; DEBARCH=arm64; ELF=AArch64 ;;
  amd64) ARCH=x64;   DEBARCH=amd64; ELF=X86-64  ;;
  *) echo "usage: $0 <arm64|amd64>" >&2; exit 1 ;;
esac

# Make sure working dir is same as script dir
cd "$(dirname "$0")"

mkdir -p ../build

cp -r ../src/. ../build/

cd ../build

rm -r node_modules || true

npm install -g clean-modules

if [ ! -f ~/.local/bin/node-prune ]; then
    echo "Installing node-prune"
    mkdir -p ~/.local/bin/
    mkdir -p tmp
    wget https://github.com/tj/node-prune/releases/download/v1.0.1/node-prune_1.0.1_linux_amd64.tar.gz -O tmp/nodeprune.tar.gz
    cd tmp
    tar -zxvf nodeprune.tar.gz
    mv node-prune ~/.local/bin/
    cd ..
    rm -rf tmp
fi


REAL_UID=$(awk '/^Uid:/{print $2}' /proc/self/status)
REAL_GID=$(awk '/^Gid:/{print $2}' /proc/self/status)

docker run --rm --platform "linux/$DEBARCH" -v "$PWD:/build" -w /build \
  node:22-bookworm sh -c "npm install --omit=dev && chown -R $REAL_UID:$REAL_GID /build"

cd ../packaging

mkdir -p out

VERSION=$(cat ../versionname)
REVISION=1
FILENAME="postalpoint-server_$VERSION-${REVISION}_$DEBARCH.deb"
INSTALLSIZE=0

mkdir -p debian/usr/lib/postalpoint-server
mkdir -p debian/var/lib/postalpoint-server
mkdir -p debian/etc/postalpoint-server

function clean_exit() {
	echo "Cleaning up"
	sed -i "s/$VERSION/VERSION/" debian/DEBIAN/control
    sed -i "s/$INSTALLSIZE/INSTALLSIZE/" debian/DEBIAN/control
    sed -i "s/$DEBARCH/ARCH/" debian/DEBIAN/control
    rm -rf debian/usr/lib/postalpoint-server
	exit 0
}

trap "clean_exit" 2

echo "Copying files from ../build"

rsync -r ../build/ debian/usr/lib/postalpoint-server

cd debian/usr/lib/postalpoint-server

echo "Cleaning cruft from node_modules"

clean-modules --yes
command -v node-prune >/dev/null 2>&1 && node-prune || true

sed -i 's/"installsource": "source"/"installsource": "debian"/' package.json
cd ../../../../

INSTALLSIZE=$(du -ks debian/usr|cut -f 1)

sed -i "s/INSTALLSIZE/$INSTALLSIZE/" debian/DEBIAN/control
sed -i "s/ARCH/$DEBARCH/" debian/DEBIAN/control
sed -i "s/VERSION/$VERSION/" debian/DEBIAN/control

chmod -R 755 debian/usr/lib/postalpoint-server
chown -R root:root debian/usr/lib/postalpoint-server

chmod -R 644 debian/lib/systemd/system/postalpoint-server.service
chown -R root:root debian/lib/systemd/system/postalpoint-server.service

chmod -R 750 debian/etc/postalpoint-server
chmod 644 debian/etc/postalpoint-server/config.toml

chmod 755 debian/usr/bin/postalpoint-server
chown root:root debian/usr/bin/postalpoint-server
chmod 755 debian/usr/bin/postalpoint-cli
chown root:root debian/usr/bin/postalpoint-cli

chmod 755 debian/DEBIAN/{postinst,postrm,prerm}

mkdir -p out

dpkg-deb -b debian "out/$FILENAME"

clean_exit