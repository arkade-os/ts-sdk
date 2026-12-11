import type { ArkadeConfig } from "@arkade-os/cli";

// URLs per network. regtest (the local stack) and bitcoin have defaults; any other network needs
// operatorUrl, and emulatorUrl, executorUrl and esploraUrl where it has them.
export default {
    networks: {},
} satisfies ArkadeConfig;
