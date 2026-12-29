import { describe, expect, it, vi } from "vitest";
import {
    getNetwork,
    InMemoryContractRepository,
    InMemoryWalletRepository,
    ReadonlyWallet,
    Wallet,
} from "../../src";
import { MessageBus } from "../../src/worker/messageBus";

describe("MessageBus default buildServices", () => {
    it.each([true, undefined])(
        "hands concurrentSpending=%s to the worker's wallet",
        async (concurrentSpending) => {
            const bus = new MessageBus(
                new InMemoryWalletRepository(),
                new InMemoryContractRepository(),
                {
                    messageHandlers: [],
                },
            );
            const create = vi.spyOn(Wallet, "create").mockResolvedValue({
                dispose: vi.fn(),
                network: getNetwork("regtest"),
            } as unknown as Wallet);

            await (bus as any).buildServices({
                wallet: { type: "single-key", privateKey: "15".repeat(32) },
                operatorUrl: "https://ark.example.test",
                concurrentSpending,
            });

            expect(create.mock.calls[0][0].concurrentSpending).toBe(concurrentSpending);
            create.mockRestore();
        },
    );

    it.each([1797843601, undefined])(
        "hands birthday=%s to the worker's wallets",
        async (birthday) => {
            const bus = new MessageBus(
                new InMemoryWalletRepository(),
                new InMemoryContractRepository(),
                {
                    messageHandlers: [],
                },
            );
            const network = getNetwork("regtest");
            const create = vi
                .spyOn(Wallet, "create")
                .mockResolvedValue({ dispose: vi.fn(), network } as unknown as Wallet);
            const readonlyCreate = vi
                .spyOn(ReadonlyWallet, "create")
                .mockResolvedValue({ dispose: vi.fn(), network } as unknown as ReadonlyWallet);

            await (bus as any).buildServices({
                wallet: { type: "single-key", privateKey: "15".repeat(32) },
                operatorUrl: "https://ark.example.test",
                birthday,
            });
            expect(create.mock.calls[0][0].birthday).toEqual(
                birthday === undefined ? undefined : new Date(birthday * 1000),
            );

            await (bus as any).buildServices({
                wallet: {
                    type: "readonly-single-key",
                    publicKey: "02".repeat(1) + "15".repeat(32),
                },
                operatorUrl: "https://ark.example.test",
                birthday,
            });
            expect(readonlyCreate.mock.calls[0][0].birthday).toEqual(
                birthday === undefined ? undefined : new Date(birthday * 1000),
            );
            create.mockRestore();
            readonlyCreate.mockRestore();
        },
    );
});
