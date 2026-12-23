import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
    createDrandClient,
    DRAND_RELAYS,
    DrandProofUnavailableError,
    drandProofUrl,
    QUICKNET,
    type DrandFetchOptions,
} from "../src";
import { published, verifier } from "./published";

type Fetch = typeof globalThis.fetch;

const [beacon, next] = published.quicknet;
const relays = ["https://relay.example"];
const url = drandProofUrl(QUICKNET, beacon.round, relays[0]);
const retryNotFound = true;
const status = (code: number) => new Response(null, { status: code });
const padded = (length: number) => new Response(JSON.stringify(beacon).padEnd(length));
const fetchRound = (options: DrandFetchOptions) =>
    createDrandClient(QUICKNET, verifier()).fetchRound(beacon.round, { relays, ...options });

/** `AbortSignal.timeout` on the fake clock. */
function fakeDeadline() {
    const deadline = new AbortController();
    return vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
        setTimeout(() => deadline.abort(), ms);
        return deadline.signal;
    });
}

beforeEach(() => {
    vi.useFakeTimers({ now: 0 });
});

afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
});

it("returns the first proof that verifies and aborts the relays that are still open", async () => {
    const stopped = vi.fn();
    const answers: Record<string, () => Response | Promise<Response>> = {
        "wrong-round": () => Response.json({ ...beacon, round: next.round }),
        "wrong-proof": () => Response.json({ ...beacon, signature: next.signature }),
        failing: () => status(503),
        valid: () =>
            Response.json({
                ...beacon,
                signature: beacon.signature.toUpperCase(),
                randomness: "supplied by the relay",
            }),
    };
    const fetch = vi.fn<Fetch>(async (url, init) => {
        const answer = answers[new URL(String(url)).hostname];
        if (answer) return answer();
        return new Promise((_, reject) => {
            init?.signal?.addEventListener("abort", ({ target }) => {
                stopped();
                reject((target as AbortSignal).reason);
            });
        });
    });
    const hosts = ["slow", ...Object.keys(answers)];
    await expect(
        fetchRound({ fetch, relays: hosts.map((host) => `https://${host}/`) }),
    ).resolves.toEqual(beacon);
    expect(fetch.mock.calls.map(([url]) => url)).toEqual(
        hosts.map((host) => `https://${host}/${QUICKNET.chainHash}/public/${beacon.round}`),
    );
    expect(stopped).toHaveBeenCalledOnce();
});

it("asks drand's relays by default and names the round that none of them has", async () => {
    const fetch = vi.fn<Fetch>(async () => status(503));
    const error = await fetchRound({ fetch, relays: undefined }).catch((cause) => cause);
    expect(error).toBeInstanceOf(DrandProofUnavailableError);
    expect(error).toMatchObject({
        name: "DrandProofUnavailableError",
        round: beacon.round,
        message: `No verified drand proof for round ${beacon.round}`,
        cause: expect.any(AggregateError),
    });
    expect(fetch.mock.calls.map(([url]) => url)).toEqual(
        DRAND_RELAYS.map((relay) => drandProofUrl(QUICKNET, beacon.round, relay)),
    );
});

it("rejects an invalid round, an empty relay list and an aborted signal without a request", async () => {
    const fetch = vi.fn<Fetch>();
    const drand = createDrandClient(QUICKNET, verifier());
    await expect(drand.fetchRound(0, { fetch })).rejects.toThrow("Invalid drand round");
    await expect(fetchRound({ fetch, relays: [] })).rejects.toThrow(/at least one/i);
    const reason = new Error("Stopped");
    await expect(fetchRound({ fetch, signal: AbortSignal.abort(reason) })).rejects.toBe(reason);
    expect(fetch).not.toHaveBeenCalled();
});

it.each([
    [404, [0, 200, 600, 1400]],
    [425, [0, 800, 2400, 5600]],
])("asks a relay that answers %i again at %j ms", async (code, expected) => {
    const times: number[] = [];
    const fetch = vi.fn<Fetch>(async () => {
        times.push(Date.now());
        return times.length === 4 ? Response.json(beacon) : status(code);
    });
    const result = expect(fetchRound({ fetch, retryNotFound })).resolves.toEqual(beacon);
    await Promise.all([result, vi.advanceTimersByTimeAsync(5600)]);
    expect(times).toEqual(expected);
    const signal = expect.any(AbortSignal);
    const again = [url, { signal, redirect: "manual", cache: "no-store" }];
    expect(fetch.mock.calls.slice(1)).toEqual([again, again, again]);
});

it("gives up on an unpublished round after three retries", async () => {
    const fetch = vi.fn<Fetch>(async () => status(404));
    const result = expect(fetchRound({ fetch, retryNotFound })).rejects.toThrow(
        DrandProofUnavailableError,
    );
    await Promise.all([result, vi.advanceTimersByTimeAsync(2000)]);
    expect(fetch).toHaveBeenCalledTimes(4);
});

