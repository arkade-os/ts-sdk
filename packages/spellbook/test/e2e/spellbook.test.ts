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
import payout from "../fixtures/payout.ark";
import relay from "../fixtures/relay.ark";
import { Forward, Outputs } from "../../src";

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

it("spends the shipped Forward only to its receiver", { timeout: TIMEOUT }, async () => {
    const ark = await connect();
    const receiver = await randomP2TR();
    const forward = ark.contract(Forward.program, {
        owner: await randomOwner(),
        receiverScript: programOf(receiver),
    });
    const [vtxo] = await fund(forward);
    const spend = () => forward.functions.forward().from(vtxo);

    await expect(
        spend()
            .to(await randomP2TR(), AMOUNT)
            .send(),
    ).rejects.toMatchObject({ name: "INVALID_ARK_PSBT" });
    await spend().to(receiver, AMOUNT).send();
    expect(await vtxosAt(receiver)).toContainEqual(
        expect.objectContaining({ value: Number(AMOUNT) }),
    );
});

it("uses Outputs from a consumer contract", { timeout: TIMEOUT }, async () => {
    const { program } = await compile({
        entry: "contracts/payout.ark",
        files: { "contracts/payout.ark": payout, ...Outputs.files },
    });
    const ark = await connect();
    const payee = await randomP2TR();
    const contract = ark.contract(program, {
        owner: await randomOwner(),
        payeeScript: programOf(payee),
        amount: AMOUNT,
    });
    const [vtxo] = await fund(contract);
    const spend = () => contract.functions.pay().from(vtxo);

    await expect(
        spend()
            .to(payee, AMOUNT - 1_000n)
            .change(await randomP2TR())
            .send(),
    ).rejects.toMatchObject({ name: "INVALID_ARK_PSBT" });
    await spend().to(payee, AMOUNT).send();
    expect(await vtxosAt(payee)).toContainEqual(expect.objectContaining({ value: Number(AMOUNT) }));
});

it("pins the shipped Forward's address with `new Forward`", { timeout: TIMEOUT }, async () => {
    const { program } = await compile({
        entry: "contracts/relay.ark",
        files: { "contracts/relay.ark": relay, ...Forward.files },
    });
    const ark = await connect();
    const owner = await randomOwner();
    const receiver = await randomP2TR();
    const params = { owner, receiverScript: programOf(receiver) };
    const relayContract = ark.contract(program, params);
    const forward = ark.contract(Forward.program, params);
    const other = ark.contract(Forward.program, {
        owner,
        receiverScript: programOf(await randomP2TR()),
    });
    const [vtxo] = await fund(relayContract);
    const spend = () => relayContract.functions.relay().from(vtxo);

    await expect(spend().to(other.pkScript, AMOUNT).send()).rejects.toMatchObject({
        name: "INVALID_ARK_PSBT",
    });
    await spend().to(forward.pkScript, AMOUNT).send();
    const [forwarded] = await vtxosAt(forward.pkScript);
    expect(forwarded.value).toBe(Number(AMOUNT));

    await forward.functions.forward().from(forwarded).to(receiver, AMOUNT).send();
    expect(await vtxosAt(receiver)).toContainEqual(
        expect.objectContaining({ value: Number(AMOUNT) }),
    );
});

const randomOwner = () => SingleKey.fromRandomBytes().xOnlyPublicKey();

// A v1 script is OP_1 <32-byte program>.
async function randomP2TR() {
    return new Uint8Array([0x51, 0x20, ...(await randomOwner())]);
}

const programOf = (script: Uint8Array) => script.slice(2);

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
