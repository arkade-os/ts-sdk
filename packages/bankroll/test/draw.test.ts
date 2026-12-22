import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { deriveDraw, orderTiming } from "../src";

const quicknet =
    "b4e8d7936bbd0a2b935855bc4bff29855c95ad2e4ec86d19474f959e518af12227cbf88be4cdd70c22d7752ed4e22438";
const evmnet =
    "0da66d02924dc2a9ae06fe60b5239afba88d0d839fab40c57f40d0f56336fa220d4619940f87043a239eb80bc266c12606cbc158fc34f2d46f685f393f595f32";

describe("deriveDraw", () => {
    it.each([
        ["Quicknet", quicknet],
        ["EVMnet", evmnet],
    ])("derives the exact %s digest across the supported slot range", (_chain, signature) => {
        const proof = Buffer.from(signature, "hex");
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
            expect(Buffer.from(deriveDraw(proof, domain, ticket, slot))).toEqual(expected);
            expect(Buffer.from(deriveDraw(signature, domain, ticket, slot))).toEqual(expected);
        }
        expect(deriveDraw(proof, Buffer.from("another-app/v1"), ticket, 0)).not.toEqual(
            deriveDraw(proof, domain, ticket, 0),
        );
        for (const slot of [-1, 0.5, 256, NaN]) {
            expect(() => deriveDraw(proof, domain, ticket, slot)).toThrow(RangeError);
        }
        expect(() => deriveDraw(proof, new Uint8Array(), ticket, 0)).toThrow(RangeError);
        for (const size of [0, 47, 49, 63, 65]) {
            expect(() => deriveDraw(new Uint8Array(size), domain, ticket, 0)).toThrow(/48 or 64/);
        }
    });
});

describe("orderTiming", () => {
    const drawAt = 1797074751;
    const at = (offset: number) => new Date((drawAt + offset) * 1000);

    it("separates indexed admission and scheduled draw from pending settlement", () => {
        expect(orderTiming(drawAt, { order: at(-9), admission: at(-5) })).toEqual({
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
            orderTiming(drawAt, { order: at(-4), admission: at(-4), settlement: at(1) }),
        ).toMatchObject({
            orderToAdmissionSec: 0,
            admissionToDrawSec: 4,
            drawToSettlementSec: 1,
            orderToSettlementSec: 5,
        });
    });

    it("keeps millisecond dates and checks ordering before rounding to whole seconds", () => {
        expect(
            orderTiming(drawAt, {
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
        expect(orderTiming(drawAt, { admission: at(0.5) }).admissionToDrawSec).toBeNull();
    });

    it("omits unavailable and reversed intervals without inferring timestamps", () => {
        const text = "2026-12-22T00:00:00Z" as never;
        for (const order of [new Date(0), new Date(NaN), new Date(-1), text, null, undefined])
            expect(orderTiming(drawAt, { order, admission: at(-1) })).toMatchObject({
                orderedAt: null,
                orderToAdmissionSec: null,
                admissionToDrawSec: 1,
            });
        expect(
            orderTiming(drawAt, { order: at(2), admission: at(1), settlement: at(-1) }),
        ).toMatchObject({
            orderToAdmissionSec: null,
            admissionToDrawSec: null,
            drawToSettlementSec: null,
            orderToSettlementSec: null,
        });
        for (const invalid of [0, -1, 1.5, NaN])
            expect(() => orderTiming(invalid, {})).toThrow("Invalid draw time");
    });
});
