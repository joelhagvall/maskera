# Contributing to maskera

Issues and PRs are welcome. For security reports, see [SECURITY.md](SECURITY.md).

## Quickstart

Requires Node >= 18 and [pnpm](https://pnpm.io). Workspace packages are listed in [pnpm-workspace.yaml](pnpm-workspace.yaml) and scripts in [package.json](package.json).

```bash
pnpm install
pnpm build && pnpm test
pnpm lint
pnpm smoke
```

## Contributor License Agreement

First-time contributors agree to the lightweight [CLA.md](CLA.md) so you keep ownership of your work while allowing Joel Hägvall and Hägvall Labs AB to maintain and license Maskera cleanly. Add the confirmation line from [CLA.md](CLA.md) on your first pull request.

## Pull requests

- Add a release note with `pnpm changeset` (English prose, published verbatim into changelogs).
- New detectors need negative tests (look-alikes that must not fire) and checksum validation where a checksum exists.
- Hybrid detector or profile changes should run `pnpm eval:domain` (and `pnpm eval:domain:clinical` for clinical precision); write detailed reports under ignored `tmp/`.
- Follow [docs/TEST_DATA.md](docs/TEST_DATA.md) for safe fixtures (`pnpm check:fixtures` enforces approved values in hooks and CI).

## Reporting detection misses

Open an issue with a fake-but-realistic Swedish sentence where maskera leaks PII and state what should have been masked. Confirmed misses are added to the regression corpus.
