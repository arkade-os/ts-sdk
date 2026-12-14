/**
 * The RFQ lockup against the real regtest stack: derive, register,
 * fund — and check the wallet then treats the lockup as owned-but-escrowed.
 *
 * This is `swap.test.ts`'s escrow test for the other corridor, and the reason
 * it needs its own stack: the unified HTLC emits SECONDS-typed
 * timelocks on all three unilateral tiers, and `unilateralClaimDelay` refuses a
 * server exit delay below 512s. See `packages/swap/.env.regtest.rfq`.
 */
import { beforeAll, describe, expect, it, vi } from "vitest";
import { execSync } from "child_process";
import { hex } from "@scure/base";
import { schnorr } from "@noble/curves/secp256k1.js";
import {
    ArkAddress,
    ArkadeContractHandler,
    EsploraProvider,
    InMemoryContractRepository,
    InMemoryWalletRepository,
    RestOperatorProvider,
    RestIndexerProvider,
    SingleKey,
    Wallet,
} from "@arkade-os/sdk";
import {
    SWAP_LOCKUP_CONTRACT_KIND,
    SWAP_LOCKUP_CONTRACT_LABEL,
    registerLockupContract,
    unilateralClaimDelay,
} from "../../src/protocol";
import { UNIFIED_HTLC_V1 } from "../../src/rfq-contract";
import { unifiedLightningSend } from "./unifiedLightningLockup";

const OPERATOR_URL = process.env.OPERATOR_URL ?? "http://localhost:7070";
const ESPLORA_API_URL = process.env.ESPLORA_URL ?? "http://localhost:3000/api";
const arkdExec = `docker exec -t ${process.env.REGTEST_CONTAINER_PREFIX ?? ""}arkd`;

const FAUCET_SATS = 30_000;
const LOCKUP_SATS = 1_000;

/** Same rule as rfq.ts's own, kept local so this suite stays self-contained. */
const xOnly = (key: Uint8Array): Uint8Array => {
    if (key.length === 32) return key;
    if (key.length !== 33 || (key[0] !== 0x02 && key[0] !== 0x03)) {
        throw new Error("not a compressed or x-only public key");
    }
    return key.slice(1);
};

const execCommand = (command: string): string => {
    const result = execSync(command, { encoding: "utf8" })
        .replace(/\r/g, "")
        .split("\n")
        .filter((line) => !line.includes("WARN"))
        .join("\n")
        .trim();
    if (result.startsWith("error:")) throw new Error(result);
    return result;
};

// expect.poll would do, but it refuses to run outside a test (the beforeAll
// faucet wait needs this too); vi.waitFor polls anywhere. vi.waitFor retries
// ANY throw until the deadline, so a real error from `fn` (stack down, HTTP
// 500) would burn the whole timeout: capture it, stop polling, rethrow at
// once — only a `false` (not ready yet) may spin.
const waitFor = (fn: () => Promise<boolean>, timeout = 30_000): Promise<void> => {
    let fatal: { err: unknown } | undefined;
    return vi
        .waitFor(
            async () => {
                if (fatal) return;
                let ready: boolean;
                try {
                    ready = await fn();
                } catch (err) {
                    fatal = { err };
                    return;
                }
                if (!ready) throw new Error("timeout in waitFor");
            },
            { timeout, interval: 500 },
        )
        .then(() => {
            if (fatal) throw fatal.err;
        });
};

const indexer = new RestIndexerProvider(OPERATOR_URL);
let wallet: Wallet;
let operatorPubkey: Uint8Array;
let claimDelay: number;
let hrp: string;

const NOW = () => Math.floor(Date.now() / 1000);
/** The solver's key: this side never signs with it, it only binds the script. */
const SOLVER = schnorr.getPublicKey(new Uint8Array(32).fill(7));
const RECEIVER_PK_SCRIPT = Uint8Array.from([0x51, 0x20, ...SOLVER]);
const PAYMENT_HASH = "ab".repeat(32);

