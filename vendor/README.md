# Solver discovery preview

`arkade-os-solver-discovery-0.4.0-nostr-dccb5f2b.tgz` contains the build of
solver-registry commit `4ff527315fb2894924471ac188f704c620e4f275`
from [solver-registry #47](https://github.com/arkade-os/solver-registry/pull/47).
Build it with `pnpm -C packages/discovery-client build` and pack it with
`pnpm -C packages/discovery-client pack --pack-destination <dir>`.

SHA-256 `dccb5f2b316a8dfd6786a554a02da96359b370a84c1c85b637d90f0271d011ab`.

Use the published version containing Nostr solver-card discovery before releasing
`@arkade-os/swap`, then remove this archive.
