#!/bin/sh
# Build the ARM64 packages from Alpine's release recipe while the signed
# repository index still points to older ARM64 binaries.
set -eu
revision=${1:?aports revision}
archive_hash=${2:?aports archive hash}
version=${3:?BusyBox version}
release=${4:?BusyBox package revision}
epoch=${5:?aports commit timestamp}
mkdir -p /busybox-apks
case "$(apk --print-arch)" in
    x86_64) exit 0 ;;
    aarch64) ;;
    *) exit 1 ;;
esac

apk add --no-cache alpine-sdk curl perl linux-headers openssl-dev
archive=/tmp/aports.tar.gz
curl --fail --silent --show-error --location --retry 3 --max-time 120 \
    "https://codeload.github.com/alpinelinux/aports/tar.gz/$revision" -o "$archive"
echo "$archive_hash  $archive" | sha256sum -c -
tar -xzf "$archive" -C /tmp "aports-$revision/main/busybox"
cd "/tmp/aports-$revision/main/busybox"
grep -Fx pkgname=busybox APKBUILD
grep -Fx "pkgver=$version" APKBUILD
grep -Fx "pkgrel=$release" APKBUILD

export PACKAGER_PRIVKEY=/tmp/local-busybox.rsa
openssl genrsa -out "$PACKAGER_PRIVKEY" 2048
openssl pkey -in "$PACKAGER_PRIVKEY" -pubout -out "$PACKAGER_PRIVKEY.pub"
install -m 644 "$PACKAGER_PRIVKEY.pub" /etc/apk/keys/local-busybox.rsa.pub
apk update
REPODEST=/tmp/repo SOURCE_DATE_EPOCH="$epoch" abuild -F -r
for name in busybox busybox-binsh ssl_client; do
    install -m 644 "/tmp/repo/main/aarch64/$name-$version-r$release.apk" /busybox-apks/
done
install -m 644 "$PACKAGER_PRIVKEY.pub" /busybox-apks/
