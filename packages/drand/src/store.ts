import type { DrandProofRecord } from "./proof";

/** Where an application keeps proofs. Use one per chain, since `load` gets only the round. */
export interface DrandProofStore {
    load(round: number): Promise<unknown>;
    save(record: DrandProofRecord): Promise<void>;
}

/** Runs one store call, and resolves to undefined if it fails or takes longer than 250 ms. */
export async function useStore<T>(
    action: () => Promise<T>,
    signal?: AbortSignal,
): Promise<T | undefined> {
    let giveUp!: () => void;
    const timeout = new Promise<undefined>((resolve) => {
        giveUp = () => resolve(undefined);
    });
    const timer = setTimeout(giveUp, 250);
    signal?.addEventListener("abort", giveUp, { once: true });
    try {
        return await Promise.race([action(), timeout]);
    } catch {
        return;
    } finally {
        clearTimeout(timer);
        signal?.removeEventListener("abort", giveUp);
        signal?.throwIfAborted();
    }
}
