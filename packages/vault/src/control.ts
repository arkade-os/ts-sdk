import { isTransactionId, sameOutpoint, validVout } from "./outpoint";
import { unsigned } from "./shares";

/** Bounded mode allows independent token burns. Redemption still needs a matched counter burn. */
export function assertVaultSupply({
    issued,
    accounted,
    mode,
}: {
    issued: bigint;
    accounted: bigint;
    mode: "exact" | "bounded";
}): void {
    unsigned(issued, "issued supply");
    unsigned(accounted, "accounted supply");
    if (mode === "exact" ? issued !== accounted : mode !== "bounded" || issued > accounted)
        throw new Error("Vault supply disagrees with accounting");
}

/** Check the supply against the trusted asset ID and issuance record first. */
export function assertVaultControl({ supply, held }: { supply: bigint; held: bigint }): void {
    if (supply !== 1n || held !== 1n) throw new Error("Missing or non-singleton vault control");
}

/** A verified, script-bound control. IDs use the application's canonical asset notation. */
export interface VaultHead {
    readonly controlId: string;
    readonly script: string;
    readonly txid: string;
    readonly vout: number;
}

export interface VaultTransition {
    readonly txid: string;
    /** All affected controls, independently decoded from the spending transaction. */
    readonly participants: readonly string[];
    readonly inputs: readonly VaultHead[];
    readonly outputs: readonly VaultHead[];
    /** Only supply this from a verified terminal policy. No implicit retirement. */
    readonly retire?: readonly string[];
}

function validTxid(txid: string) {
    if (!isTransactionId(txid)) throw new Error("Invalid vault transaction ID");
}

function indexHeads(heads: readonly VaultHead[]) {
    const byId = new Map<string, VaultHead>();
    const points = new Set<string>();
    for (const head of heads) {
        const { controlId, script, txid, vout } = head;
        validTxid(txid);
        const point = txid + ":" + vout;
        if (
            !validVout(vout) ||
            typeof controlId !== "string" ||
            !controlId.trim() ||
            typeof script !== "string" ||
            !script.trim()
        )
            throw new Error("Invalid vault head");
        if (byId.has(controlId) || points.has(point))
            throw new Error("Duplicate vault control or outpoint");
        byId.set(controlId, head);
        points.add(point);
    }
    return byId;
}

/** Check the complete participant set against independent transaction evidence. */
export function assertVaultParticipants(
    expected: readonly string[],
    actual: readonly string[],
): void {
    const ids = new Set(expected);
    if (
        !ids.size ||
        ids.size !== expected.length ||
        expected.length !== actual.length ||
        actual.some((id) => typeof id !== "string" || !id.trim() || !ids.delete(id)) ||
        // some() skips holes, so an ID can be left over.
        ids.size
    )
        throw new Error("Incomplete or duplicate vault participants");
}

/**
 * Compose disjoint spends against one snapshot. One step may itself spend many
 * controls atomically. Never mix a child with its parent in the same parallel set.
 * Supply synchronous predicates for application-specific rules. Each must return
 * true. There is no partial result if a policy refuses a step.
 */
export function composeVaultTransitions(
    current: readonly VaultHead[],
    steps: readonly VaultTransition[],
    policies: readonly ((step: VaultTransition) => boolean)[] = [],
): VaultHead[] {
    const heads = indexHeads(current);
    const spent = new Set<string>();
    const txids = new Set(current.map((h) => h.txid));
    const next = new Map(heads);
    for (const step of steps) {
        validTxid(step.txid);
        if (txids.has(step.txid)) throw new Error("Repeated vault transaction");
        txids.add(step.txid);
        const inputs = indexHeads(step.inputs);
        const outputs = indexHeads(step.outputs);
        const retired = new Set(step.retire ?? []);
        assertVaultParticipants(step.participants, [...inputs.keys()]);
        assertVaultParticipants(step.participants, [...outputs.keys(), ...(step.retire ?? [])]);
        for (const [id, before] of inputs) {
            const known = heads.get(id);
            if (!known || !sameOutpoint(known, before) || known.script !== before.script)
                throw new Error("Stale or unknown vault input");
            if (spent.has(id)) throw new Error("Conflicting vault inputs");
            spent.add(id);
            if (retired.has(id)) next.delete(id);
            else {
                const after = outputs.get(id);
                if (!after || after.script !== known.script || after.txid !== step.txid)
                    throw new Error("Invalid vault continuation");
                next.set(id, after);
            }
        }
        for (const policy of policies) {
            if (policy(step) !== true) throw new Error("Vault policy refused transition");
        }
    }
    return [...next.values()];
}

/** Check structural continuity. You still verify asset amounts, witness and policy. */
export function assertVaultTransition(current: readonly VaultHead[], step: VaultTransition): void {
    composeVaultTransitions(current, [step]);
}

export type VaultSubmission = "reserved" | "submitted" | "unknown" | "confirmed" | "refused";
export type VaultObservation = "submit" | "cancel" | "timeout" | "indexed" | "rejected";

/**
 * Persist the submission marker with the exact txid and reserved outpoints
 * before sending. A timeout never frees them. Only use rejected for a definitive
 * rejection with reconciled inputs. An empty index lookup is not a rejection.
 */
export function advanceVaultSubmission(
    state: VaultSubmission,
    observation: VaultObservation,
): VaultSubmission {
    if (state === "reserved") {
        if (observation === "submit") return "submitted";
        if (observation === "cancel") return "refused";
    } else if (state === "submitted" || state === "unknown") {
        if (observation === "timeout") return "unknown";
        if (observation === "indexed") return "confirmed";
        if (observation === "rejected") return "refused";
    } else if (
        (state === "confirmed" && observation === "indexed") ||
        (state === "refused" && observation === "rejected")
    )
        return state;
    throw new Error("Invalid vault submission transition");
}
