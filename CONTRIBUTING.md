# Contributing to DeviceYard Community

Use Node.js 22.13 or later and npm. Install dependencies from the lockfiles:

```sh
npm ci
npm --prefix dashboard ci
npm test -- --runInBand --watchman=false --testTimeout=30000
npm --prefix dashboard test -- --runInBand --watchman=false
npm run build -- --webpack
node ci/check-boundary.cjs
node ci/smoke.cjs
```

Work on a branch and open a pull request with a description of the problem,
the change, and validation. Keep changes focused. Include regression coverage
for behavior changes. The Azure pipeline validates server, CLI, dashboard,
native packaging, and container behavior.

Community supports one active device and sequential execution. Shared extension
interfaces belong here; proprietary Pro implementations do not. Keep credentials,
local runtime configuration, databases, and job artifacts out of commits.

Normal tests use fake device command runners. Real-device tests require an
explicitly reserved device and isolated data directory; never use a production
farm or interfere with running jobs. See [operating](docs/guide/operating.md)
and [maintenance](docs/guide/maintenance.md).

Keep guides aligned with behavior. Preserve third-party attribution and record
the origin and hashes of any new binary fixture.

Contributions need a signed [Contributor Licence Agreement](CLA.md). CodeBakery
also ships Community code inside the proprietary DeviceYard Pro, which AGPL alone
does not allow. The CLA therefore lets CodeBakery use, modify, distribute and
sublicense your contributions, and license them under other terms, including
proprietary ones, for example in DeviceYard Pro. It also includes a patent licence.
You keep your copyright. Every Community release that contains your contributions
is, and stays, licensed under AGPL-3.0-only, and CodeBakery keeps publishing
DeviceYard Community under that licence. CLA Assistant asks you
to sign on your first pull request; contributions on behalf of an employer also
need the entity fields described in the CLA. Use of the names DeviceYard and
CodeBakery is described in [TRADEMARKS.md](TRADEMARKS.md).

Report security issues privately as described in [SECURITY.md](SECURITY.md).

Every pull request adds a release-note fragment, `release-notes/<slug>.md`, with
1-5 user-facing lines, or the single line `none` for changes users cannot see.
The pull-request build fails without one; see
[release-notes/README.md](release-notes/README.md).

Releases are published from `main` by the pipeline; the owner-side setup is in
[docs/maintainers/publishing.md](docs/maintainers/publishing.md).
