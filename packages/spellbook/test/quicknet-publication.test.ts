import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createQuicknetVerifier, fetchRound, QuicknetProofUnavailableError } from "../src/quicknet";

const beacon = {
    round: 34739869,
    signature:
        "b4e8d7936bbd0a2b935855bc4bff29855c95ad2e4ec86d19474f959e518af12227cbf88be4cdd70c22d7752ed4e22438",
    randomness: "b094366724aaa3f95d3d5ece2e7734615fed4a115bf3ba75510cdada9e30d6ce",
};
const relays = ["https://first.example"];
const retryNotFound = true;
const missing = () => new Response(null, { status: 404 });

describe("Quicknet publication", () => {
    beforeEach(() => {
        vi.useFakeTimers({ now: 0 });
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    it("retries an unpublished round at 200, 600 and 1400 ms before verifying it", async () => {
        const times: number[] = [];
        const fetch = vi.fn<typeof globalThis.fetch>(async () => {
            times.push(Date.now());
            return times.length === 4 ? Response.json(beacon) : missing();
        });
        const result = expect(
            fetchRound(beacon.round, { fetch, relays, retryNotFound }),
        ).resolves.toEqual(beacon);
        await Promise.all([result, vi.advanceTimersByTimeAsync(1400)]);
        expect(times).toEqual([0, 200, 600, 1400]);
    });

    it("waits for the same future beacon on HTTP 425 without extra requests", async () => {
        const times: number[] = [];
        const fetch = vi.fn<typeof globalThis.fetch>(async (url) => {
            expect(String(url)).toMatch(new RegExp("/public/" + beacon.round + "$"));
            times.push(Date.now());
            return times.length === 4 ? Response.json(beacon) : new Response(null, { status: 425 });
        });
        const result = expect(
            fetchRound(beacon.round, {
                fetch,
                relays,
                retryNotFound,
                timeoutMs: 8500,
            }),
        ).resolves.toEqual(beacon);
        await Promise.all([result, vi.advanceTimersByTimeAsync(5600)]);
        expect(times).toEqual([0, 800, 2400, 5600]);
    });

    it("caps attempts for an unpublished round", async () => {
        const fetch = vi.fn<typeof globalThis.fetch>(async () => missing());
        const failure = createQuicknetVerifier()
            .fetchRound(beacon.round, { fetch, relays, retryNotFound })
            .catch((cause: unknown) => cause);
        await vi.advanceTimersByTimeAsync(2000);
        const cause = await failure;
        expect(cause).toBeInstanceOf(QuicknetProofUnavailableError);
        expect(cause).toMatchObject({
            name: "QuicknetProofUnavailableError",
            round: beacon.round,
            message: `No verified Quicknet proof for round ${beacon.round}`,
            cause: expect.any(AggregateError),
        });
        expect(fetch).toHaveBeenCalledTimes(4);
    });

    it("returns a verified proof and cancels the other relay's publication wait", async () => {
        const signals: Array<AbortSignal | null | undefined> = [];
        const fetch = vi.fn<typeof globalThis.fetch>(async (url, init) => {
            if (String(url).startsWith(relays[0])) {
                signals.push(init?.signal);
                return missing();
            }
            await new Promise((resolve) => setTimeout(resolve, 50));
            return Response.json(beacon);
        });
        const result = expect(
            createQuicknetVerifier().fetchRound(beacon.round, {
                fetch,
                relays: [...relays, "https://second.example"],
                retryNotFound,
            }),
        ).resolves.toEqual(beacon);
        await Promise.all([result, vi.advanceTimersByTimeAsync(50)]);
        await vi.advanceTimersByTimeAsync(1500);
        expect(signals).toHaveLength(1);
        expect(signals[0]?.aborted).toBe(true);
    });

    it("propagates caller cancellation during a publication wait", async () => {
        const fetch = vi.fn<typeof globalThis.fetch>(async () => missing());
        const caller = new AbortController();
        const reason = new Error("Caller stopped waiting");
        const result = expect(
            fetchRound(beacon.round, { fetch, relays, retryNotFound, signal: caller.signal }),
        ).rejects.toBe(reason);
        setTimeout(() => caller.abort(reason), 50);
        await Promise.all([result, vi.advanceTimersByTimeAsync(50)]);
        await vi.advanceTimersByTimeAsync(1500);
        expect(fetch).toHaveBeenCalledOnce();
    });

    it("stops a persistent HTTP 425 at the default deadline before the last retry", async () => {
        const timeout = new AbortController();
        const deadline = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
            setTimeout(() => timeout.abort(), ms);
            return timeout.signal;
        });
        const fetch = vi.fn<typeof globalThis.fetch>(
            async () => new Response(null, { status: 425 }),
        );
        const result = expect(
            fetchRound(beacon.round, { fetch, relays, retryNotFound }),
        ).rejects.toThrow(QuicknetProofUnavailableError);
        await vi.advanceTimersByTimeAsync(2500);
        await result;
        await vi.advanceTimersByTimeAsync(3200);
        expect(deadline).toHaveBeenCalledExactlyOnceWith(2500);
        expect(fetch).toHaveBeenCalledTimes(3);
    });

    it("uses the original timeout across publication attempts", async () => {
        const timeout = new AbortController();
        const timeoutSignal = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
            setTimeout(() => timeout.abort(), ms);
            return timeout.signal;
        });
        const fetch = vi.fn<typeof globalThis.fetch>(async () => missing());
        const result = expect(
            fetchRound(beacon.round, { fetch, relays, retryNotFound, timeoutMs: 300 }),
        ).rejects.toThrow(QuicknetProofUnavailableError);
        await vi.advanceTimersByTimeAsync(1500);
        await result;
        expect(timeoutSignal).toHaveBeenCalledExactlyOnceWith(300);
        expect(fetch).toHaveBeenCalledTimes(2);
    });

    it("accepts a proof at the 4096-byte limit", async () => {
        const fetch = async () => new Response(JSON.stringify(beacon).padEnd(4096));
        await expect(fetchRound(beacon.round, { fetch, relays })).resolves.toMatchObject(beacon);
    });

    it("cancels oversized streams even when the advertised size is smaller", async () => {
        const cancel = vi.fn();
        const stream = new ReadableStream<Uint8Array>({
            start(controller) {
                controller.enqueue(new TextEncoder().encode(JSON.stringify(beacon).padEnd(4096)));
                controller.enqueue(Uint8Array.of(32));
            },
            cancel,
        });
        const fetch = async () => new Response(stream, { headers: { "Content-Length": "256" } });
        await expect(fetchRound(beacon.round, { fetch, relays })).rejects.toThrow(
            QuicknetProofUnavailableError,
        );
        expect(cancel).toHaveBeenCalledOnce();
    });

    it("still verifies the same round from another relay after an oversized reply", async () => {
        const fetch = vi
            .fn<typeof globalThis.fetch>()
            .mockResolvedValueOnce(new Response(JSON.stringify(beacon).padEnd(4097)))
            .mockResolvedValueOnce(Response.json(beacon));
        await expect(
            fetchRound(beacon.round, { fetch, relays: ["a", "b"] }),
        ).resolves.toMatchObject(beacon);
        expect(fetch).toHaveBeenCalledTimes(2);
    });

    it.each(["request", "body"] as const)("bounds an uncooperative relay %s", async (stage) => {
        const timeout = new AbortController();
        const caller = new AbortController();
        vi.spyOn(AbortSignal, "timeout").mockReturnValue(timeout.signal);
        const hanging = new Promise<never>(() => {});
        const cancel = vi.fn();
        const fetch = async () =>
            stage === "request" ? hanging : new Response(new ReadableStream({ cancel }));
        const stopped = fetchRound(beacon.round, { fetch, relays, signal: caller.signal });
        await vi.advanceTimersByTimeAsync(0);
        caller.abort(new Error("Relay stopped"));
        await expect(stopped).rejects.toBe(caller.signal.reason);
        const expired = fetchRound(beacon.round, { fetch, relays });
        await vi.advanceTimersByTimeAsync(0);
        timeout.abort();
        await expect(expired).rejects.toThrow(QuicknetProofUnavailableError);
        if (stage === "body") expect(cancel).toHaveBeenCalledTimes(2);
    });

    it("preserves caller cancellation racing with a verified response", async () => {
        const caller = new AbortController();
        const reason = new Error("Caller stopped waiting");
        const reply = new Response(
            new ReadableStream<Uint8Array>(
                {
                    pull(controller) {
                        controller.enqueue(new TextEncoder().encode(JSON.stringify(beacon)));
                        controller.close();
                        queueMicrotask(() => caller.abort(reason));
                    },
                },
                { highWaterMark: 0 },
            ),
        );
        await expect(
            fetchRound(beacon.round, {
                fetch: async () => reply,
                relays,
                signal: caller.signal,
            }),
        ).rejects.toBe(reason);
    });

    it.each([
        ["a 404 by default", missing, false],
        ["a 503 with retries enabled", () => new Response(null, { status: 503 }), true],
        [
            "an invalid proof with retries enabled",
            () =>
                Response.json({
                    ...beacon,
                    signature: "c0" + "00".repeat(47),
                }),
            true,
        ],
    ] as const)("makes a single request for %s", async (_case, respond, retry) => {
        const fetch = vi.fn<typeof globalThis.fetch>(async () => respond());
        const result = expect(
            fetchRound(beacon.round, { fetch, relays, ...(retry ? { retryNotFound } : {}) }),
        ).rejects.toThrow("No verified Quicknet proof");
        await vi.advanceTimersByTimeAsync(1500);
        await result;
        expect(fetch).toHaveBeenCalledOnce();
    });
});
