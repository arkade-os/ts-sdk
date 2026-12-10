import { verifyCardSig } from "./canonical.ts";
import { indexMarketFromCard } from "./project.ts";
import {
    NETWORKS,
    marketPairKey,
    type Card,
    type IndexMarket,
    type IndexSolver,
    type Network,
    type NetworkIndex,
} from "./types.ts";
import { cardErrors, validateCard } from "./validate.ts";

/** One file from a registry's `solvers/<network>/` directory. */
export interface CardFile {
    file: string;
    raw: string;
}

export interface CardError {
    file: string;
    messages: string[];
}

export interface NetworkResult {
    network: Network;
    ok: boolean;
    errors: CardError[];
    index?: NetworkIndex;
    excluded?: string[];
}

const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** Validate one network's cards and flatten them into that network's sorted index. */
export function reduceNetwork(
    files: CardFile[],
    network: Network,
    meta: { generatedAt: number; commit: string },
): NetworkResult {
    const errors: CardError[] = [];
    const cards: Card[] = [];
    const seenNames = new Map<string, string>();

    for (const { file, raw } of [...files].sort((a, b) => compare(a.file, b.file))) {
        let parsed: unknown;
        try {
            parsed = JSON.parse(raw);
        } catch (e) {
            errors.push({ file, messages: [`invalid JSON: ${(e as Error).message}`] });
            continue;
        }
        const wellFormed = validateCard(parsed).ok;
        const messages = cardErrors(parsed, network);
        const card = parsed as Card;
        if (typeof card?.name === "string") {
            if (card.name !== file.replace(/\.json$/, "")) {
                messages.push(`name "${card.name}" does not match filename "${file}"`);
            }
            if (seenNames.has(card.name)) {
                messages.push(
                    `duplicate name "${card.name}" (also used by ${seenNames.get(card.name)})`,
                );
            } else if (wellFormed) {
                // A malformed card must not make a later valid card report a duplicate.
                seenNames.set(card.name, file);
            }
        }
        if (wellFormed && card.sig && !verifyCardSig(card)) {
            messages.push("sig does not verify against discovery_pubkey");
        }
        if (messages.length > 0) errors.push({ file, messages });
        else cards.push(card);
    }

    if (errors.length > 0) return { network, ok: false, errors };

    const markets: IndexMarket[] = [];
    const solvers: IndexSolver[] = [];
    const excluded: string[] = [];
    for (const card of cards) {
        if (card.discovery_pubkey) {
            solvers.push({
                name: card.name,
                discovery_pubkey: card.discovery_pubkey,
                ...(card.transports && { transports: card.transports }),
            });
        }
        for (const market of card.markets ?? []) {
            const projected = indexMarketFromCard(card, market);
            if (projected.ok) markets.push(projected.market);
            else excluded.push(projected.excluded);
        }
    }
    // Not the read order: "a-b.json" sorts before "a.json".
    solvers.sort((a, b) => compare(a.name, b.name));
    // A stable presentation order, not a ranking: with fee_flat, the cheapest market
    // depends on the traded size, which the index does not have.
    markets.sort((a, b) => {
        const [keyA, keyB] = [marketPairKey(a), marketPairKey(b)];
        if (keyA !== keyB) return keyA < keyB ? -1 : 1;
        if (a.fee_bps !== b.fee_bps) return a.fee_bps - b.fee_bps;
        return compare(a.solver, b.solver);
    });

    return {
        network,
        ok: true,
        errors: [],
        excluded,
        index: {
            version: 0,
            network,
            generated_at: meta.generatedAt,
            commit: meta.commit,
            markets,
            solvers,
        },
    };
}

/** Directories under `solvers/` that name no known network: typos or misplaced cards. */
export function unknownNetworks(dirs: string[]): string[] {
    return dirs.filter((dir) => !(NETWORKS as readonly string[]).includes(dir)).sort();
}
