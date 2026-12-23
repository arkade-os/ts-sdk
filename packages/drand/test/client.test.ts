import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
    createDrandClient,
    drandProofUrl,
    DrandProofUnavailableError,
    EVMNET,
    QUICKNET,
    timeOfRound,
    type DrandProofRecord,
} from "../src";
import { published, verifier } from "./published";

type Fetch = typeof globalThis.fetch;

const [beacon, next] = published.quicknet;
const relays = ["https://relay.example"];
const url = drandProofUrl(QUICKNET, beacon.round, relays[0]);
const record: DrandProofRecord = {
    version: 1,
    chainHash: QUICKNET.chainHash,
    round: beacon.round,
    signature: beacon.signature,
};
const online = () => vi.fn<Fetch>(async () => Response.json(beacon));
const offline = () => vi.fn<Fetch>(async () => new Response(null, { status: 503 }));

function client() {
    const check = verifier();
    return { check, ...createDrandClient(QUICKNET, check) };
}

function memoryStore(initial?: unknown) {
    let stored = initial;
    return {
        load: vi.fn(async (_round: number) => stored),
        save: vi.fn(async (saved: DrandProofRecord) => {
            stored = saved;
        }),
    };
}

describe("verify", () => {
    it("checks a proof once, whether it arrives as hex, as bytes or from a relay", async () => {
        const { check, verify, fetchRound } = client();
        for (let i = 0; i < 2; i++) {
            expect(verify(beacon.round, beacon.signature.toUpperCase())).toBe(true);
            expect(verify(beacon.round, Buffer.from(beacon.signature, "hex"))).toBe(true);
            await expect(fetchRound(beacon.round, { relays, fetch: online() })).resolves.toEqual(
                beacon,
            );
        }
        expect(check).toHaveBeenCalledOnce();
    });

    it("keeps its own copy of a proof and forgets failed checks", () => {
        const { check, verify } = client();
        const input = Buffer.from(beacon.signature, "hex");
        expect(verify(beacon.round, input)).toBe(true);
        input.set(Buffer.from(next.signature, "hex"));
        expect(verify(beacon.round, input)).toBe(false);
        expect(verify(beacon.round, input)).toBe(false);
        expect(verify(next.round, beacon.signature)).toBe(false);
        expect(check).toHaveBeenCalledTimes(4);
        expect(verify(beacon.round, beacon.signature)).toBe(true);
        expect(check).toHaveBeenCalledTimes(4);
    });

    it("returns false for malformed input without calling the verifier", () => {
        const { check, verify } = client();
        for (const round of [0, 1.5, NaN, 0x8000_0000])
            expect(verify(round, beacon.signature)).toBe(false);
        const bytes = [...Buffer.from(beacon.signature, "hex")] as unknown as Uint8Array;
        for (const signature of ["", beacon.signature.slice(2), "zz".repeat(48), bytes])
            expect(verify(beacon.round, signature)).toBe(false);
        expect(check).not.toHaveBeenCalled();
    });

    it("fails closed when the verifier throws or belongs to another chain", () => {
        const broken = createDrandClient(QUICKNET, () => {
            throw new Error("Invalid point");
        });
        expect(broken.verify(beacon.round, beacon.signature)).toBe(false);
        const mixed = createDrandClient(QUICKNET, verifier(published.evmnet));
        const [evmnet] = published.evmnet;
        expect(mixed.verify(beacon.round, beacon.signature)).toBe(false);
        expect(mixed.verify(evmnet.round, evmnet.signature)).toBe(false);
    });

    it("remembers the 32 rounds used last", () => {
        const check = vi.fn(() => true);
        const { verify } = createDrandClient(QUICKNET, check);
        const use = (round: number) => verify(round, beacon.signature);
        for (let round = 1; round <= 32; round++) use(round);
        use(1);
        use(33);
        expect(check).toHaveBeenCalledTimes(33);
        use(1);
        expect(check).toHaveBeenCalledTimes(33);
        use(2);
        expect(check).toHaveBeenCalledTimes(34);
    });
});

it("verifies a stored record and derives its randomness", () => {
    const { verifyStoredProof } = client();
    expect(verifyStoredProof(beacon.round, record)).toEqual({
        ...beacon,
        randomness: createHash("sha256").update(beacon.signature, "hex").digest("hex"),
    });
    const forged = { ...record, signature: next.signature };
    expect(verifyStoredProof(beacon.round, forged)).toBeUndefined();
    expect(verifyStoredProof(beacon.round, "{not JSON")).toBeUndefined();
});

