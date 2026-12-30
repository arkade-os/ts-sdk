import type {
    PaymentRail,
    PaymentOption,
    PaymentRequest,
    RouterPreferences,
    RouterContext,
    RouteQuote,
} from "./types";

/** A rail can decline at quote time, before committing funds, so the router can try another rail. */
export class RailUnavailableError extends Error {
    override readonly name = "RailUnavailableError";
}

/** Thrown by `route()` when several options survive and `tieBreak` is
 *  `"require-choice"` — the app must disambiguate via `options()`. */
export class AmbiguousRouteError extends Error {
    constructor(public readonly railIds: string[]) {
        super(`ambiguous route: ${railIds.join(", ")}`);
        this.name = "AmbiguousRouteError";
    }
}

/**
 * Registry-based payment router. Holds id-keyed {@link PaymentRail} entries
 * (mirroring `ActivityRegistry`): `use()` overwrites by id, `remove()` deletes.
 * It operates on a {@link PaymentRequest} (raw target + optional amount) —
 * rails self-extract their target via the shared helpers, and `available()`
 * gates on the amount. `options()` returns every matching+available rail ranked
 * by preferences. {@link PaymentRouter.route} requests quotes in that order.
 */
export class PaymentRouter {
    private readonly rails = new Map<string, PaymentRail>();

    constructor(private readonly ctx: RouterContext) {}

    /** Register a rail (or overwrite one with the same id). */
    use(rail: PaymentRail): this {
        this.rails.set(rail.id, rail);
        return this;
    }

    /** Remove a rail by id. */
    remove(id: string): this {
        this.rails.delete(id);
        return this;
    }

    /** Rails matching `req`, filtered by `disabled`/`available()`, ranked by
     *  `priority` (unlisted rails keep insertion order, after listed ones). */
    async options(req: PaymentRequest, prefs?: RouterPreferences): Promise<PaymentOption[]> {
        const merged = { ...this.ctx.prefs, ...prefs };
        const ctx: RouterContext = { ...this.ctx, prefs: merged };

        const matched = [...this.rails.values()].filter(
            (rail) => !merged.disabled?.includes(rail.id) && rail.match(req, ctx),
        );

        const available = (
            await Promise.all(
                matched.map(async (rail) => {
                    try {
                        return ((await rail.available?.(req, ctx)) ?? true) ? rail : null;
                    } catch (e) {
                        // An availability-check failure (e.g. a counterparty
                        // unreachable) drops the rail, never the router.
                        // Warn so a rail broken by a bug does not vanish silently.
                        console.warn(`payment rail "${rail.id}": available() threw`, e);
                        return null;
                    }
                }),
            )
        ).filter((rail): rail is PaymentRail => rail !== null);

        const rank = (id: string): number => {
            const i = merged.priority?.indexOf(id) ?? -1;
            return i < 0 ? Number.MAX_SAFE_INTEGER : i;
        };
        available.sort((a, b) => rank(a.id) - rank(b.id));

        return available.map((rail) => ({
            railId: rail.id,
            quote: () => rail.quote(req, ctx),
        }));
    }

    /** Try the next ranked quote only on {@link RailUnavailableError}. If all decline, throw
     *  the last refusal. With `tieBreak: "require-choice"`, multiple options still throw
     *  {@link AmbiguousRouteError} before any quote. */
    async route(req: PaymentRequest, prefs?: RouterPreferences): Promise<RouteQuote> {
        const options = await this.options(req, prefs);
        const tieBreak = { ...this.ctx.prefs, ...prefs }.tieBreak ?? "first";
        if (tieBreak === "require-choice" && options.length > 1) {
            throw new AmbiguousRouteError(options.map((o) => o.railId));
        }
        let lastRefusal: RailUnavailableError | undefined;
        for (const option of options) {
            try {
                return await option.quote();
            } catch (error) {
                if (!(error instanceof RailUnavailableError)) throw error;
                lastRefusal = error;
            }
        }
        throw lastRefusal ?? new Error(`no rail for: ${req.raw}`);
    }
}
