import { execSync } from "node:child_process";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { compile } from "@arkade-os/sdk/compiler";
import {
    arkade,
    asset,
    networks,
    RestIndexerProvider,
    RestOperatorProvider,
    SingleKey,
    type VirtualCoin,
} from "@arkade-os/sdk";
import { expect, it, vi } from "vitest";
import { DIA, Evmnet, OCR2, Quicknet, Renewable, Vault } from "../../src";
import apple from "../fixtures/aapl-ocr2.json";
import claimVault from "../fixtures/claim-vault.ark";
import diaRotation from "../fixtures/dia-rotation.ark";
import published from "../fixtures/drand.json";
import evmnetRelease from "../fixtures/evmnet.ark";
import ocr2Floor from "../fixtures/ocr2-floor.ark";
import priceFloor from "../fixtures/price-floor.ark";
import quicknetRelease from "../fixtures/quicknet.ark";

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

const refused = (spend: Promise<unknown>) =>
    expect(spend).rejects.toMatchObject({ name: "INVALID_ARK_PSBT" });

// Funds a vault that owes its lender 2,000 sats and has three claims outstanding.
async function openClaimVault(value: bigint) {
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
    const issue = (amount: bigint) =>
        asset.AssetGroup.create(null, null, [], [asset.AssetOutput.create(0, amount)], []);
    const { txid: issuance } = await wallet.functions
        .spend()
        .from(await fund(wallet))
        .to(wallet.pkScript, AMOUNT)
        .withPacket(asset.Packet.create([issue(1n), issue(3n), issue(3n)]))
        .send();
    const [control, claim, counter] = [0, 1, 2].map((gidx) =>
        asset.AssetId.create(issuance, gidx).toString(),
    );
    const id = (gidx: bigint) => ({ txid: Buffer.from(issuance, "hex").reverse(), gidx });
    const lender = await randomP2TR();
    const { program } = await compile(
        { entry: "claim-vault.ark", files: { "claim-vault.ark": claimVault, ...Vault.files } },
        { singleOperatorKey: true },
    );
    const vault = ark.contract(program, {
        controlId: id(0n),
        claimId: id(1n),
        counterId: id(2n),
        senior: 2_000n,
        lender: { version: 1n, program: lender.slice(2) },
    });

    const coinFrom = (txid: string, { pkScript }: { pkScript: Uint8Array }) =>
        vi.waitFor(
            async () => {
                const coin = (await vtxosAt(pkScript)).find((v) => v.txid === txid);
                if (!coin) throw new Error(`${txid} is not indexed yet`);
                return coin;
            },
            { timeout: 30_000, interval: 250 },
        );
    const move = (assetId: string, vin: number, amount: bigint, vout: number, kept = amount) => ({
        assetId,
        inputs: [{ vin, amount }],
        outputs: kept > 0n ? [{ vout, amount: kept }] : [],
    });
    let supply = 3n;
    let { txid: last } = await wallet.functions
        .spend()
        .from(await coinFrom(issuance, wallet))
        .to(vault.pkScript, value)
        .to(wallet.pkScript, AMOUNT - value)
        .withAsset(move(control, 0, 1n, 0))
        .withAsset(move(claim, 0, supply, 1))
        .withAsset(move(counter, 0, supply, 0))
        .send();
    const redeem = async (units: bigint, payment: bigint, burned = units, controlVout = 0) => {
        const [held, owned] = [await coinFrom(last, vault), await coinFrom(last, wallet)];
        const { txid } = await vault.functions
            .redeem({ arkadeScript: [units] })
            .from(held)
            .from(owned, wallet.unlock.spend())
            .to(vault.pkScript, BigInt(held.value) - payment)
            .to(wallet.pkScript, BigInt(owned.value) + payment)
            .withAsset(move(control, 0, 1n, controlVout))
            .withAsset(move(claim, 1, supply, 1, supply - burned))
            .withAsset(move(counter, 0, supply, 0, supply - units))
            .send();
        last = txid;
        supply -= units;
    };
    const close = async (controls: bigint) => {
        const held = await coinFrom(last, vault);
        const spend = vault.functions
            .close()
            .from(held)
            .to(lender, BigInt(held.value))
            .withAsset(move(control, 0, 1n, 0, controls));
        if (supply > 0n) spend.withAsset(move(counter, 0, supply, 0, 0n));
        await spend.send();
        const [paid] = await vtxosAt(lender);
        expect(paid.assets ?? []).toEqual([]);
        return paid.value;
    };
    return { redeem, close };
}

