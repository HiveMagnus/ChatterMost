# Keep the official Redis build, setpriv handoff and UID. Only the affected
# Alpine package families change, with signature verification enabled.
ARG BASE=mirror.gcr.io/library/redis:7.4-alpine@sha256:7f7d30b7fdd09467bac58198a1f166dd69789d348d4fe859cccb20e0cf287fbe
FROM ${BASE} AS busybox-packages
RUN --mount=type=bind,source=build-busybox-apks.sh,target=/tmp/build-busybox-apks.sh \
    sh /tmp/build-busybox-apks.sh 7732e484bbaf1efe28b55b65c29297d56030c369 \
      dfac48bf622b7d11d31809e53f28c7376dc8cc66bf0ff919806732ef5366e843 1.37.0 24 1797720155

FROM ${BASE} AS clean
# Use the BusyBox revision from Alpine's signed 3.22 security updates.
RUN --mount=type=bind,from=busybox-packages,source=/busybox-apks,target=/tmp/busybox-apks \
    set -eu; \
    test "$REDIS_VERSION" = 7.4.12; \
    case "$(apk --print-arch)" in \
        x86_64) set -- busybox=1.37.0-r24 busybox-binsh=1.37.0-r24 ssl_client=1.37.0-r24 ;; \
        aarch64) \
            install -m 644 /tmp/busybox-apks/local-busybox.rsa.pub /etc/apk/keys/; \
            set -- /tmp/busybox-apks/*.apk ;; \
        *) exit 1 ;; \
    esac; \
    apk add --no-cache --upgrade "$@" libcrypto3=3.5.10-r0 libssl3=3.5.10-r0 zlib=1.4-r0; \
    if [ -e /etc/apk/keys/local-busybox.rsa.pub ]; then rm /etc/apk/keys/local-busybox.rsa.pub; fi

# Copy only the patched filesystem, leaving old library layers out of the image.
FROM scratch
COPY --from=clean / /
ENV PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin REDIS_VERSION=7.4.12
WORKDIR /data
VOLUME ["/data"]
EXPOSE 6379
ENTRYPOINT ["docker-entrypoint.sh"]
CMD ["redis-server"]
