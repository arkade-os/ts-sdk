import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
    QUICKNET,
    QUICKNET_RELAYS,
    deriveQuicknetDraw,
    fetchRound,
    futureRound,
    quicknetOrderTiming,
    quicknetRandomness,
    roundAt,
    timeOfRound,
    verifyQuicknet,
    waitForQuicknetRound,
} from "../src/quicknet";
import * as clock from "../src/quicknet-clock";

const rounds = [
    {
        round: 34739869,
        signature:
            "b4e8d7936bbd0a2b935855bc4bff29855c95ad2e4ec86d19474f959e518af12227cbf88be4cdd70c22d7752ed4e22438",
        randomness: "b094366724aaa3f95d3d5ece2e7734615fed4a115bf3ba75510cdada9e30d6ce",
    },
    {
        round: 34740468,
        signature:
            "8479b599b87c4313dce6768e8a04a84710a0f15091ef6f452790f39d43427cf3a088217f15c7a8dec98cd675747ccc35",
        randomness: "45b4da8373d1efa946021d6d501f6896e3f0f0b16e8e098f7e70fbeae6824d7b",
    },
];
const beacon = rounds[0];

it("exposes the same pinned clock helpers through both Quicknet entries", () => {
    expect(clock.QUICKNET).toBe(QUICKNET);
    expect(clock.QUICKNET_RELAYS).toBe(QUICKNET_RELAYS);
    expect(clock.timeOfRound).toBe(timeOfRound);
    expect(clock.roundAt).toBe(roundAt);
    expect(clock.futureRound).toBe(futureRound);
    expect(clock.quicknetOrderTiming).toBe(quicknetOrderTiming);
});

describe("Quicknet order timing", () => {
    const round = 34757129;
    const drawAt = 1797074751;
    const at = (offset: number) => new Date((drawAt + offset) * 1000);

    it("separates indexed admission and scheduled draw from pending settlement", () => {
        expect(quicknetOrderTiming(round, { order: at(-9), admission: at(-5) })).toEqual({
            orderedAt: drawAt - 9,
            admittedAt: drawAt - 5,
            drawAt,
            settledAt: null,
            orderToAdmissionSec: 4,
            admissionToDrawSec: 5,
            drawToSettlementSec: null,
            orderToSettlementSec: null,
        });
    });

    it("preserves same-second observations and distinguishes time before and after the draw", () => {
        expect(
            quicknetOrderTiming(round, { order: at(-4), admission: at(-4), settlement: at(1) }),
        ).toMatchObject({
            orderToAdmissionSec: 0,
            admissionToDrawSec: 4,
            drawToSettlementSec: 1,
            orderToSettlementSec: 5,
        });
    });

    it("keeps millisecond dates and checks ordering before rounding to whole seconds", () => {
        expect(
            quicknetOrderTiming(round, {
                order: at(-0.25),
                admission: at(-0.5),
                settlement: at(1.5),
            }),
        ).toEqual({
            orderedAt: drawAt - 1,
            admittedAt: drawAt - 1,
            settledAt: drawAt + 1,
            drawAt,
            orderToAdmissionSec: null,
            admissionToDrawSec: 0,
            drawToSettlementSec: 1,
            orderToSettlementSec: 1,
        });
        expect(quicknetOrderTiming(round, { admission: at(0.5) }).admissionToDrawSec).toBeNull();
    });

    it("omits unavailable and reversed intervals without inferring timestamps", () => {
        for (const order of [new Date(0), new Date(NaN), new Date(-1), null, undefined])
            expect(quicknetOrderTiming(round, { order, admission: at(-1) })).toMatchObject({
                orderedAt: null,
                orderToAdmissionSec: null,
                admissionToDrawSec: 1,
            });
        expect(
            quicknetOrderTiming(round, { order: at(2), admission: at(1), settlement: at(-1) }),
        ).toMatchObject({
            orderToAdmissionSec: null,
            admissionToDrawSec: null,
            drawToSettlementSec: null,
            orderToSettlementSec: null,
        });
        expect(() => quicknetOrderTiming(0, {})).toThrow("Invalid Quicknet round");
    });
});

