# Solver discovery preview

`arkade-os-solver-discovery-0.4.0-nostr-43801962.tgz` contains the build of
solver-registry commit `cd2251dee570e9386caa4ca5f43f7e484ef2f180`
from [solver-registry #47](https://github.com/arkade-os/solver-registry/pull/47).
Build it with `pnpm -C packages/discovery-client build` and run
`npm pack --ignore-scripts` in the package directory.

SHA-256 `43801962b0e4e26ef5c330d5f2859e873e3c82d5ecb138b0382417fec889c2dc`.

Use the published version containing Nostr solver-card discovery before releasing
`@arkade-os/swap`, then remove this archive.
