export function isRound(round: number): boolean {
    return Number.isSafeInteger(round) && round >= 1;
}
