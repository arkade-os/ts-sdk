# @arkade-os/cli

The `arkade` command line for Arkade Script projects.

```bash
npm i -g @arkade-os/cli
arkade build            # compile contracts/ into artifacts/
arkade build --check    # fail when an artifact or template reference is out of date (CI)
arkade builtins         # the installed compiler's built-in function reference, as JSON
```

Global flags: `--network <name>` (default `regtest`), `--account <source:name>`, `--yes`.

A project is a directory with an `arkade.config.ts`:

```ts
import { defineConfig } from "@arkade-os/cli";

export default defineConfig({
    networks: { mutinynet: { operatorUrl: "https://operator.example" } },
});
```

A network's URLs come from the config, then from the built-in defaults for `regtest` and `bitcoin`. Other networks need `operatorUrl` set.
