import { execSync } from "node:child_process";
import { compile } from "@arkade-os/sdk/compiler";
import {
    arkade,
    networks,
    RestIndexerProvider,
    RestOperatorProvider,
    SingleKey,
    type VirtualCoin,
} from "@arkade-os/sdk";
import { expect, it, vi } from "vitest";
import priceFloor from "../fixtures/price-floor.ark";
import { DIA, Vault } from "../../src";
import { vaultBalance, vaultProRata } from "../../src/vault";
import vaultPayout from "../fixtures/vault-payout.ark";

const operatorUrl = `http://localhost:${process.env.ARKD_PORT ?? "7070"}`;
const indexer = new RestIndexerProvider(operatorUrl);
const connect = () =>
    arkade.Arkade.connect({
        arkade: new RestOperatorProvider(operatorUrl),
        indexer,
        network: networks.regtest,
    });
const AMOUNT = 12_000n;
const TIMEOUT = 120_000;

// A BTC/USD intent from DIA's intent registry on chain 1050, and its signer's key.
const SIGNER = Buffer.from(
    "02b79a8537202478fb5285c4b580d32160471c2671ad8cc0711f9dd8c88f962277",
    "hex",
);
const INTENT = {
    price: 47643486009609559212032n,
    timestamp: 1796642333n,
    nonce: 1795165907483598809n,
    expiry: 1796645933n,
    // r || s: DIA's 65-byte signature without its recovery byte v.
    sig: Buffer.from(
        "d36c8431ea22c7ceaddb81a4d6beb27f3bbfcf3cecf7e11b72075de206d1df9265874832609e8fa84380c3a57b44131cea52f677ff21572fac0172245439ca1a",
        "hex",
    ),
};
// Real intents the BTC/USD contract pinned to SIGNER must refuse: SIGNER's ETH/USD price, and a
// BTC/USD price from another DIA signer.
const ETH_USD = {
    price: 1479766309629784489984n,
    timestamp: 1796642310n,
    nonce: 1796238056486253940n,
    expiry: 1796645910n,
    sig: Buffer.from(
        "ae24c09d05dbeb1b4c7974d4d083e470a6f48f98a5e193bfbb2126fca03cb6c807c51a61c15fd4d94e76380eabd0ad9c5d2714f8110c4c7a2a533f476ba1e225",
        "hex",
    ),
};
const OTHER_SIGNER = {
    price: 59773108850900001095680n,
    timestamp: 1796211727n,
    nonce: 1793790301274611182n,
    expiry: 1796215327n,
    sig: Buffer.from(
        "c55fd310f201f4c7a50af18fc3e2e5c968a397c52917a4788321cb45d29551ba4eea3bd0910a7d8c3126d87f7764e522183436f4248f6abf26af46fb77b628ab",
        "hex",
    ),
};

it("spends only with a price DIA signed", { timeout: TIMEOUT }, async () => {
    const { program } = await compile(
        {
            entry: "contracts/price-floor.ark",
            files: { "contracts/price-floor.ark": priceFloor, ...DIA.files },
        },
        { singleOperatorKey: false },
    );
    const ark = await connect();
    const contract = ark.contract(program, {
        owner: await randomOwner(),
        signer: SIGNER,
        symbol: new TextEncoder().encode("BTC/USD"),
        floor: 1n,
    });
    const [vtxo] = await fund(contract);
    const receiver = await randomP2TR();
    const spend = (intent: typeof INTENT) =>
        contract.functions
            .spend({
                arkadeScript: [
                    intent.price,
                    intent.timestamp,
                    intent.nonce,
                    intent.expiry,
                    intent.sig,
                ],
            })
            .from(vtxo)
            .to(receiver, AMOUNT)
            .send();

    const forged = [
        ...(["price", "timestamp", "nonce", "expiry"] as const).map((field) => ({
            ...INTENT,
            [field]: INTENT[field] + 1n,
        })),
        ETH_USD,
        OTHER_SIGNER,
    ];
    for (const intent of forged) {
        await expect(spend(intent)).rejects.toMatchObject({ name: "INVALID_ARK_PSBT" });
    }
    await spend(INTENT);
    expect(await vtxosAt(receiver)).toContainEqual(
        expect.objectContaining({ value: Number(AMOUNT) }),
    );
});

it("enforces composed senior and proportional claims on funded sats", {
    timeout: TIMEOUT,
}, async () => {
    const entry = "vault-payout.ark";
    const { program } = await compile(
        { entry, files: { [entry]: vaultPayout, ...Vault.files } },
        { singleOperatorKey: true },
    );
    const ark = await connect();
    const holder = await randomP2TR();
    const remainder = await randomP2TR();
    const senior = 2_000n;
    const units = 1n;
    const supply = 3n;
    const contract = ark.contract(program, {
        holder: { version: 1n, program: holder.slice(2) },
        remainder: { version: 1n, program: remainder.slice(2) },
        senior,
        units,
        supply,
    });
    const [coin] = await fund(contract);
    const payout = vaultProRata(vaultBalance(AMOUNT, senior).residual, units, supply);
    const spend = (amount: bigint) =>
        contract.functions
            .distribute()
            .from(coin)
            .to(holder, amount)
            .to(remainder, AMOUNT - amount)
            .send();
    await expect(spend(payout + 1n)).rejects.toMatchObject({ name: "INVALID_ARK_PSBT" });
    await spend(payout);
    const [paid, kept] = await Promise.all([vtxosAt(holder), vtxosAt(remainder)]);
    expect(paid).toMatchObject([{ value: 3_333 }]);
    expect(kept).toMatchObject([{ txid: paid[0].txid, value: 8_667 }]);
});

const randomOwner = () => SingleKey.fromRandomBytes().xOnlyPublicKey();

// A v1 script is OP_1 <32-byte program>.
async function randomP2TR() {
    return new Uint8Array([0x51, 0x20, ...(await randomOwner())]);
}

function regtest(args: string, timeout = 60_000) {
    return execSync(`node regtest/regtest.mjs ${args}`, { encoding: "utf8", timeout });
}

async function fund(contract: arkade.ArkadeContract) {
    const note = regtest("arkd note --amount 200000")
        .split("\n")
        .filter((line) => !line.includes("WARN") && !line.includes("Loading overrides from"))
        .join("\n")
        .trim();
    regtest(`ark redeem-notes -n ${note} --password secret`, 30_000);
    regtest(`ark send --to ${contract.address} --amount ${AMOUNT} --password secret`);
    return vtxosAt(contract.pkScript);
}

async function vtxosAt(script: Uint8Array) {
    let vtxos: VirtualCoin[] = [];
    await vi.waitFor(
        async () => {
            ({ vtxos } = await indexer.getVtxos({
                scripts: [Buffer.from(script).toString("hex")],
                spendableOnly: true,
            }));
            expect(vtxos.length).toBeGreaterThan(0);
        },
        { timeout: 30_000, interval: 250 },
    );
    return vtxos;
}
