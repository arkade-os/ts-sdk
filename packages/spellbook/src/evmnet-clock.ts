import { createBeaconClock, DRAND_RELAYS } from "./beacon-clock";

export const EVMNET = Object.freeze({
    publicKey:
        "07e1d1d335df83fa98462005690372c643340060d205306a9aa8106b6bd0b3820557ec32c2ad488e4d4f6008f89a346f18492092ccc0d594610de2732c8b808f0095685ae3a85ba243747b1b2f426049010f6b73a0cf1d389351d5aaaa1047f6297d3a4f9749b33eb2d904c9d9ebf17224150ddd7abd7567a9bec6c74480ee0b",
    chainHash: "04f1e9062b8a81f848fded9c12306733282b2727ecced50032187751166ec8c3",
    scheme: "bls-bn254-unchained-on-g1",
    genesis: 1727521075,
    period: 3,
    maximumRound: 0x7fff_ffff,
});

export const EVMNET_RELAYS = DRAND_RELAYS;

export const {
    timeOfRound,
    orderTiming: evmnetOrderTiming,
    roundAt,
    futureRound,
} = createBeaconClock(EVMNET, "EVMnet");
