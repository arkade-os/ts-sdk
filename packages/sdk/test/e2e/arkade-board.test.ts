import { base64, hex } from "@scure/base";
import { RawWitness } from "@scure/btc-signer";
import { describe, expect, it } from "vitest";
import {
    arkade,
    Batch,
    DefaultVtxo,
    DELEGATED_BOARDING_PROGRAM,
    EmulatorPacket,
    EsploraProvider,
    Estimator,
    Extension,
    networks,
    Proof,
    RestIndexerProvider,
    RestOperatorProvider,
    timelockToSequence,
    TreeSignerSession,
    type Coin,
} from "../../src";
import { arkdPredates } from "../../src/providers/ark";
import { createTestIdentity, ESPLORA_API_URL, faucetOnchain, OPERATOR_URL, waitFor } from "./utils";

const ESPLORA_URL = process.env.ESPLORA_URL ?? ESPLORA_API_URL;
const AMOUNT = 100_000;

const timelock = (value: bigint) => ({ value, type: value < 512n ? "blocks" : "seconds" }) as const;

// arkd signs an operator-signed boarding input from 0.9.27; the sdk-executor stack runs one.
const { version } = await new RestOperatorProvider(OPERATOR_URL).getInfo();
const supported = arkdPredates(version, 9, 27) !== true;
if (!supported) {
    if (process.env.CI) throw new Error(`arkd ${version} does not sign a keyless boarding input`);
    console.warn(`keyless boarding e2e skipped: arkd ${version} predates 0.9.27`);
}

describe.skipIf(!supported)("keyless boarding", () => {
    it("boards a DelegatedBoarding deposit through board() with no key", {
        timeout: 180_000,
    }, async () => {
        const arkProvider = new RestOperatorProvider(OPERATOR_URL);
        const info = await arkProvider.getInfo();
        const operatorKey = hex.decode(info.signerPubkey).subarray(1);
        const destination = new DefaultVtxo.Script({
            pubKey: await createTestIdentity().xOnlyPublicKey(),
            serverPubKey: operatorKey,
            csvTimelock: timelock(info.unilateralExitDelay),
        });
        const script = hex.encode(destination.pkScript);
        const fee = Math.ceil(
            new Estimator(info.fees?.intentFee ?? {}).evaluate(
                [],
                [{ amount: BigInt(AMOUNT) }],
                [{ amount: BigInt(AMOUNT), script }],
                [],
            ).satoshis,
        );
        const deposit = new arkade.ArkadeProgramScript(
            DELEGATED_BOARDING_PROGRAM,
            {
                operatorKey,
                owner: await createTestIdentity().xOnlyPublicKey(),
                boardingExitDelay: Number(timelockToSequence(timelock(info.boardingExitDelay))),
                renewalProgram: destination.pkScript.subarray(2),
                maxFee: fee,
            },
            { operatorKey },
        );
        const address = deposit.onchainAddress(networks.regtest);
        faucetOnchain(address, AMOUNT);
        const esplora = new EsploraProvider(ESPLORA_URL);
        let utxo: Coin | undefined;
        await waitFor(
            async () => {
                utxo = (await esplora.getCoins(address)).find((c) => c.status.confirmed);
                return utxo !== undefined;
            },
            { timeout: 60_000 },
        );

        const board = deposit.functionByName("board")!;
        const coin = {
            ...utxo!,
            tapTree: deposit.encode(),
            forfeitTapLeafScript: board.tapLeafScript,
            proofTapLeafScript: board.tapLeafScript,
            operatorKeyTweaks: deposit.operatorKeyTweaks(board),
        };
        const amount = BigInt(AMOUNT - fee);
        const session = TreeSignerSession.random();
        const sessionKey = hex.encode(await session.getPublicKey());
        const message: Proof.RegisterMessage = {
            type: "register",
            onchain_output_indexes: [],
            valid_at: 0,
            expire_at: 0,
            cosigners_public_keys: [sessionKey],
        };
        const packet = EmulatorPacket.create([
            { vin: 1, script: board.arkadeScript!, witness: RawWitness.encode([]) },
        ]);
        const proof = base64.encode(
            Proof.create(
                message,
                [coin],
                [{ script: destination.pkScript, amount }, Extension.create([packet]).txOut()],
            ).toPSBT(),
        );

        const abort = new AbortController();
        const events = Batch.prime(
            arkProvider.getEventStream(abort.signal, [sessionKey, `${coin.txid}:${coin.vout}`]),
        );
        // arkd checks confirmation through its own chain view, which can trail esplora's.
        let intentId = "";
        await waitFor(
            async () => {
                try {
                    intentId = await arkProvider.registerIntent({ proof, message });
                    return true;
                } catch (error) {
                    // arkd: fmt.Errorf("tx %s not confirmed", txid), service.go (v0.9.27)
                    if (error instanceof Error && error.message.includes("not confirmed")) {
                        return false;
                    }
                    throw error;
                }
            },
            { timeout: 60_000, interval: 1_000 },
        );
        const handler = arkade.createArkadeBatchHandler(
            intentId,
            [{ ...coin, arkadeScriptBytes: board.arkadeScript! }],
            undefined,
            proof,
            message,
            session,
            arkProvider,
            undefined,
            networks.regtest,
            [
                {
                    address: destination.address(networks.regtest.hrp, operatorKey).encode(),
                    amount: Number(amount),
                },
            ],
            // the executor stack's arkd expires batches after 1024 s, below the regtest floor
            { minSeconds: 1n },
        );
        try {
            await Batch.join(events, handler, { abortController: abort });
        } finally {
            abort.abort();
        }

        const { vtxos } = await new RestIndexerProvider(OPERATOR_URL).getVtxos({
            scripts: [script],
        });
        expect(vtxos.map((v) => v.value)).toEqual([Number(amount)]);
    });
});
