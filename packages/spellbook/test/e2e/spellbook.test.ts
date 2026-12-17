import { execSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { compile } from "@arkade-os/sdk/compiler";
import {
    arkade,
    asset,
    networks,
    RestIndexerProvider,
    RestOperatorProvider,
    SingleKey,
    UnknownPacket,
    type VirtualCoin,
} from "@arkade-os/sdk";
import { expect, it, vi } from "vitest";
import {
    BeaconOrder,
    DIA,
    ElasticPartialLiquidity,
    Evmnet,
    OCR2,
    Quicknet,
    Vault,
} from "../../src";
import { encodeBeaconTicket } from "../../src/beacon-order";
import { encodeLiquidityOrder, LIQUIDITY_ORDER_PACKET } from "../../src/elastic-vault";
import elasticHashes from "../fixtures/elastic-hashes.json";
import { createDrandVerifier, type DrandChain } from "../../src/drand";
import rounds from "../fixtures/drand.json";
import evmnetRelease from "../fixtures/evmnet.ark";
import quicknetRelease from "../fixtures/quicknet.ark";
import apple from "../fixtures/aapl-ocr2.json";
import diaRotation from "../fixtures/dia-rotation.ark";
import ocr2Floor from "../fixtures/ocr2-floor.ark";
import priceFloor from "../fixtures/price-floor.ark";
import { vaultBalance, vaultProRata } from "../../src/vault";
import vaultPayout from "../fixtures/vault-payout.ark";

const operatorUrl = `http://localhost:${process.env.ARKD_PORT ?? "7070"}`;
const indexer = new RestIndexerProvider(operatorUrl);
const connect = (identity?: SingleKey) =>
    arkade.Arkade.connect({
        identity,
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

async function releaseProgram(chain: DrandChain) {
    if (chain === "quicknet") {
        const entry = "quicknet.ark";
        const { program } = await compile(
            { entry, files: { [entry]: quicknetRelease, ...Quicknet.files } },
            { singleOperatorKey: true },
        );
        return program;
    }
    const path = new URL("../../node_modules/.cache/evmnet.json", import.meta.url);
    const prepare =
        "Build Spellbook and run node packages/spellbook/scripts/check-arkadec.mjs --write-fixture with arkadec 0.3.0";
    if (!existsSync(path)) throw new Error(prepare);
    const artifact = JSON.parse(readFileSync(path, "utf8"));
    for (const [file, source] of Object.entries({
        [Evmnet.path]: Evmnet.files[Evmnet.path],
        "evmnet.ark": evmnetRelease,
    })) {
        expect(artifact.source.files[file]?.replaceAll("\r\n", "\n"), prepare).toBe(
            source.replaceAll("\r\n", "\n"),
        );
    }
    return arkade.programFromArtifact(artifact, { singleOperatorKey: true });
}

// The stock v0.9.27 signer predates Quicknet BLS support.
const chains: DrandChain[] = ["evmnet"];
if (process.env.SPELLBOOK_TEST_QUICKNET === "1") chains.push("quicknet");

it.each(chains)("releases only the committed %s round", { timeout: TIMEOUT }, async (chain) => {
    const [draw, other] = rounds[chain];
    const verifier = createDrandVerifier(chain);
    const proof = await verifier.fetchRound(draw.round, { fetch: async () => Response.json(draw) });
    expect(proof).toEqual(draw);
    expect(verifier.verify(other.round, other.signature)).toBe(true);
    expect(verifier.verify(draw.round, other.signature)).toBe(false);

    const receiver = await randomP2TR();
    const program = await releaseProgram(chain);
    const contract = (await connect()).contract(program, {
        round: BigInt(draw.round),
        recipient: { version: 1n, program: receiver.slice(2) },
    });
    const [coin] = await fund(contract);
    const spend = (signature: string) =>
        contract.functions
            .release({ arkadeScript: [Buffer.from(signature, "hex")] })
            .from(coin)
            .to(receiver, AMOUNT)
            .send();
    await expect(spend(other.signature)).rejects.toMatchObject({ name: "INVALID_ARK_PSBT" });
    await spend(proof.signature);
    expect(await vtxosAt(receiver)).toMatchObject([{ value: Number(AMOUNT) }]);
});

async function fundedSpend(
    source: string,
    params: Record<string, arkade.ArkadeParamValue>,
    receiver: Uint8Array,
) {
    const entry = "contracts/oracle.ark";
    const { program, diagnostics } = await compile(
        { entry, files: { [entry]: source, ...OCR2.files } },
        { singleOperatorKey: false },
    );
    expect(diagnostics).toEqual([]);
    const contract = (await connect()).contract(program, { owner: await randomOwner(), ...params });
    const [vtxo] = await fund(contract);
    return (arkadeScript: arkade.ArkadeArgValue[]) =>
        contract.functions.spend({ arkadeScript }).from(vtxo).to(receiver, AMOUNT).send();
}

it("binds a published OCR2 price to its signers and time", { timeout: TIMEOUT }, async () => {
    const hex = (s: string) => Buffer.from(s.slice(2), "hex");
    const configDigest = hex(apple.configDigest);
    const roster = hex(apple.roster);
    const proof = OCR2.median4Witness(hex(apple.transmit), configDigest, roster);
    const { contextTail: context, report, votes, timestamp, price } = proof;
    const receiver = await randomP2TR();
    const fromTime = BigInt(apple.observedAt);
    const untilTime = fromTime + 60n;
    const floor = BigInt(apple.median);
    const params = { configDigest, roster, fromTime, untilTime, floor };
    const spend = await fundedSpend(ocr2Floor, params, receiver);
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

it("refunds plain siblings of an asset issuance and preserves every LP share", {
    timeout: TIMEOUT,
}, async () => {
    const identity = SingleKey.fromRandomBytes();
    const ark = await connect(identity);
    const wallet = ark.contract(
        {
            version: 1,
            params: [
                { name: "user", type: "pubkey" },
                { name: "operatorKey", type: "pubkey" },
            ],
            functions: { spend: { tapscript: { signers: ["$user", "$operatorKey"] } } },
        },
        { user: await identity.xOnlyPublicKey(), operatorKey: ark.operatorKey },
    );
    const options = { singleOperatorKey: true };
    const { program } = await compile(
        { entry: BeaconOrder.path, files: BeaconOrder.files },
        options,
    );
    const entry = ElasticPartialLiquidity.path;
    const source = ElasticPartialLiquidity.files[entry].replace("^0.3.0", "^0.2.0");
    const gate = await compile({ entry, files: { [entry]: source } }, options);
    expect(gate.artifact.codeHash).toBe(elasticHashes.ElasticPartialLiquidity);

    const controlId = { txid: await randomOwner(), gidx: 0n };
    const params = { controlId, recoveryMargin: 3600n };
    const order = ark.contract(program, params);
    const deposit = ark.contract(gate.program, { ...params, shareId: { ...controlId, gidx: 1n } });
    const expires = 1_700_000_000;
    const payout = await randomP2TR();
    const terms = (kind: "deposit" | "withdraw") =>
        new UnknownPacket(
            LIQUIDITY_ORDER_PACKET,
            encodeLiquidityOrder({
                kind,
                payout: payout.slice(2),
                expires,
                nonce: new Uint8Array(16),
                amount: kind === "deposit" ? 3670n : 100n,
                minimum: 1n,
            }),
        );
    const ticket = encodeBeaconTicket(payout, 4000, 0, expires, new Uint8Array(16));
    const issuance = asset.Packet.create([
        asset.AssetGroup.create(null, null, [], [asset.AssetOutput.create(2, 100n)], []),
    ]);
    const [coin] = await fund(wallet);
    const { txid } = await wallet.functions
        .spend()
        .from(coin)
        .to(order.pkScript, 4000n)
        .to(deposit.pkScript, 4000n)
        .to(wallet.pkScript, 4000n)
        .withPacket(issuance)
        .withPacket(new UnknownPacket(44, ticket))
        .withPacket(terms("deposit"))
        .send();
    for (const [vout, contract] of [order, deposit].entries()) {
        const [plain] = await vtxosAt(contract.pkScript);
        expect(plain).toMatchObject({ txid, vout });
        expect(plain.assets ?? []).toEqual([]);
        await contract.functions.refund().from(plain).to(payout, 4000n).send();
    }
    const [issued] = await vtxosAt(wallet.pkScript);
    const id = asset.AssetId.create(txid, 0);
    const assetId = id.toString();
    expect(issued).toMatchObject({ txid, vout: 2, assets: [{ assetId, amount: 100n }] });
    const withdrawal = ark.contract(gate.program, {
        ...params,
        shareId: { txid: Uint8Array.from(id.txid).reverse(), gidx: 0n },
    });
    const transfer = (amount: bigint) => ({
        assetId,
        inputs: [{ vin: 0, amount: 100n }],
        outputs: [{ vout: 0, amount }],
    });
    await wallet.functions
        .spend()
        .from(issued)
        .to(withdrawal.pkScript, 4000n)
        .withAsset(transfer(100n))
        .withPacket(terms("withdraw"))
        .send();
    const [locked] = await vtxosAt(withdrawal.pkScript);
    const refund = (from: VirtualCoin) =>
        withdrawal.functions.refund().from(from).to(payout, 4000n);
    await expect(refund({ ...locked, assets: [] }).send()).rejects.toMatchObject({
        name: "ASSET_VALIDATION_FAILED",
    });
    await expect(refund(locked).withAsset(transfer(99n)).send()).rejects.toMatchObject({
        name: "INVALID_ARK_PSBT",
    });
    const returned = await refund(locked).withAsset(transfer(100n)).send();
    await vi.waitFor(async () => {
        const payments = await vtxosAt(payout);
        expect(payments).toHaveLength(3);
        expect(payments.every((p) => p.value === 4000)).toBe(true);
        expect(payments.find((p) => p.txid === returned.txid)?.assets).toEqual([
            { assetId, amount: 100n },
        ]);
    });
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
    const outgoing = SingleKey.fromRandomBytes();
    const incoming = SingleKey.fromRandomBytes();
    const receiver = await randomP2TR();
    const now = BigInt(Math.floor(Date.now() / 1000));
    const maxAge = 900n;
    const expiry = now + 2400n;

    const cutover = now - 120n;
    const active = now - 30n;
    const oldKey = await outgoing.compressedPublicKey();
    const newKey = await incoming.compressedPublicKey();
    const setup = (until: bigint) => {
        const keyring = DIA.keyring([
            { key: oldKey, from: now - 3600n, until },
            { key: newKey, from: cutover, until: now + 3600n },
        ]);
        return fundedSpend(diaRotation, { keyring, maxAge }, receiver);
    };
    const overlap = await setup(now + 600n);
    const current = await signedDiaWitness(incoming, active, expiry);
    for (const witness of [
        [2, ...current],
        [0, ...(await signedDiaWitness(SingleKey.fromRandomBytes(), active, expiry))],
        [0, ...(await signedDiaWitness(outgoing, now - maxAge - 30n, expiry))],
    ]) {
        await expect(overlap(witness)).rejects.toMatchObject({ name: "INVALID_ARK_PSBT" });
    }
    await overlap([0, ...(await signedDiaWitness(outgoing, active, expiry))]);
    const secondOverlap = await setup(now + 600n);
    await secondOverlap([1, ...current]);

    const after = await setup(cutover);
    for (const witness of [
        [0, ...(await signedDiaWitness(outgoing, cutover - 1n, expiry))],
        [1, ...(await signedDiaWitness(incoming, cutover - 1n, expiry))],
        [1, ...(await signedDiaWitness(incoming, now + 600n, expiry))],
        [1, ...(await signedDiaWitness(incoming, active, now - 15n))],
    ]) {
        await expect(after(witness)).rejects.toMatchObject({ name: "INVALID_ARK_PSBT" });
    }
    await after([1, ...(await signedDiaWitness(incoming, cutover, expiry))]);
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
    const type =
        "OracleIntent(string intentType,string version,uint256 chainId,uint256 nonce,uint256 expiry,string symbol,uint256 price,uint256 timestamp,string source)";
    const header = [type, "OracleUpdate", "1.0", 1050n, nonce, expiry];
    const intent = [...header, "BTC/USD", price, timestamp, "DIA Oracle"];
    const words = intent.map((field) =>
        typeof field === "string" ? hashText(field) : abiWord(field),
    );
    const body = keccak_256(Buffer.concat(words));
    const digest = keccak_256(Buffer.concat([Buffer.from("1901", "hex"), domain, body]));
    const signature = await signer.signMessage(digest, "ecdsa");
    return [price, timestamp, nonce, expiry, signature];
}
