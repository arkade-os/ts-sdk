import { execFileSync } from "node:child_process";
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
import { encodeBeaconTicket, encodeLiquidityOrder, LIQUIDITY_ORDER_PACKET } from "../../src";
import { compileContract } from "../compile";

const operatorUrl = `http://localhost:${process.env.ARKD_PORT ?? "7070"}`;
const indexer = new RestIndexerProvider(operatorUrl);

const load = async (path: string) =>
    arkade.programFromArtifact(await compileContract(path), { singleOperatorKey: true });

it("refunds plain siblings of an asset issuance and preserves every LP share", {
    timeout: 120_000,
}, async () => {
    const identity = SingleKey.fromRandomBytes();
    const ark = await arkade.Arkade.connect({
        identity,
        arkade: new RestOperatorProvider(operatorUrl),
        indexer,
        network: networks.regtest,
    });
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
    const gate = await load("lib/beacon_elastic_partial_liquidity.ark");

    const controlId = { txid: await randomKey(), gidx: 0n };
    const params = { controlId, recoveryMargin: 3600n };
    const order = ark.contract(await load("contracts/beacon_order.ark"), params);
    const deposit = ark.contract(gate, { ...params, shareId: { ...controlId, gidx: 1n } });
    const expires = 1_700_000_000;
    // A v1 script is OP_1 <32-byte program>.
    const payout = new Uint8Array([0x51, 0x20, ...(await randomKey())]);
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
    const [coin] = await fund(wallet, 12_000);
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
    const withdrawal = ark.contract(gate, {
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

const randomKey = () => SingleKey.fromRandomBytes().xOnlyPublicKey();

function regtest(args: string, timeout = 60_000) {
    const argv = ["regtest/regtest.mjs", ...args.split(" ")];
    return execFileSync("node", argv, { encoding: "utf8", timeout });
}

async function fund(contract: arkade.ArkadeContract, sats: number) {
    const note = regtest("arkd note --amount 200000")
        .split("\n")
        .filter((line) => !line.includes("WARN") && !line.includes("Loading overrides from"))
        .join("\n")
        .trim();
    regtest(`ark redeem-notes -n ${note} --password secret`, 30_000);
    regtest(`ark send --to ${contract.address} --amount ${sats} --password secret`);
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
