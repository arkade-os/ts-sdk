import { arkade, type OnchainProvider, type Outpoint, timelockToSequence } from "@arkade-os/sdk";
import { UserError } from "./cli";

/** A leaf the operator does not co-sign; `csv`, `cltv` and `signers` are the leaf's placeholders. */
export interface ExitPath {
    function: string;
    leaf: string;
    csv?: string;
    cltv?: string;
    signers: string[];
}

const OPERATOR = /^<(SERVER_KEY|OPERATOR_KEY)(:.*)?>$/;
const EMULATOR = /^<EMULATOR_KEY:.*>$/;
const TIMELOCKS: Record<string, "csv" | "cltv"> = {
    OP_CHECKSEQUENCEVERIFY: "csv",
    OP_CHECKLOCKTIMEVERIFY: "cltv",
};

/**
 * The leaves that need neither the operator's nor the emulator's key.
 * ponytail: a token heuristic, so a key pushed through a computed expression is missed; the
 * upgrade is a compiler-emitted exit flag.
 */
export function exitPaths(artifact: arkade.CompilerArtifact): ExitPath[] {
    const paths: ExitPath[] = [];
    for (const group of artifact.functions) {
        for (const { name, asm } of group.leaves) {
            if (asm.some((t) => OPERATOR.test(t) || EMULATOR.test(t))) continue;
            const path: ExitPath = { function: group.name, leaf: name, signers: [] };
            asm.forEach((t, i) => {
                const op = asm[i + 1];
                if (TIMELOCKS[op]) path[TIMELOCKS[op]] = t;
                else if (op === "OP_CHECKSIG" || op === "OP_CHECKSIGVERIFY") path.signers.push(t);
            });
            paths.push(path);
        }
    }
    return paths;
}

const SECONDS_FLAG = 1 << 22;
const plural = (n: number, unit: string) => `${n} more ${unit}${n === 1 ? "" : "s"}`;

/**
 * What still keeps `path` from being spent on the coin at `outpoint`, empty when nothing does.
 * `csv` is a BIP68 sequence; `cltv` a height below 500,000,000, else a unix time.
 */
export async function exitReadiness(
    onchain: OnchainProvider,
    outpoint: Outpoint,
    path: ExitPath,
    resolved: { csv?: number; cltv?: number },
): Promise<string[]> {
    const status = await onchain.getTxStatus(outpoint.txid).catch(() => undefined);
    if (!status?.confirmed) return ["not on chain yet: run arkade unroll <Contract>"];
    // The tip's `time` is its median time past, which is what both time rules compare against.
    const tip = await onchain.getChainTip();
    const reasons: string[] = [];
    const { csv, cltv } = resolved;
    if (csv !== undefined) {
        const value = csv & 0xffff;
        if (csv & SECONDS_FLAG) {
            const mtp = await onchain.getMedianTimePast?.(status.blockHeight - 1);
            if (mtp === undefined) {
                reasons.push(
                    `${path.leaf} waits ${value * 512} seconds and the onchain provider gives no median time to check it`,
                );
            } else if (tip.time - mtp < value * 512) {
                const left = value * 512 - (tip.time - mtp);
                reasons.push(`${plural(left, "second")} until ${path.leaf}'s delay has passed`);
            }
        } else {
            const left = value - (tip.height - status.blockHeight + 1);
            if (left > 0)
                reasons.push(`${plural(left, "block")} until ${path.leaf}'s delay has passed`);
        }
    }
    if (cltv !== undefined) {
        if (cltv < 500_000_000) {
            if (tip.height < cltv)
                reasons.push(`${plural(cltv - tip.height, "block")} until height ${cltv}`);
        } else if (tip.time <= cltv) {
            reasons.push(`${plural(cltv - tip.time + 1, "second")} until time ${cltv}`);
        }
    }
    return reasons;
}

/** `path`'s delays as numbers: a param from the record's variables, the operator's from its info. */
export function resolveDelays(
    path: ExitPath,
    variables: Record<string, string>,
    operatorExitDelay: bigint,
): { csv?: number; cltv?: number } {
    const value = (token: string): number => {
        if (/^\d+$/.test(token)) return Number(token);
        const name = token.slice(1, -1);
        if (name === "OPERATOR_EXIT_DELAY" || name === "SERVER_EXIT_DELAY") {
            const seconds = operatorExitDelay >= 512n;
            return timelockToSequence({
                type: seconds ? "seconds" : "blocks",
                value: operatorExitDelay,
            });
        }
        const hex = variables[name];
        if (hex === undefined)
            throw new UserError(`${path.leaf} waits on ${token}, which the record does not set`);
        return Number(arkade.BigNum.decode(Buffer.from(hex, "hex")));
    };
    return {
        ...(path.csv && { csv: value(path.csv) }),
        ...(path.cltv && { cltv: value(path.cltv) }),
    };
}

// What a delay waits for as consensus reads it: BIP68 for a CSV, BIP65 for a CLTV.
function relative(sequence: number): string {
    if (sequence < 0) return "never: a negative delay fails";
    if (Math.floor(sequence / 2 ** 31) % 2 === 1) return "none: the disable flag is set";
    const value = sequence & 0xffff;
    return sequence & SECONDS_FLAG ? `${value * 512} seconds` : `${value} blocks`;
}
const absolute = (locktime: number) =>
    locktime < 0
        ? "never: a negative lock fails"
        : locktime < 500_000_000
          ? `height ${locktime}`
          : `time ${new Date(locktime * 1000).toISOString()}`;

/** One line per exit path, naming the record's param behind each signer key and each delay. */
export function describeExits(
    paths: ExitPath[],
    variables: Record<string, string>,
    operatorExitDelay: bigint,
): string[] {
    if (paths.length === 0) return ["no unilateral exit path"];
    return paths.map((p) => {
        const signers = p.signers.map((s) => {
            const key = variables[s.slice(1, -1)];
            return key ? `${s.slice(1, -1)} (${key.slice(2)})` : s;
        });
        const { csv, cltv } = resolveDelays(p, variables, operatorExitDelay);
        const waits = [
            p.csv && `older ${p.csv} (${relative(csv as number)})`,
            p.cltv && `after ${p.cltv} (${absolute(cltv as number)})`,
        ].filter(Boolean);
        return `exit ${p.function}: ${waits.join(", ") || "no delay"}; signed by ${signers.join(", ") || "nobody"}`;
    });
}