it("redeems claims from a vault that keeps its control until it closes", {
    timeout: TIMEOUT,
}, async () => {
    const { redeem, close } = await openClaimVault(9_000n);
    // One claim of three is worth a third of the 7,000 sats left after the lender, rounded down.
    await refused(redeem(1n, 2_334n));
    await refused(redeem(1n, 2_333n, 0n));
    await refused(redeem(1n, 2_333n, 1n, 1));
    await redeem(1n, 2_333n);
    await refused(close(0n));
    await redeem(2n, 4_667n);
    await refused(close(1n));
    expect(await close(0n)).toBe(2_000);
});

it("leaves everything to the lender while the vault holds less than it owes", {
    timeout: TIMEOUT,
}, async () => {
    const { redeem, close } = await openClaimVault(1_500n);
    await refused(redeem(3n, 1n));
    await redeem(3n, 0n);
    expect(await close(0n)).toBe(1_500);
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

it("renews a Renewable coin with no owner key", { timeout: TIMEOUT }, async () => {
    const entry = "contracts/box.ark";
    const source = `pragma arkade ^0.3.0;
import { Renewable } from "${Renewable.path}";
contract Box(pubkey owner) is Renewable(86400) {
  function exit(signature ownerSig) tapscript {
    require(older(operatorExitDelay));
    require(checkSig(ownerSig, owner));
  }
}`;
    const { program } = await compile(
        { entry, files: { [entry]: source, ...Renewable.files } },
        { singleOperatorKey: true },
    );
    const keeper = await connect();
    const contract = keeper.contract(program, { owner: await randomOwner() });
    const [coin] = await fund(contract);

    const { commitmentTxid } = await arkade.renewProgramContractOutputs(keeper, [
        { contract, coin },
    ]);

    const { vtxos } = await indexer.getVtxos({ outpoints: [{ txid: coin.txid, vout: coin.vout }] });
    expect(vtxos[0].settledBy).toBe(commitmentTxid);
    await vi.waitFor(
        async () => {
            const [renewed] = await vtxosAt(contract.pkScript);
            expect(renewed.txid).not.toBe(coin.txid);
            expect(renewed.value).toBe(Number(AMOUNT));
        },
        { timeout: 30_000, interval: 250 },
    );
});

const beacons = [
    { name: "EVMnet", spell: Evmnet, source: evmnetRelease, rounds: published.evmnet },
];
// The arkd signer in .env.regtest predates Arkade Script VM 0.2.2, the first to check BLS12-381.
if (process.env.SPELLBOOK_TEST_QUICKNET === "1") {
    const rounds = published.quicknet;
    beacons.push({ name: "Quicknet", spell: Quicknet, source: quicknetRelease, rounds });
}

it.each(beacons)(
    "releases only on the committed $name round",
    { timeout: TIMEOUT },
    async ({ spell, source, rounds: [draw, other] }) => {
        const { program } = await compile(
            { entry: "release.ark", files: { "release.ark": source, ...spell.files } },
            { singleOperatorKey: true },
        );
        const receiver = await randomP2TR();
        const contract = (await connect()).contract(program, {
            round: BigInt(draw.round),
            recipient: { version: 1n, program: receiver.slice(2) },
        });
        const [vtxo] = await fund(contract);
        const spend = (proof: string) =>
            contract.functions
                .release({ arkadeScript: [Buffer.from(proof, "hex")] })
                .from(vtxo)
                .to(receiver, AMOUNT)
                .send();
        await expect(spend(other.signature)).rejects.toMatchObject({ name: "INVALID_ARK_PSBT" });
        await spend(draw.signature);
        expect(await vtxosAt(receiver)).toMatchObject([{ value: Number(AMOUNT) }]);
    },
);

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
