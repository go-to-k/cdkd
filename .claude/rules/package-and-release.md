---
description: Dependency invariants, the Node.js version floors, and the batched release-please flow
paths:
  - 'package.json'
  - 'CHANGELOG.md'
  - 'release-please-config.json'
  - '.release-please-manifest.json'
  - '.github/workflows/release.yml'
---

# Dependencies, Node versions, releases

## `aws-cdk-lib` and `constructs` are dev-only, deliberately

**Do not restore the `peerDependencies` block, and do not lower either floor**
(`aws-cdk-lib` `^2.260.0` is the highest GHSA floor it must clear; `constructs`
`^10.5.0` matches aws-cdk-lib's own peer floor). cdkd is a CLI, not a library,
and must not constrain a user's CDK version: nothing it ships imports either
package — the user's CDK app runs as a SUBPROCESS and resolves `aws-cdk-lib`
from the USER's project, and cdkd only reads the Cloud Assembly JSON. They stay
dev deps because the unit suite reads `aws-cdk-lib/region-info` as the fact
table cdkd's own S3-endpoint and region tables are compared against.

`cdk-local` (a runtime dependency) declares the same peers as OPTIONAL from
0.149.8; do not lower its floor below that, or a user's install pulls
`aws-cdk-lib` in again ([#2861](https://github.com/go-to-k/cdkd/issues/2861),
[#4521](https://github.com/go-to-k/cdkd/issues/4521)).

## Runtime `@aws-sdk/*` / `@smithy/*` floors equal the locked version

`src/` compiles against the LOCKED client, so a lower floor lets a user's
install reuse an older client that lacks a command cdkd imports, and every
command crashes at startup ([#5948](https://github.com/go-to-k/cdkd/issues/5948)).
When code adopts a new SDK command or a lockfile bump lands, raise the floor to
the locked version in the same change; Dependabot does this itself
(`versioning-strategy: increase`).

## Other dependencies worth knowing

- `cdk-local` — the local-emulation engine. `src/cli/commands/local-state-source.ts`
  injects the S3-backed `--from-state` factory through cdk-local's
  `extraStateProviders` hook, and `CDKD_EMBED_CONFIG` in
  `src/cli/commands/local-invoke.ts` sets `workloadIdentity: 'caller'`, so `--role-arn` stays off the emulated workload
  ([local-engine-role-leak.md](local-engine-role-leak.md)).
- `yaml` — the CFn-aware codec behind `cdkd export` / `import
  --migrate-from-cloudformation`, preserving `!Ref` / `!GetAtt` / `!Sub`
  shorthand on round-trip (`src/cli/yaml-cfn.ts`).
- `adm-zip` — the `AWS::CodeCommit::Repository` `Code` seed, and AWS's public
  CloudFormation schema bundle in `scripts/refresh-cfn-schemas.mjs --from-zip`
  (build-time only, never bundled by `vp pack`).
- `typescript-v6` — an npm alias of typescript@6, giving the codegen scripts the
  stable compiler API that TS7 ships only under `typescript/unstable/*`.
- `marked` — unit tests read RENDERED document anchors with it; never bundled.

## Node.js versions

Three different numbers, each with its own reason to exist:

| Where | Value | Meaning |
| --- | --- | --- |
| `package.json` `engines` | Node.js >= 22.12.0 | the floor for USERS of cdkd |
| `.node-version` | 26.15.0 | local dev and CI, managed by Vite+ / mise |
| `vp pack` `target` | node22 | the runtime cdkd SHIPS to users |

The floor is restated in several prose files and
`tests/unit/scripts/node-floor-sync.test.ts` keeps them in one value — change it
there and everywhere that test names, in the same commit.

Node 24 runs `node scripts/foo.ts` directly (it strips types); a longer-lived
script becomes a Vite+ task in `vite.config.ts`.

## Releases are batched

release-please runs as a GitHub Action. Pushes to `main` create or update one
standing `chore(release): <ver>` PR; merging THAT PR cuts the tag, the GitHub
release and an npm STAGED publish. The version is not installable until the
maintainer approves it with 2FA on npmjs.com, so a release is done only after
that approval; an agent cannot approve it. An ordinary `feat:` / `fix:` merge publishes
nothing, so do not wait for a version bump after a merge, and **never merge the
release PR unless the maintainer asked for a release** — that standing rule is
the real protection, not a gate.

**A dependency bump that delivers a fix a user can hit** — a security or other
fix in a bundled runtime dependency such as `cdk-local` — is titled
`fix(deps): …` and carries a `changelog.d/entries/` fragment. `chore(deps):` is
hidden from release-please and publishes nothing; the PR-title check accepts
`fix:` without a `src/**` change only with such a fragment (#3548).

cdkd stays at major version 0: `bump-minor-pre-major: true` maps breaking
changes to MINOR bumps, and the publish job in `.github/workflows/release.yml`
hard-fails on any tag whose major is not 0.

### A standing release PR goes STALE silently, and stays mergeable

release-please does not rebuild a release PR whose computed release is
unchanged — it logs `PR #N remained the same` and leaves the branch on the base
it was cut from. So anything that later lands on `main` in a file release-please
OWNS (`CHANGELOG.md`, `package.json`'s version, `.release-please-manifest.json`)
is missing from that branch, and merging the PR takes the branch's stale copy
and reverts it.

**After any PR that edits one of those three files, check whether a release PR
is open and recreate it**: close it, delete its branch, and re-run the release
workflow (`workflow_dispatch` exists for this).
