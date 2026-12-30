import { base64, hex } from "@scure/base";
import { RawWitness } from "@scure/btc-signer";
import { Estimator } from "../arkfee";
import { Extension } from "../extension";
import { EmulatorPacket } from "../extension/emulator";
import type { ExtensionPacket } from "../extension/packet";
import { Proof } from "../proof";
import type { OperatorProvider } from "../providers/ark";
import { TreeSignerSession, type SignerSession } from "../tree/signingSession";
import { withPrevTxs } from "../utils/prevoutTx";
import type { VirtualCoin } from "../wallet";
import { normalizeVtxo, toOffchainInputFeeParams } from "../wallet/vtxo";
import { createAssetPacket } from "../wallet/asset";
import { Batch } from "../wallet/batch";
import { isNoMatchingIntentsError } from "../wallet/intentReconciliation";
import { createArkadeBatchHandler } from "./batch";
import type { Arkade, ArkadeContract } from "./contract";
import { isPlainOrTweakedOperatorKey, staticWitness } from "./program";

const ABORTED = "renewProgramContractOutputs: aborted before the batch completed";
/** What the renewal and its batch handler call on the server. */
const SERVER_METHODS = [
    "registerIntent",
    "deleteIntent",
    "getEventStream",
    "confirmRegistration",
    "submitTreeNonces",
    "submitTreeSignatures",
    "submitSignedForfeitTxs",
] as const satisfies readonly (keyof OperatorProvider)[];

/** A covenant VTXO and the function that renews it. */
export interface ProgramContractRenewTarget {
    // `<any>`, as in ArkadeTransactionBuilder: a contract of a literal program is not assignable
    // to ArkadeContract<Program>, and renewal reads nothing program-specific.
    contract: ArkadeContract<any>;
    coin: VirtualCoin;
    /**
     * Covenant function that lets proof input k+1 through to proof output k unchanged (the
     * emulator enforces it), e.g.
     * `require(tx.version == 2); require(this.tunnel(this.activeInputIndex - 1));`. Default `renew`.
     */
    fn?: string;
}

/**
 * Renews covenant VTXOs into a new batch without any owner key: the emulator signs the intent
 * proof after running each covenant and co-signs the forfeits, so a keeper can keep coins alive
 * while their owners are offline. Returns the commitment txid.
 *
 * A renewal that fails or is aborted after registering deletes its intent, freeing the coins for a
 * retry. A covenant that accepts no `delete` proof, as one calling `requireRenewal` does not, still
 * renews, but its intent cannot be withdrawn: retries fail until arkd drops it.
 *
 * `signal` is honoured until the batch's forfeits are being sent; from then on the renewal waits
 * for the batch to finalize or fail, since it may commit either way.
 */