beforeAll(async () => {
    wallet = await Wallet.create({
        identity: SingleKey.fromRandomBytes(),
        arkProvider: new RestOperatorProvider(OPERATOR_URL),
        onchainProvider: new EsploraProvider(ESPLORA_API_URL, {
            forcePolling: true,
            pollingInterval: 2000,
        }),
        storage: {
            walletRepository: new InMemoryWalletRepository(),
            contractRepository: new InMemoryContractRepository(),
        },
        settlementConfig: false,
    });

    const note = execCommand(`${arkdExec} arkd note --amount 200000`);
    execCommand(`${arkdExec} ark redeem-notes -n ${note} --password secret`);
    const address = await wallet.getAddress();
    execCommand(`${arkdExec} ark send --to ${address} --amount ${FAUCET_SATS} --password secret`);
    await waitFor(async () => (await wallet.getVtxos()).length > 0);

    const info = await wallet.getOperatorInfo();
    operatorPubkey = xOnly(hex.decode(info.signerPubkey));
    claimDelay = unilateralClaimDelay(Number(info.unilateralExitDelay));
    hrp = ArkAddress.decode(address).hrp;
}, 120_000);

describe("RFQ lockup registration (regtest)", () => {
    let swap: { script: ReturnType<typeof unifiedLightningSend>; address: string };
    let lockupScript: string;

    it("registers the lockup before the maker can fund it", async () => {
        const script = unifiedLightningSend(
            {
                solverPubkey: SOLVER,
                refundLocktime: NOW() + 24 * 3600,
                operatorPubkey,
                paymentHash: PAYMENT_HASH,
                claimDelay,
                refundWithoutReceiverDelay: Math.ceil((24 * 3600) / 512) * 512,
                senderPubkey: await wallet.identity.xOnlyPublicKey(),
                receiverPkScript: RECEIVER_PK_SCRIPT,
                refundPkScript: ArkAddress.decode(await wallet.getAddress()).pkScript,
            },
            LOCKUP_SATS,
        );
        swap = { script, address: script.address(hrp, operatorPubkey).encode() };
        lockupScript = hex.encode(script.pkScript);
        const manager = await wallet.getContractManager();
        await registerLockupContract(manager, swap.script, swap.address);

        // Nothing has been funded at this point in the test, which is the whole
        // property: the row exists first, so a persistence failure would have
        // thrown while the maker still held its coins.
        const [row] = await manager.getContracts({ script: lockupScript });
        expect(row).toBeDefined();
        expect(row?.type).toBe(ArkadeContractHandler.type);
        expect(row?.address).toBe(swap.address);
        expect(row?.label).toBe(SWAP_LOCKUP_CONTRACT_LABEL);
        expect(row?.metadata).toEqual({
            genericallySpendable: false,
            kind: SWAP_LOCKUP_CONTRACT_KIND,
            contractVersion: UNIFIED_HTLC_V1,
        });
    }, 120_000);

    it("escrows the funded lockup: owned and watched, never generically spendable", async () => {
        const fundingTxid = await wallet.send({
            address: swap.address,
            amount: LOCKUP_SATS,
        });

        await waitFor(async () => {
            const { vtxos } = await indexer.getVtxos({ scripts: [lockupScript] });
            return vtxos.some((v) => v.txid === fundingTxid);
        });

        // The funding tx also pays the maker's own change, so match the covenant
        // script too — by txid alone this picks up ordinary wallet money.
        const isLockup = (v: { txid: string; script: string }) =>
            v.txid === fundingTxid && v.script === lockupScript;
        // It syncs in through the contract row, which is what registration
        // bought: an unregistered script is not a script this wallet watches.
        await waitFor(async () => (await wallet.getVtxos()).some(isLockup));
        expect((await wallet.getSpendableVtxos()).some(isLockup)).toBe(false);

        const balance = await wallet.getBalance();
        expect(balance.settled + balance.preconfirmed).toBeGreaterThanOrEqual(LOCKUP_SATS);
        expect(balance.available).toBeLessThanOrEqual(FAUCET_SATS - LOCKUP_SATS);
    }, 120_000);

    it("takes the manager's backstop re-registration as a no-op", async () => {
        // `RfqSwapManager.ensureRegistered` still runs for records that predate
        // pre-funding registration; on a row that already exists it must not
        // throw, and must not rewrite what the funded row says.
        const manager = await wallet.getContractManager();
        const [before] = await manager.getContracts({ script: lockupScript });

        await registerLockupContract(manager, swap.script, swap.address);
        const [after] = await manager.getContracts({ script: lockupScript });
        expect(after).toEqual(before);
    }, 120_000);
});