describe("Quicknet", () => {
    it("converts Unix seconds using the pinned schedule and picks a strictly future round", () => {
        expect(timeOfRound(1)).toBe(1692803367);
        expect(roundAt(1692803366)).toBe(0);
        const scheduled = timeOfRound(beacon.round);
        expect(roundAt(scheduled - 1)).toBe(beacon.round - 1);
        expect(roundAt(scheduled)).toBe(beacon.round);
        expect(roundAt(scheduled + 2)).toBe(beacon.round);
        expect(futureRound(scheduled - 2, 1)).toBe(beacon.round);
        expect(futureRound(scheduled - 2, 2)).toBe(beacon.round + 1);
        expect(() => timeOfRound(0)).toThrow(RangeError);
        expect(() => timeOfRound(Number.MAX_SAFE_INTEGER)).toThrow(RangeError);
        expect(() => roundAt(-1)).toThrow(RangeError);
        expect(() => futureRound(scheduled, -1)).toThrow(RangeError);
    });

    it.each(rounds)("verifies the published signature for round $round", (known) => {
        const bytes = Buffer.from(known.signature, "hex");
        expect(verifyQuicknet(known.round, bytes)).toBe(true);
        expect(verifyQuicknet(known.round, known.signature.toUpperCase())).toBe(true);
        expect(Buffer.from(quicknetRandomness(bytes)).toString("hex")).toBe(known.randomness);
        expect(verifyQuicknet(known.round + 1, bytes)).toBe(false);
        bytes[30] ^= 1;
        expect(verifyQuicknet(known.round, bytes)).toBe(false);
    });

    it("rejects malformed, truncated and zero proofs", () => {
        const bytes = Buffer.from(beacon.signature, "hex");
        bytes[0] ^= 0x80;
        expect(verifyQuicknet(0, beacon.signature)).toBe(false);
        expect(verifyQuicknet(beacon.round, bytes)).toBe(false);
        expect(verifyQuicknet(beacon.round, "c0" + "00".repeat(47))).toBe(false);
        expect(verifyQuicknet(beacon.round, "g0".repeat(48))).toBe(false);
        expect(verifyQuicknet(beacon.round, beacon.signature.slice(2))).toBe(false);
    });

    it("derives the exact digest across the supported slot range", () => {
        const proof = Buffer.from(beacon.signature, "hex");
        const domain = Buffer.from("coinflip/quicknet/v1");
        const ticket = Buffer.from(
            "0ac7bd9e1b9eb861ce57ec8d911d91142db33b2e7abc1d3e1933a7c3e8ca916ee803000001256c1c6b0086db974319aae26057295fea485ba31d",
            "hex",
        );
        const base = Buffer.concat([domain, proof, ticket]);
        for (const slot of [0, 5, 255]) {
            const expected = createHash("sha256")
                .update(Buffer.concat([base, Buffer.of(slot)]))
                .digest();
            expect(Buffer.from(deriveQuicknetDraw(proof, domain, ticket, slot))).toEqual(expected);
            expect(Buffer.from(deriveQuicknetDraw(beacon.signature, domain, ticket, slot))).toEqual(
                expected,
            );
        }
        expect(deriveQuicknetDraw(proof, Buffer.from("another-app/v1"), ticket, 0)).not.toEqual(
            deriveQuicknetDraw(proof, domain, ticket, 0),
        );
        for (const slot of [-1, 0.5, 256, NaN]) {
            expect(() => deriveQuicknetDraw(proof, domain, ticket, slot)).toThrow(RangeError);
        }
        expect(() => deriveQuicknetDraw(proof, new Uint8Array(), ticket, 0)).toThrow(RangeError);
        expect(() => deriveQuicknetDraw(new Uint8Array(), domain, ticket, 0)).toThrow(RangeError);
    });

    it("uses the first verified relay response, derives randomness and cancels slower relays", async () => {
        const stopped = vi.fn();
        const fetch = vi.fn<typeof globalThis.fetch>(async (url, init) => {
            if (String(url).startsWith("https://slow.example")) {
                return new Promise((_resolve, reject) => {
                    const signal = init?.signal;
                    signal?.addEventListener(
                        "abort",
                        () => {
                            stopped();
                            reject(signal.reason);
                        },
                        { once: true },
                    );
                });
            }
            if (String(url).startsWith("https://wrong.example")) {
                return Response.json({ ...beacon, round: beacon.round + 1 });
            }
            return Response.json({
                ...beacon,
                signature: beacon.signature.toUpperCase(),
                randomness: "supplied by relay",
            });
        });
        await expect(
            fetchRound(beacon.round, {
                fetch,
                relays: ["https://slow.example", "https://wrong.example", "https://valid.example/"],
            }),
        ).resolves.toEqual(beacon);
        expect(fetch).toHaveBeenCalledTimes(3);
        expect(fetch.mock.calls[2][0]).toBe(
            `https://valid.example/${QUICKNET.chainHash}/public/${beacon.round}`,
        );
        expect(stopped).toHaveBeenCalledOnce();
    });

    it("fails closed when the relay proof is unrelated and propagates caller cancellation", async () => {
        const fetch = vi.fn<typeof globalThis.fetch>(async () =>
            Response.json({ ...beacon, signature: rounds[1].signature }),
        );
        await expect(
            fetchRound(beacon.round, { fetch, relays: ["https://relay.example"] }),
        ).rejects.toThrow(`No verified Quicknet proof for round ${beacon.round}`);
        await expect(fetchRound(beacon.round, { fetch, relays: [] })).rejects.toThrow(
            /at least one/i,
        );
        await expect(
            fetchRound(beacon.round, { fetch, signal: AbortSignal.abort(new Error("stopped")) }),
        ).rejects.toThrow("stopped");
        expect(fetch).toHaveBeenCalledTimes(1);
    });
});

