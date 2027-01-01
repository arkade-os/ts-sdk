import { describe, it, expect, vi } from "vitest";
import { PaymentRouter, AmbiguousRouteError, RailUnavailableError } from "../../src/payment/router";
import type { PaymentRail, PaymentRequest, RouterContext } from "../../src/payment/types";

/** A fake rail with no Wallet dependency — exercises the registry/ranking only. */
const rail = (id: string, matches: boolean, avail = true): PaymentRail => ({
    id,
    match: () => matches,
    available: () => avail,
    quote: async () => ({
        railId: id,
        amount: 1,
        fee: 0,
        total: 1,
        send: async () => ({ id, status: "pending" }) as any,
    }),
});

const ctx: RouterContext = { wallet: {} as any, prefs: {} };

describe("PaymentRouter", () => {
    it("ranks matching+available rails by priority", async () => {
        const r = new PaymentRouter(ctx)
            .use(rail("onchain", true))
            .use(rail("ark", true))
            .use(rail("lightning", true));
        const opts = await r.options(
            { raw: "bitcoin:x?ark=a&lightning=l" },
            { priority: ["ark", "lightning", "onchain"] },
        );
        expect(opts.map((o) => o.railId)).toEqual(["ark", "lightning", "onchain"]);
    });

    it("places unlisted rails after listed ones (stable)", async () => {
        const r = new PaymentRouter(ctx)
            .use(rail("vendor:x", true))
            .use(rail("ark", true))
            .use(rail("onchain", true));
        const opts = await r.options({ raw: "x" }, { priority: ["ark"] });
        expect(opts.map((o) => o.railId)).toEqual(["ark", "vendor:x", "onchain"]);
    });

    it("drops non-matching + unavailable + disabled rails", async () => {
        const r = new PaymentRouter(ctx)
            .use(rail("ark", true))
            .use(rail("lightning", false)) // does not match
            .use(rail("onchain", true, false)); // not available
        const opts = await r.options({ raw: "x" }, { disabled: ["onchain"] });
        expect(opts.map((o) => o.railId)).toEqual(["ark"]);
    });

    it("route() returns the top-ranked option's quote (default tieBreak first)", async () => {
        const r = new PaymentRouter(ctx).use(rail("onchain", true)).use(rail("ark", true));
        const quote = await r.route({ raw: "x" }, { priority: ["ark", "onchain"] });
        expect(quote.railId).toBe("ark");
    });

    it("tries the next ranked quote only when a rail declines", async () => {
        const first = rail("first", true);
        const declined = new RailUnavailableError("unsupported route");
        first.quote = vi.fn().mockRejectedValue(declined);
        const last = rail("last", true);
        const unused = vi.spyOn(last, "quote");
        const r = new PaymentRouter(ctx).use(last).use(rail("second", true)).use(first);
        const prefs = { priority: ["first", "second"] };
        const req = { raw: "x" };
        expect((await r.route(req, prefs)).railId).toBe("second");
        expect(first.quote).toHaveBeenCalledOnce();
        await expect((await r.options(req, prefs))[0].quote()).rejects.toBe(declined);
        expect(unused).not.toHaveBeenCalled();
    });

    it("propagates ordinary quote errors without trying another rail", async () => {
        const first = rail("first", true);
        const failure = new Error("invalid quote");
        first.quote = vi.fn().mockRejectedValue(failure);
        const next = rail("next", true);
        const unused = vi.spyOn(next, "quote");
        const r = new PaymentRouter(ctx).use(first).use(next);
        await expect(r.route({ raw: "x" })).rejects.toBe(failure);
        expect(unused).not.toHaveBeenCalled();
    });

    it("returns the last refusal when every eligible rail declines", async () => {
        const first = rail("first", true);
        const last = rail("last", true);
        const failure = new RailUnavailableError("last");
        first.quote = vi.fn().mockRejectedValue(new RailUnavailableError("first"));
        last.quote = vi.fn().mockRejectedValue(failure);
        const r = new PaymentRouter(ctx).use(first).use(last);
        await expect(r.route({ raw: "x" })).rejects.toBe(failure);
    });

    it("route() throws when no rail matches", async () => {
        const r = new PaymentRouter(ctx).use(rail("ark", false));
        await expect(r.route({ raw: "x" })).rejects.toThrow(/no rail/i);
    });

    it("route() throws AmbiguousRouteError when require-choice and >1 option", async () => {
        const r = new PaymentRouter(ctx).use(rail("ark", true)).use(rail("lightning", true));
        await expect(r.route({ raw: "x" }, { tieBreak: "require-choice" })).rejects.toThrow(
            AmbiguousRouteError,
        );
    });

    it("remove() and use()-overwrite by id (registry semantics)", async () => {
        const r = new PaymentRouter(ctx)
            .use(rail("ark", true))
            .use(rail("ark", false)) // overwrite: same id now does not match
            .use(rail("onchain", true));
        r.remove("onchain");
        const opts = await r.options({ raw: "x" });
        expect(opts.map((o) => o.railId)).toEqual([]);
    });

    it("passes the request (with amount) to available()", async () => {
        let seen: PaymentRequest | undefined;
        const probe: PaymentRail = {
            id: "probe",
            match: () => true,
            available: (req) => {
                seen = req;
                return true;
            },
            quote: async () => ({
                railId: "probe",
                amount: 1,
                fee: 0,
                total: 1,
                send: async () => ({ id: "probe", status: "pending" }) as any,
            }),
        };
        await new PaymentRouter(ctx).use(probe).options({ raw: "x", amount: 4242 });
        expect(seen).toEqual({ raw: "x", amount: 4242 });
    });

    it("drops a rail whose available() throws, keeping the next-priority rail", async () => {
        const boom: PaymentRail = {
            id: "boom",
            match: () => true,
            available: () => {
                throw new Error("boltz unreachable");
            },
            quote: async () => ({
                railId: "boom",
                amount: 1,
                fee: 0,
                total: 1,
                send: async () => ({ id: "boom", status: "pending" }) as any,
            }),
        };
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        const r = new PaymentRouter(ctx).use(boom).use(rail("ark", true));
        const opts = await r.options({ raw: "x" }, { priority: ["boom", "ark"] });
        expect(opts.map((o) => o.railId)).toEqual(["ark"]);
        // The drop is warned, so a rail broken by a bug is diagnosable.
        expect(warn).toHaveBeenCalledWith(
            expect.stringContaining('"boom"'),
            expect.any(Error) as Error,
        );
        warn.mockRestore();
    });
});
