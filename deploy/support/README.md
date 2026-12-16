# Standalone data services

The [support image workflow](../../.github/workflows/support-images.yml) maintains
two Alpine images independently of ChatterMost application tags. Runtime pins
belong in the distribution manifest. Publishing a support image alone does not
change any installation or bundle.

- PostgreSQL 16 retains the upstream binaries, initialization scripts, PID 1
  behavior, data directory, UID 70 and fast shutdown signal. The official Alpine
  image includes an outdated statically linked Go runtime in its privilege
  helper. Both root handoffs use Alpine's signed su-exec package. The original
  helper and its layers stay out of the final image.
- Redis 7.4 retains its original server, CLI and setpriv entrypoint. Signed
  Alpine packages update BusyBox, OpenSSL and zlib. The optional Compose profile
  runs as redis with a read-only root filesystem and ephemeral storage.
- Both preserve the upstream default user, exposed port, volumes and command.
  Health checks stay in Compose. No ports are published by the test harness.

## Maintenance

Review the upstream Docker Official Image index digest and Alpine package
versions for both CPU architectures. Advance the corresponding version file
using the upstream version and a monotonically increasing packaging revision.
A missing signed package version fails the build. Never drop signature checks.

Native PR jobs build from an empty context, exercise synthetic runtime checks,
and retain raw vulnerability reports. For local verification from the repository
root, substitute either service name in this command.

```bash
service=postgres
docker build --provenance=false -t support:tested - < "deploy/support/$service.Dockerfile"
bash deploy/support/test.sh "$service" support:tested
```

After merge and publication approval, dispatch **Standalone database images**
from the current main commit once for each approved service. Only after both
platforms pass, the publisher transfers the tested archives by digest, creates
an immutable version index and emits a GitHub build provenance attestation.
Verify anonymous pull, both platform digests, raw post-publication scans and
the attestation before updating a bundle. A new package may need an organization
owner to confirm public visibility. Never replace a version tag to retry an
attestation failure. Review a new packaging revision instead.