describe("waitForRound", () => {
    const due = timeOfRound(QUICKNET, beacon.round) * 1000;

    beforeEach(() => {
        vi.useFakeTimers({ now: due - 1000 });
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    it("sleeps until the round is due and then retries it within the relay budget", async () => {
        const timeout = vi.spyOn(AbortSignal, "timeout");
        const fetch = online().mockResolvedValueOnce(new Response(null, { status: 404 }));
        const result = expect(
            client().waitForRound(beacon.round, { fetch, relays, timeoutMs: 1800 }),
        ).resolves.toEqual(beacon);
        await vi.advanceTimersByTimeAsync(999);
        expect(fetch).not.toHaveBeenCalled();
        expect(timeout).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(timeout).toHaveBeenCalledExactlyOnceWith(1800);
        expect(fetch).toHaveBeenCalledOnce();
        await vi.advanceTimersByTimeAsync(200);
        await result;
        expect(fetch.mock.calls.map(([request]) => request)).toEqual([url, url]);
    });

    it("fetches a past round at once, without a retry if the caller turns it off", async () => {
        vi.setSystemTime(due + 1);
        const { waitForRound } = client();
        await expect(
            waitForRound(beacon.round, { fetch: online(), relays, maxWaitMs: 0 }),
        ).resolves.toEqual(beacon);
        const fetch = online().mockResolvedValueOnce(new Response(null, { status: 404 }));
        await expect(
            waitForRound(beacon.round, { fetch, relays, retryNotFound: false }),
        ).rejects.toThrow(DrandProofUnavailableError);
        expect(fetch).toHaveBeenCalledOnce();
    });

    it("waits for the round even with a stored proof, but asks no relay", async () => {
        const fetch = online();
        const completed = vi.fn();
        const result = client()
            .waitForRound(beacon.round, {
                fetch,
                maxWaitMs: 1000,
                proofRecord: { ...record, randomness: "00".repeat(32) },
            })
            .finally(completed);
        const verified = expect(result).resolves.toEqual(beacon);
        await vi.advanceTimersByTimeAsync(999);
        expect(completed).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        await verified;
        expect(fetch).not.toHaveBeenCalled();
    });

    it("asks the relays when the stored proof does not verify", async () => {
        vi.setSystemTime(due);
        for (const proofRecord of ["{not JSON", { ...record, signature: next.signature }]) {
            const fetch = online();
            await expect(
                client().waitForRound(beacon.round, { fetch, relays, proofRecord }),
            ).resolves.toEqual(beacon);
            expect(fetch).toHaveBeenCalledExactlyOnceWith(url, {
                redirect: "manual",
                signal: expect.any(AbortSignal),
            });
        }
    });

    it("rejects invalid rounds and wait limits before it sleeps", async () => {
        const fetch = online();
        const { waitForRound } = client();
        await expect(waitForRound(0, { fetch })).rejects.toThrow("Invalid drand round");
        for (const maxWaitMs of [NaN, -1, 0.5, 2 ** 31])
            await expect(waitForRound(beacon.round, { fetch, maxWaitMs })).rejects.toThrow(
                "maxWaitMs must be between",
            );
        await expect(
            waitForRound(beacon.round, { fetch, maxWaitMs: 999, proofRecord: record }),
        ).rejects.toThrow("exceeds the wait limit");
        vi.setSystemTime(due - 30_001);
        await expect(waitForRound(beacon.round, { fetch })).rejects.toThrow(
            "exceeds the wait limit",
        );
        expect(fetch).not.toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(0);
    });

    it("rethrows the caller's reason before and during the sleep", async () => {
        const fetch = online();
        const caller = new AbortController();
        const reason = new Error("Stopped");
        const options = { fetch, signal: caller.signal, proofRecord: record };
        const { waitForRound } = client();
        const result = expect(waitForRound(beacon.round, options)).rejects.toBe(reason);
        await vi.advanceTimersByTimeAsync(500);
        caller.abort(reason);
        await result;
        await expect(waitForRound(beacon.round, options)).rejects.toBe(reason);
        expect(vi.getTimerCount()).toBe(0);
        expect(fetch).not.toHaveBeenCalled();
    });
});

describe("readRound", () => {
    it.each([
        ["Quicknet", QUICKNET, published.quicknet],
        ["EVMnet", EVMNET, published.evmnet],
    ])("fetches each %s round once and stores it for its chain", async (_name, chain, rounds) => {
        const [known] = rounds;
        const { round, signature } = known;
        const { readRound } = createDrandClient(chain, verifier(rounds));
        const fetch = vi.fn<Fetch>(async () => Response.json({ ...known, randomness: "unused" }));
        const proofStore = memoryStore();
        for (let i = 0; i < 2; i++) {
            const proof = await readRound(round, { relays, fetch, proofStore });
            expect(proof).toEqual(known);
            proof.signature = "changed by the caller";
        }
        expect(fetch).toHaveBeenCalledExactlyOnceWith(
            `${relays[0]}/${chain.chainHash}/public/${round}`,
            { redirect: "manual", signal: expect.any(AbortSignal) },
        );
        expect(proofStore.load).toHaveBeenCalledExactlyOnceWith(round);
        expect(proofStore.save).toHaveBeenCalledExactlyOnceWith({
            version: 1,
            chainHash: chain.chainHash,
            round,
            signature,
        });
    });

    it("answers from memory after verify and asks again after a failed lookup", async () => {
        const { readRound, verify } = client();
        const fetch = online();
        expect(verify(beacon.round, beacon.signature)).toBe(true);
        expect(await readRound(beacon.round, { relays, fetch })).toEqual(beacon);
        expect(fetch).not.toHaveBeenCalled();
        await expect(readRound(next.round, { relays, fetch })).rejects.toThrow(
            DrandProofUnavailableError,
        );
        fetch.mockResolvedValueOnce(Response.json(next));
        expect(await readRound(next.round, { relays, fetch })).toEqual(next);
        await expect(readRound(0, { fetch })).rejects.toThrow("Invalid drand round");
        const reason = new Error("Stopped");
        await expect(
            readRound(beacon.round, { fetch, signal: AbortSignal.abort(reason) }),
        ).rejects.toBe(reason);
        expect(fetch).toHaveBeenCalledTimes(2);
    });

    it("keeps a verified proof when a relay later sends another signature", async () => {
        const { check, fetchRound, readRound, verify } = client();
        expect(verify(beacon.round, beacon.signature)).toBe(true);
        const fetch = async () => Response.json({ ...beacon, signature: next.signature });
        await expect(fetchRound(beacon.round, { relays, fetch })).rejects.toThrow(
            DrandProofUnavailableError,
        );
        expect(await readRound(beacon.round, { fetch: offline() })).toEqual(beacon);
        expect(check).toHaveBeenCalledTimes(2);
    });

    it("verifies a stored proof after a restart and does not save it again", async () => {
        const proofStore = memoryStore({ ...record, randomness: "00".repeat(32) });
        const { check, readRound } = client();
        const fetch = offline();
        for (let i = 0; i < 2; i++)
            expect(await readRound(beacon.round, { fetch, proofStore })).toEqual(beacon);
        expect(proofStore.load).toHaveBeenCalledExactlyOnceWith(beacon.round);
        expect(proofStore.save).not.toHaveBeenCalled();
        expect(fetch).not.toHaveBeenCalled();
        expect(check).toHaveBeenCalledOnce();
    });

    it("replaces a stored proof that does not verify, but only with one that does", async () => {
        for (const stored of ["{not JSON", { ...record, signature: next.signature }]) {
            const proofStore = memoryStore(stored);
            const { readRound } = client();
            await expect(
                readRound(beacon.round, { relays, fetch: offline(), proofStore }),
            ).rejects.toThrow(DrandProofUnavailableError);
            expect(proofStore.save).not.toHaveBeenCalled();
            expect(await readRound(beacon.round, { relays, fetch: online(), proofStore })).toEqual(
                beacon,
            );
            expect(proofStore.save).toHaveBeenCalledExactlyOnceWith(record);
        }
    });

    it("saves a proof it already has once to each new store", async () => {
        const { readRound, verify } = client();
        expect(verify(beacon.round, beacon.signature)).toBe(true);
        for (const proofStore of [memoryStore(), memoryStore()]) {
            for (let i = 0; i < 2; i++) await readRound(beacon.round, { proofStore });
            expect(proofStore.load).not.toHaveBeenCalled();
            expect(proofStore.save).toHaveBeenCalledExactlyOnceWith(record);
        }
    });

    it.each([
        ["throws", () => Promise.reject(new Error("Storage offline")), 0],
        ["never settles", () => new Promise<never>(() => {}), 500],
        ["throws too late", () => new Promise<never>((_, reject) => setTimeout(reject, 400)), 1000],
    ])("skips a store that %s, and offers it the proof again", async (_case, broken, waited) => {
        vi.useFakeTimers({ now: 0 });
        try {
            const { readRound } = client();
            const proofStore = { load: vi.fn(broken), save: vi.fn(broken) };
            for (const saves of [1, 2]) {
                const read = readRound(beacon.round, { relays, fetch: online(), proofStore });
                const result = expect(read).resolves.toEqual(beacon);
                await Promise.all([result, vi.advanceTimersByTimeAsync(waited)]);
                expect(proofStore.save).toHaveBeenCalledTimes(saves);
            }
            expect(proofStore.load).toHaveBeenCalledOnce();
        } finally {
            vi.useRealTimers();
        }
    });

    it("rethrows the caller's reason when it aborts during a store call", async () => {
        const caller = new AbortController();
        const reason = new Error("Stopped");
        const proofStore = {
            ...memoryStore(),
            load: async () => {
                caller.abort(reason);
                return record;
            },
        };
        const fetch = online();
        await expect(
            client().readRound(beacon.round, { fetch, proofStore, signal: caller.signal }),
        ).rejects.toBe(reason);
        expect(proofStore.save).not.toHaveBeenCalled();
        expect(fetch).not.toHaveBeenCalled();
    });
});
