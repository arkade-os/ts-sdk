import { execSync } from "node:child_process";
import { keccak_256 } from "@noble/hashes/sha3.js";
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
import { DIA, OCR2 } from "../../src";
import apple from "../fixtures/aapl-ocr2.json";
import diaRotation from "../fixtures/dia-rotation.ark";
import ocr2Floor from "../fixtures/ocr2-floor.ark";
import priceFloor from "../fixtures/price-floor.ark";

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

it("spends with a published OCR2 median only for the pinned configuration", {
    timeout: TIMEOUT,
}, async () => {
    const entry = "contracts/ocr2-floor.ark";
    const { program } = await compile(
        { entry, files: { [entry]: ocr2Floor, ...OCR2.files } },
        { singleOperatorKey: false },
    );
    const ark = await connect();
    const hex = (s: string) => Buffer.from(s.slice(2), "hex");
    const configDigest = hex(apple.configDigest);
    const roster = Buffer.concat(apple.roster.map(hex));
    const {
        contextTail: context,
        report,
        votes,
        timestamp,
        price,
    } = OCR2.median4Witness(hex(apple.transmit), configDigest, roster);
    const receiver = await randomP2TR();
    const contract = ark.contract(program, {
        owner: await randomOwner(),
        configDigest,
        roster,
        fromTime: BigInt(apple.observedAt),
        untilTime: BigInt(apple.observedAt) + 60n,
        floor: BigInt(apple.median),
    });
    const [vtxo] = await fund(contract);
    const spend = (arkadeScript: (Uint8Array | bigint)[]) =>
        contract.functions.spend({ arkadeScript }).from(vtxo).to(receiver, AMOUNT).send();
    const changed = (b: Uint8Array, i: number) => {
        const copy = Buffer.from(b);
        copy[i] ^= 1;
        return copy;
    };
    const duplicate = Buffer.from(votes);
    duplicate.copy(duplicate, 129, 0, 129);
    for (const forged of [
        [changed(context, 63), report, votes, timestamp, price],
        [context, changed(report, 63), votes, timestamp, price],
        [context, report, duplicate, timestamp, price],
        [context, report, changed(votes, 0), timestamp, price],
        [context, report, changed(votes, 65), timestamp, price],
        [context, report, votes.subarray(129), timestamp, price],
        [context, report, votes, timestamp + 1n, price],
        [context, report, votes, timestamp, price + 1n],
    ]) {
        await expect(spend(forged)).rejects.toMatchObject({ name: "INVALID_ARK_PSBT" });
    }
    await spend([context, report, votes, timestamp, price]);
    expect(await vtxosAt(receiver)).toContainEqual(
        expect.objectContaining({ value: Number(AMOUNT) }),
    );
});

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

it("accepts only fresh DIA reports from the active key window", { timeout: TIMEOUT }, async () => {
    const entry = "contracts/dia-rotation.ark";
    const { diagnostics, program } = await compile(
        { entry, files: { [entry]: diaRotation, ...DIA.files } },
        { singleOperatorKey: false },
    );
    expect(diagnostics).toEqual([]);
    const ark = await connect();
    const outgoing = SingleKey.fromRandomBytes();
    const incoming = SingleKey.fromRandomBytes();
    const receiver = await randomP2TR();
    const now = BigInt(Math.floor(Date.now() / 1000));
    const maxAge = 900n;
    const expiry = now + 2400n;

    async function setup(incomingStartsAt: bigint, outgoingEndsAt: bigint) {
        const contract = ark.contract(program, {
            owner: await randomOwner(),
            keyring: DIA.keyring([
                {
                    key: await outgoing.compressedPublicKey(),
                    from: now - 3600n,
                    until: outgoingEndsAt,
                },
                {
                    key: await incoming.compressedPublicKey(),
                    from: incomingStartsAt,
                    until: now + 3600n,
                },
            ]),
            maxAge,
        });
        const [vtxo] = await fund(contract);
        return (keyIndex: number, witness: Awaited<ReturnType<typeof signedDiaWitness>>) =>
            contract.functions
                .spend({ arkadeScript: [keyIndex, ...witness] })
                .from(vtxo)
                .to(receiver, AMOUNT)
                .send();
    }

    const cutover = now - 120n;
    const active = now - 30n;
    const overlap = await setup(cutover, now + 600n);
    await expect(
        overlap(2, await signedDiaWitness(incoming, active, expiry)),
    ).rejects.toMatchObject({
        name: "INVALID_ARK_PSBT",
    });
    for (const witness of [
        await signedDiaWitness(SingleKey.fromRandomBytes(), active, expiry),
        await signedDiaWitness(outgoing, now - maxAge - 30n, expiry),
    ]) {
        await expect(overlap(0, witness)).rejects.toMatchObject({ name: "INVALID_ARK_PSBT" });
    }
    await overlap(0, await signedDiaWitness(outgoing, active, expiry));
    const secondOverlap = await setup(cutover, now + 600n);
    await secondOverlap(1, await signedDiaWitness(incoming, active, expiry));

    const after = await setup(cutover, cutover);
    await expect(
        after(0, await signedDiaWitness(outgoing, cutover - 1n, expiry)),
    ).rejects.toMatchObject({ name: "INVALID_ARK_PSBT" });
    for (const witness of [
        await signedDiaWitness(incoming, cutover - 1n, expiry),
        await signedDiaWitness(incoming, now + 600n, expiry),
        await signedDiaWitness(incoming, active, now - 15n),
    ]) {
        await expect(after(1, witness)).rejects.toMatchObject({ name: "INVALID_ARK_PSBT" });
    }
    await after(1, await signedDiaWitness(incoming, cutover, expiry));
    await vi.waitFor(async () => expect(await vtxosAt(receiver)).toHaveLength(3), {
        timeout: 30_000,
        interval: 250,
    });
});

async function signedDiaWitness(signer: SingleKey, timestamp: bigint, expiry: bigint) {
    const price = INTENT.price;
    const nonce = timestamp;
    const abiWord = (n: bigint) => Buffer.from(n.toString(16).padStart(64, "0"), "hex");
    const hashText = (s: string) => keccak_256(Buffer.from(s));
    const domain = Buffer.from(
        "f57d55f057fd4aba6b1a7f8bccb6a3e826cf71fd34971f22a39d7ffd6e620fb3",
        "hex",
    );
    const body = keccak_256(
        Buffer.concat([
            hashText(
                "OracleIntent(string intentType,string version,uint256 chainId,uint256 nonce,uint256 expiry,string symbol,uint256 price,uint256 timestamp,string source)",
            ),
            hashText("OracleUpdate"),
            hashText("1.0"),
            abiWord(1050n),
            abiWord(nonce),
            abiWord(expiry),
            hashText("BTC/USD"),
            abiWord(price),
            abiWord(timestamp),
            hashText("DIA Oracle"),
        ]),
    );
    const digest = keccak_256(Buffer.concat([Buffer.from("1901", "hex"), domain, body]));
    const signature = await signer.signMessage(digest, "ecdsa");
    return [price, timestamp, nonce, expiry, signature];
}
