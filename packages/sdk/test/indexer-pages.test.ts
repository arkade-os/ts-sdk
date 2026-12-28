import { describe, expect, it } from "vitest";
import { indexerPages, type PageResponse } from "../src";

type Read = { rows: number[]; page?: PageResponse };

/** As arkd: index 0 serves page 1, and `next` stays on the last page. */
const arkd = (total: number) => {
    const asked: number[] = [];
    const read = async (pageIndex: number): Promise<Read> => {
        asked.push(pageIndex);
        const current = Math.max(pageIndex, 1);
        return { rows: [current], page: { current, next: Math.min(current + 1, total), total } };
    };
    return { asked, read };
};

const rowsOf = async (pages: AsyncGenerator<Read>): Promise<number[]> => {
    const rows: number[] = [];
    for await (const page of pages) rows.push(...page.rows);
    return rows;
};

describe("indexerPages, from the root", () => {
    it("reads every page the server reports, once each", async () => {
        const { asked, read } = arkd(3);
        expect(await rowsOf(indexerPages(read))).toEqual([1, 2, 3]);
        expect(asked).toEqual([0, 2, 3]);
    });

    it("stops after one read when the server reports a single page", async () => {
        const { asked, read } = arkd(1);
        expect(await rowsOf(indexerPages(read))).toEqual([1]);
        expect(asked).toEqual([0]);
    });

    it("stops after one read when the answer carries no page", async () => {
        const asked: number[] = [];
        const read = async (pageIndex: number): Promise<Read> => {
            asked.push(pageIndex);
            return { rows: [7] };
        };
        expect(await rowsOf(indexerPages(read))).toEqual([7]);
        expect(asked).toEqual([0]);
    });

    it("ends on a cursor that does not move, instead of asking for the same page again", async () => {
        const asked: number[] = [];
        const read = async (pageIndex: number): Promise<Read> => {
            asked.push(pageIndex);
            return { rows: [pageIndex], page: { current: 0, next: 0, total: 5 } };
        };
        await rowsOf(indexerPages(read));
        expect(asked).toEqual([0]);
    });

    it("throws when the pages never end, rather than returning a truncated read", async () => {
        const read = async (pageIndex: number): Promise<Read> => ({
            rows: [],
            page: { current: pageIndex, next: pageIndex + 1, total: Number.MAX_SAFE_INTEGER },
        });
        await expect(rowsOf(indexerPages(read))).rejects.toThrow("indexer paging does not end");
    });
});
