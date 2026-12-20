# The digest is the Docker Official Image index, mirrored without changes.
FROM mirror.gcr.io/library/postgres:16-alpine@sha256:32d89e53fae4fdd5b1dfc4d5b3bab30ddc63bc11828467ac89f80e4fcb9ae585 AS clean
# Require Alpine package signatures and patch both upstream root handoffs.
# docker-enforce-initdb.sh is a symlink to docker-ensure-initdb.sh.
RUN set -eu; \
    test "$PG_VERSION" = 16.16; \
    apk add --no-cache --upgrade \
        busybox=1.38.0-r13 busybox-binsh=1.38.0-r13 ssl_client=1.38.0-r13 su-exec=0.3-r0; \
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