it.each([
    ["a 404 by default", () => status(404), undefined],
    ["a 503", () => status(503), true],
    ["a proof of another round", () => Response.json({ ...beacon, round: next.round }), true],
    ["a proof that does not verify", () => Response.json({ ...next, round: beacon.round }), true],
])("does not retry %s", async (_case, respond, retry) => {
    const fetch = vi.fn<Fetch>(async () => respond());
    const result = expect(fetchRound({ fetch, retryNotFound: retry })).rejects.toThrow(
        DrandProofUnavailableError,
    );
    await Promise.all([result, vi.advanceTimersByTimeAsync(2000)]);
    expect(fetch).toHaveBeenCalledOnce();
});

it.each([
    ["the default", 425, undefined, 2500, 3],
    ["the caller's", 404, 300, 300, 2],
])("counts retries against %s time budget", async (_case, code, timeoutMs, budget, requests) => {
    const deadline = fakeDeadline();
    const fetch = vi.fn<Fetch>(async () => status(code));
    const result = expect(fetchRound({ fetch, retryNotFound, timeoutMs })).rejects.toThrow(
        DrandProofUnavailableError,
    );
    await vi.advanceTimersByTimeAsync(budget);
    await result;
    await vi.advanceTimersByTimeAsync(5600);
    expect(deadline).toHaveBeenCalledExactlyOnceWith(budget);
    expect(fetch).toHaveBeenCalledTimes(requests);
});

it("stops another relay's retries once a proof verifies", async () => {
    const fetch = vi.fn<Fetch>(async (url) => {
        if (String(url).startsWith("https://missing")) return status(404);
        await new Promise((resolve) => setTimeout(resolve, 50));
        return Response.json(beacon);
    });
    const result = expect(
        fetchRound({ fetch, retryNotFound, relays: ["https://missing", ...relays] }),
    ).resolves.toEqual(beacon);
    await Promise.all([result, vi.advanceTimersByTimeAsync(50)]);
    await vi.advanceTimersByTimeAsync(1500);
    expect(fetch).toHaveBeenCalledTimes(2);
});

it("rethrows the caller's reason during a wait for publication", async () => {
    const fetch = vi.fn<Fetch>(async () => status(404));
    const caller = new AbortController();
    const reason = new Error("Stopped");
    const result = expect(fetchRound({ fetch, retryNotFound, signal: caller.signal })).rejects.toBe(
        reason,
    );
    setTimeout(() => caller.abort(reason), 50);
    await Promise.all([result, vi.advanceTimersByTimeAsync(50)]);
    await vi.advanceTimersByTimeAsync(1500);
    expect(fetch).toHaveBeenCalledOnce();
});

it("reads at most 4096 bytes, whatever length the relay advertises", async () => {
    await expect(fetchRound({ fetch: async () => padded(4096) })).resolves.toEqual(beacon);
    await expect(fetchRound({ fetch: async () => padded(4097) })).rejects.toThrow(
        DrandProofUnavailableError,
    );
    const cancel = vi.fn();
    const stream = new ReadableStream<Uint8Array>({
        start(controller) {
            controller.enqueue(new TextEncoder().encode(JSON.stringify(beacon).padEnd(4096)));
            controller.enqueue(Uint8Array.of(32));
        },
        cancel,
    });
    const fetch = async () => new Response(stream, { headers: { "Content-Length": "256" } });
    await expect(fetchRound({ fetch })).rejects.toThrow(DrandProofUnavailableError);
    expect(cancel).toHaveBeenCalledOnce();
});

it.each(["request", "body"])("stops waiting for a %s that ignores the signal", async (stage) => {
    const cancel = vi.fn();
    const fetch: Fetch = async () =>
        stage === "request"
            ? new Promise<never>(() => {})
            : new Response(new ReadableStream({ cancel }));
    const caller = new AbortController();
    const stopped = fetchRound({ fetch, signal: caller.signal });
    await vi.advanceTimersByTimeAsync(0);
    caller.abort(new Error("Stopped"));
    await expect(stopped).rejects.toBe(caller.signal.reason);
    fakeDeadline();
    const expired = expect(fetchRound({ fetch })).rejects.toThrow(DrandProofUnavailableError);
    await Promise.all([expired, vi.advanceTimersByTimeAsync(2500)]);
    expect(cancel).toHaveBeenCalledTimes(stage === "body" ? 2 : 0);
});

it("notices an abort while the first request starts", async () => {
    const caller = new AbortController();
    const reason = new Error("Stopped");
    const fetch = () => {
        caller.abort(reason);
        return new Promise<never>(() => {});
    };
    await expect(fetchRound({ fetch, signal: caller.signal })).rejects.toBe(reason);
});

it("prefers the caller's abort over a proof that arrives with it", async () => {
    const caller = new AbortController();
    const reason = new Error("Stopped");
    const stream = new ReadableStream<Uint8Array>(
        {
            pull(controller) {
                controller.enqueue(new TextEncoder().encode(JSON.stringify(beacon)));
                controller.close();
                queueMicrotask(() => caller.abort(reason));
            },
        },
        { highWaterMark: 0 },
    );
    await expect(
        fetchRound({ fetch: async () => new Response(stream), signal: caller.signal }),
    ).rejects.toBe(reason);
});
