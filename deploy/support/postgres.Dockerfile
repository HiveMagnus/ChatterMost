# The digest is the Docker Official Image index, mirrored without changes.
ARG BASE=mirror.gcr.io/library/postgres:16-alpine@sha256:32d89e53fae4fdd5b1dfc4d5b3bab30ddc63bc11828467ac89f80e4fcb9ae585
FROM ${BASE} AS busybox-packages
RUN --mount=type=bind,source=build-busybox-apks.sh,target=/tmp/build-busybox-apks.sh \
    sh /tmp/build-busybox-apks.sh 6237f7c2daa1e39a746a51cc3901a4545d61e3a5 \
      abb411f3a7bf8136a925db26ff6506bea64b9ed27d6e35c5a2cda2c11e5370d2 1.38.0 13 1797714914

FROM ${BASE} AS clean
# Require Alpine package signatures and patch both upstream root handoffs.
# docker-enforce-initdb.sh is a symlink to docker-ensure-initdb.sh.
RUN --mount=type=bind,from=busybox-packages,source=/busybox-apks,target=/tmp/busybox-apks \
    set -eu; \
    test "$PG_VERSION" = 16.16; \
    case "$(apk --print-arch)" in \
        x86_64) set -- busybox=1.38.0-r13 busybox-binsh=1.38.0-r13 ssl_client=1.38.0-r13 ;; \
        aarch64) \
            install -m 644 /tmp/busybox-apks/local-busybox.rsa.pub /etc/apk/keys/; \
            set -- /tmp/busybox-apks/*.apk ;; \
        *) exit 1 ;; \
    esac; \
    apk add --no-cache --upgrade "$@" su-exec=0.3-r0; \
    if [ -e /etc/apk/keys/local-busybox.rsa.pub ]; then rm /etc/apk/keys/local-busybox.rsa.pub; fi; \
    for file in /usr/local/bin/docker-entrypoint.sh /usr/local/bin/docker-ensure-initdb.sh; do \
        test "$(grep -c 'exec gosu postgres ' "$file")" = 1; \
        sed -i 's@exec gosu postgres @exec /sbin/su-exec postgres @' "$file"; \
        bash -n "$file"; \
    done; \
    rm /usr/local/bin/gosu; \
    if grep -w gosu /usr/local/bin/docker-*.sh; then exit 1; fi; \
    test "$(/sbin/su-exec postgres id -u)" = 70

# Only the cleaned filesystem ships. Keep upstream root initialization, volume
# layout, fast shutdown and Compose's external pg_isready probe.
FROM scratch
COPY --from=clean / /
ENV PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin \
    LANG=en_US.utf8 PG_MAJOR=16 PG_VERSION=16.16 PGDATA=/var/lib/postgresql/data
WORKDIR /
VOLUME ["/var/lib/postgresql/data"]
EXPOSE 5432
STOPSIGNAL SIGINT
ENTRYPOINT ["docker-entrypoint.sh"]
CMD ["postgres"]