export async function renewProgramContractOutputs(
    client: Arkade,
    targets: ProgramContractRenewTarget[],
    opts: { session?: SignerSession; signal?: AbortSignal } = {},
): Promise<{ commitmentTxid: string; intentId: string }> {
    const { indexer, network } = client;
    const arkProvider = client.arkProvider as OperatorProvider;
    const renewals = targets.map(({ contract, coin, fn = "renew" }) => {
        const compiled = contract.vtxoScript.functionByName(fn);
        if (!compiled?.arkadeScript) {
            throw new Error(`renewProgramContractOutputs: ${fn} has no Arkade Script`);
        }
        return { contract, coin, fn, compiled, arkadeScript: compiled.arkadeScript };
    });
    // The operator signs the proof and the forfeits itself when it holds every leg's co-signer key.
    const operated = renewals.filter(
        ({ contract, compiled }) => client.cosignRoute(contract, compiled) === "operator",
    ).length;
    const viaOperator = operated === targets.length;
    if (operated > 0 && !viaOperator) {
        throw new Error(
            "renewProgramContractOutputs: outputs that need the emulator and outputs the operator cosigns itself cannot renew in one batch; renew them separately",
        );
    }
    const emulator = viaOperator ? undefined : client.emulator;
    if (!viaOperator && !emulator) {
        throw new Error("renewProgramContractOutputs: the Arkade client needs an emulator");
    }
    if (!indexer) {
        throw new Error("renewProgramContractOutputs: the Arkade client needs an indexer");
    }
    // A provider missing any of these would fail after registering, with the intent left behind.
    const missing = SERVER_METHODS.filter((m) => typeof arkProvider[m] !== "function");
    if (missing.length > 0) {
        throw new Error(
            `renewProgramContractOutputs: the operator provider lacks ${missing.join(", ")}`,
        );
    }
    if (targets.length === 0) throw new Error("renewProgramContractOutputs: nothing to renew");
    const outpoints = targets.map(({ coin }) => `${coin.txid}:${coin.vout}`);
    const twice = outpoints.find((o, i) => outpoints.indexOf(o) !== i);
    if (twice) throw new Error(`renewProgramContractOutputs: coin ${twice} listed twice`);

    const legs = renewals.map(({ contract, coin, fn, compiled, arkadeScript }) => {
        // The proof spends it through the contract's tree, so a mismatch fails at arkd unclearly.
        if (coin.script.toLowerCase() !== hex.encode(contract.pkScript)) {
            throw new Error(
                `renewProgramContractOutputs: coin ${coin.txid}:${coin.vout} is not locked by its contract`,
            );
        }
        // No owner signs a renewal, so a function that needs a key besides the operator's
        // could never complete.
        if (
            compiled.signerKeys.some(
                (key) => !isPlainOrTweakedOperatorKey(compiled, contract.keys.operatorKey, key),
            )
        ) {
            throw new Error(
                `renewProgramContractOutputs: ${fn} needs a signature besides the operator's`,
            );
        }
        // arkd accepts no CSV leaf as a forfeit path.
        if (compiled.def.tapscript.csv) {
            throw new Error(`renewProgramContractOutputs: ${fn} has a CSV timelock`);
        }
        // A renewal has no call arguments, so neither stack may name a function input.
        const condition = staticWitness(compiled.def.tapscript.witness, contract.args);
        const stack = staticWitness(compiled.def.arkadeScript?.witness, contract.args);
        if (!condition || !stack) {
            throw new Error(
                `renewProgramContractOutputs: ${fn} needs call arguments, which a renewal cannot supply`,
            );
        }
        return {
            contract,
            coin,
            compiled,
            arkadeScript,
            condition,
            witness: RawWitness.encode(stack),
            tweaks: contract.vtxoScript.operatorKeyTweaks(compiled),
        };
    });

    // Outputs must equal inputs for the covenant to pass, so a renewal cannot pay a fee. Evaluated
    // per coin: the server's programs can charge nothing for some amounts or expiries.
    const { fees } = await arkProvider.getInfo();
    const fee = new Estimator(fees?.intentFee ?? {}).evaluate(
        legs.map(({ coin }) => toOffchainInputFeeParams(normalizeVtxo(coin))),
        [],
        legs.map(({ contract, coin }) => ({
            amount: BigInt(coin.value),
            script: hex.encode(contract.pkScript),
        })),
        [],
    );
    if (fee.satoshis > 0) {
        throw new Error(
            `renewProgramContractOutputs: the operator charges ${fee.satoshis} sats, which a covenant renewal cannot pay`,
        );
    }

    const coins = await withPrevTxs(
        legs.map(({ contract, coin, compiled, condition, tweaks }) => ({
            ...coin,
            tapTree: contract.tapTree,
            forfeitTapLeafScript: compiled.tapLeafScript,
            proofTapLeafScript: compiled.tapLeafScript,
            // Written as ConditionWitness on the proof and the forfeits, where arkd evaluates it.
            ...(condition.length > 0 ? { extraWitness: condition } : {}),
            // Proof input k+1 only; the operator reads no `arkadetweak` field on a forfeit.
            ...(tweaks.length > 0 ? { operatorKeyTweaks: tweaks } : {}),
        })),
        indexer,
    );

    // Proof input 0 is the message; target k is input k+1 and keeps its assets at output k.
    const recipients = legs.map(({ contract, coin }) => ({
        address: contract.address,
        amount: coin.value,
        ...(coin.assets?.length ? { assets: coin.assets } : {}),
    }));
    const packets: ExtensionPacket[] = [];
    if (recipients.some((r) => r.assets)) {
        const assetInputs = new Map(legs.map(({ coin }, k) => [k + 1, coin.assets ?? []]));
        packets.push(createAssetPacket(assetInputs, recipients));
    }
    packets.push(
        EmulatorPacket.create(
            legs.map(({ arkadeScript, witness }, k) => ({
                vin: k + 1,
                script: arkadeScript,
                witness,
            })),
        ) as ExtensionPacket,
    );

    const session = opts.session ?? TreeSignerSession.random();
    const sessionKey = hex.encode(await session.getPublicKey());
    const message: Proof.RegisterMessage = {
        type: "register",
        onchain_output_indexes: [],
        valid_at: 0,
        expire_at: 0,
        cosigners_public_keys: [sessionKey],
    };
    const outputs = [
        ...legs.map(({ contract, coin }) => ({
            script: contract.pkScript,
            amount: BigInt(coin.value),
        })),
        Extension.create(packets).txOut(),
    ];
    const deleteMessage: Proof.DeleteMessage = { type: "delete", expire_at: 0 };
    const sign = async (m: Proof.RegisterMessage | Proof.DeleteMessage) => {
        const psbt = base64.encode(Proof.create(m, coins, outputs).toPSBT());
        // With no emulator the proof goes unsigned, and the operator signs it on receipt.
        return emulator ? emulator.submitIntent({ proof: psbt, message: m }) : psbt;
    };
    // The delete proof is signed up front, as Wallet.settle does, so a failure can withdraw the
    // intent. Best-effort: it runs the covenant too, which may accept `register` proofs only.
    const [signedProof, withdraw] = await Promise.all([
        sign(message),
        sign(deleteMessage).then(
            (proof) => () => arkProvider.deleteIntent({ proof, message: deleteMessage }),
            (refusal: unknown) => () => Promise.reject(refusal),
        ),
    ]);
    // Checked last thing before registering, which an abort would otherwise have to undo.
    if (opts.signal?.aborted) throw new Error(ABORTED);
    const abort = new AbortController();
    let onAbort = () => {};
    let registering = false;
    // Once the forfeits go out the batch can commit without us: an abort from then on would
    // report a spent coin as unrenewed, so the renewal runs to its outcome instead.
    let forfeiting = false;
    try {
        // Subscribed before registering: a batch started meanwhile would otherwise go unseen.
        const events = Batch.prime(
            arkProvider.getEventStream(abort.signal, [sessionKey, ...outpoints]),
        );
        registering = true;
        const intentId = await arkProvider.registerIntent({ proof: signedProof, message });

        const handler = createArkadeBatchHandler(
            intentId,
            coins.map((coin, k) => ({
                ...coin,
                arkadeScriptBytes: legs[k].arkadeScript,
            })),
            undefined,
            signedProof,
            message,
            session,
            arkProvider,
            emulator,
            network,
            recipients,
        );
        // Batch.join sees the abort only on its next event; a batch that never starts would hang.
        const aborted = new Promise<never>((_, reject) => {
            onAbort = () => {
                if (forfeiting) return;
                abort.abort();
                reject(new Error(ABORTED));
            };
        });
        if (opts.signal?.aborted) onAbort();
        opts.signal?.addEventListener("abort", onAbort, { once: true });
        const commitmentTxid = await Promise.race([
            Batch.join(
                events,
                {
                    ...handler,
                    onBatchFinalization: (...args) => {
                        forfeiting = true;
                        return handler.onBatchFinalization(...args);
                    },
                },
                { abortController: abort },
            ),
            aborted,
        ]);
        return { commitmentTxid, intentId };
    } catch (error) {
        // A left intent holds the coins until arkd drops it, failing retries with "duplicated
        // input". Not once forfeiting: the batch may still commit them.
        if (registering && !forfeiting) {
            await withdraw().catch((e) => {
                if (isNoMatchingIntentsError(e)) return;
                console.warn(
                    `renewProgramContractOutputs: failed to delete the intent for [${outpoints.join(",")}]; retries fail until arkd drops it`,
                    e,
                );
            });
        }
        throw error;
    } finally {
        opts.signal?.removeEventListener("abort", onAbort);
        abort.abort();
    }
}
