import { printSetupBanner, waitForOperator } from "../../../../scripts/regtest-wait.mjs";

// `regtest start` has already initialized the ark CLI the suite funds from.
await waitForOperator();
printSetupBanner();