describe("waitForQuicknetRound", () => {
    const scheduled = timeOfRound(beacon.round) * 1000;
    const relays = ["https://relay.example"];
    const url = `${relays[0]}/${QUICKNET.chainHash}/public/${beacon.round}`;
    const storedProof = {
        version: 1,
        chainHash: QUICKNET.chainHash,
        round: beacon.round,
        signature: beacon.signature,
    };

    beforeEach(() => {
        vi.useFakeTimers({ now: scheduled - 1000 });
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    it("waits for the scheduled time and retries that round within the relay timeout", async () => {
        const timeout = vi.spyOn(AbortSignal, "timeout");
        const fetch = vi
            .fn<typeof globalThis.fetch>()
            .mockResolvedValueOnce(new Response(null, { status: 404 }))
            .mockResolvedValueOnce(Response.json({ ...beacon, randomness: "unchecked" }));
        const result = expect(
            waitForQuicknetRound(beacon.round, { fetch, relays, timeoutMs: 1800 }),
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

    it("fetches a past round immediately with a zero wait budget", async () => {
        vi.setSystemTime(scheduled + 1);
        const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json(beacon));
        await expect(
            waitForQuicknetRound(beacon.round, { fetch, relays, maxWaitMs: 0 }),
        ).resolves.toEqual(beacon);
        expect(fetch).toHaveBeenCalledExactlyOnceWith(url, { signal: expect.any(AbortSignal) });
    });

    it("waits for the round before returning the verified stored proof without relay I/O", async () => {
        const fetch = vi.fn<typeof globalThis.fetch>();
        const completed = vi.fn();
        const result = waitForQuicknetRound(beacon.round, {
            fetch,
            relays,
            maxWaitMs: 1000,
            proofRecord: { ...storedProof, randomness: "00".repeat(32) },
        }).then((proof) => {
            completed();
            return proof;
        });
        const verified = expect(result).resolves.toEqual(beacon);
        await vi.advanceTimersByTimeAsync(999);
        expect(completed).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        await verified;
        expect(completed).toHaveBeenCalledOnce();
        expect(fetch).not.toHaveBeenCalled();
    });

    it.each([
        ["missing", undefined],
        ["untrusted", "not a record"],
        ["wrong version", { ...storedProof, version: 2 }],
        ["wrong chain", { ...storedProof, chainHash: "00".repeat(32) }],
        ["wrong round", { ...storedProof, round: rounds[1].round, signature: rounds[1].signature }],
        ["tampered signature", { ...storedProof, signature: rounds[1].signature }],
    ])("uses the relay when the proof record is %s", async (_label, proofRecord) => {
        vi.setSystemTime(scheduled);
        const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json(beacon));
        await expect(
            waitForQuicknetRound(beacon.round, { fetch, relays, proofRecord }),
        ).resolves.toEqual(beacon);
        expect(fetch).toHaveBeenCalledExactlyOnceWith(url, { signal: expect.any(AbortSignal) });
    });

    it("respects disabled publication retries and rejects an invalid signature", async () => {
        vi.setSystemTime(scheduled);
        const fetch = vi
            .fn<typeof globalThis.fetch>()
            .mockResolvedValueOnce(new Response(null, { status: 404 }))
            .mockResolvedValueOnce(Response.json({ ...beacon, signature: rounds[1].signature }));
        await expect(
            waitForQuicknetRound(beacon.round, { fetch, relays, retryNotFound: false }),
        ).rejects.toThrow("No verified Quicknet proof");
        expect(fetch).toHaveBeenCalledOnce();
        await expect(waitForQuicknetRound(beacon.round, { fetch, relays })).rejects.toThrow(
            "No verified Quicknet proof",
        );
        expect(fetch.mock.calls.map(([request]) => request)).toEqual([url, url]);
    });

    it("rejects invalid rounds and wait limits before contacting a relay", async () => {
        const fetch = vi.fn<typeof globalThis.fetch>();
        await expect(waitForQuicknetRound(0, { fetch, relays })).rejects.toThrow(
            "Invalid Quicknet round",
        );
        for (const maxWaitMs of [NaN, -1, 0.5, 2 ** 31]) {
            await expect(
                waitForQuicknetRound(beacon.round, { fetch, relays, maxWaitMs }),
            ).rejects.toThrow(RangeError);
        }
        await expect(
            waitForQuicknetRound(beacon.round, {
                fetch,
                relays,
                maxWaitMs: 999,
                proofRecord: storedProof,
            }),
        ).rejects.toThrow(RangeError);
        vi.setSystemTime(scheduled - 30_001);
        await expect(waitForQuicknetRound(beacon.round, { fetch, relays })).rejects.toThrow(
            RangeError,
        );
        expect(fetch).not.toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(0);
    });

    it("preserves cancellation before and during the scheduled wait", async () => {
        const fetch = vi.fn<typeof globalThis.fetch>();
        const caller = new AbortController();
        const reason = new Error("Stopped");
        const options = { fetch, relays, signal: caller.signal, proofRecord: storedProof };
        const waiting = waitForQuicknetRound(beacon.round, options);
        const result = expect(waiting).rejects.toBe(reason);
        await vi.advanceTimersByTimeAsync(500);
        caller.abort(reason);
        await result;
        await expect(waitForQuicknetRound(beacon.round, options)).rejects.toBe(reason);
        expect(vi.getTimerCount()).toBe(0);
        await vi.advanceTimersByTimeAsync(1000);
        expect(fetch).not.toHaveBeenCalled();
    });
});
