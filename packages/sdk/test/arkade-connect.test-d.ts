import { expectTypeOf, it } from "vitest";
import { arkade } from "../src";

type Options = arkade.ArkadeConnectOptions;
const getInfo = async () => ({}) as any;

it("accepts each form on its own", () => {
    expectTypeOf({ service: { network: "bitcoin" as const } }).toExtend<Options>();
    expectTypeOf({ service: { operatorUrl: "http://localhost:7070" } }).toExtend<Options>();
    expectTypeOf({ arkade: { getInfo } }).toExtend<Options>();
});

it("rejects service together with arkade", () => {
    expectTypeOf({
        service: { network: "bitcoin" as const },
        arkade: { getInfo },
    }).not.toExtend<Options>();
});

it("rejects storage in the provider form", () => {
    expectTypeOf({
        arkade: { getInfo },
        storage: { contractRepository: {} as any },
    }).not.toExtend<Options>();
});

it("accepts a network one-liner only for a network with a hosted operator", () => {
    expectTypeOf({ network: "bitcoin" as const }).toExtend<arkade.OperatorConfig>();
    expectTypeOf({ network: "mutinynet" as const }).toExtend<arkade.OperatorConfig>();
    expectTypeOf({ network: "signet" as const }).toExtend<arkade.OperatorConfig>();
    expectTypeOf({ network: "regtest" as const }).not.toExtend<arkade.OperatorConfig>();
    expectTypeOf({ network: "testnet" as const }).not.toExtend<arkade.OperatorConfig>();
});

it("keeps ArkadeService and ResolvedArkadeService as deprecated aliases", () => {
    expectTypeOf<arkade.ArkadeService>().toEqualTypeOf<arkade.OperatorConfig>();
    expectTypeOf<arkade.ResolvedArkadeService>().toEqualTypeOf<arkade.ResolvedOperator>();
});
