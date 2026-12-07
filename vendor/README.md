# Solver discovery preview

`arkade-os-solver-discovery-0.4.0-nostr-1426826e.tgz` contains the build of
solver-registry commit `286f459c034481fcedfe74c7b8f1db7a0f25312c`
from [solver-registry #47](https://github.com/arkade-os/solver-registry/pull/47).
Build it with `pnpm -C packages/discovery-client build` and pack it with
`pnpm -C packages/discovery-client pack --pack-destination <dir>`.

SHA-256 `1426826e379949f5ef32dfd3eaac839d80ed0a3a3f554d258a5ece9ffe6199bb`.

Use the published version containing Nostr solver-card discovery before releasing
`@arkade-os/swap`, then remove this archive.
