#!/bin/bash

echo "Formatting nvme0n1 in 5 seconds..."
sleep 1
echo "Formatting nvme0n1 in 4 seconds..."
sleep 1
echo "Formatting nvme0n1 in 3 seconds..."
sleep 1
echo "Formatting nvme0n1 in 2 seconds..."
sleep 1
echo "Formatting nvme0n1 in 1 seconds..."
sleep 1
echo "Formatting nvme0n1..."

parted -s /dev/nvme0n1 mklabel gpt mkpart primary ext4 1MiB 100%
mkfs.ext4 -L postalpoint /dev/nvme0n1p1

UUID=$(blkid -s UUID -o value /dev/nvme0n1p1)

sed -i "s/REPLACE-WITH-UUID/$UUID/" /usr/lib/systemd/system/srv-postalpoint.mount

mkdir -p /srv/postalpoint

systemctl daemon-reload

systemctl enable --now srv-postalpoint.mount postalpoint-volume-perms.service