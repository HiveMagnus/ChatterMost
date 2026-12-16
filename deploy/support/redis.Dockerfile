# Keep the official Redis build, setpriv handoff and UID. Only the affected
# Alpine package families change, with signature verification enabled.
FROM mirror.gcr.io/library/redis:7.4-alpine@sha256:7f7d30b7fdd09467bac58198a1f166dd69789d348d4fe859cccb20e0cf287fbe AS clean
# Alpine's signed 3.22 indexes carry distinct patched BusyBox revisions.
RUN set -eu; \
    test "$REDIS_VERSION" = 7.4.12; \
    case "$(apk --print-arch)" in \
        x86_64) busybox=1.37.0-r23 ;; \
        aarch64) busybox=1.37.0-r21 ;; \
        *) exit 1 ;; \
    esac; \
    apk add --no-cache --upgrade "busybox=$busybox" "busybox-binsh=$busybox" "ssl_client=$busybox" \
        libcrypto3=3.5.10-r0 libssl3=3.5.10-r0 zlib=1.4-r0

# Copy only the patched filesystem, leaving old library layers out of the image.
FROM scratch
COPY --from=clean / /
ENV PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin REDIS_VERSION=7.4.12
WORKDIR /data
VOLUME ["/data"]
EXPOSE 6379
ENTRYPOINT ["docker-entrypoint.sh"]
CMD ["redis-server"]
