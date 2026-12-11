// `arkade deploy` runs this with --network and --account resolved: the account deploying
// (--account, else dev0 on regtest) is the buyer, which funds the escrow. On regtest the seller is the dev account dev2; elsewhere set
// SELLER_KEY to the descriptor the seller's `arkade account key` prints, and SELLER_ADDRESS to the
// seller's Arkade address.
import { account, context, deploy } from "@arkade-os/cli";
import {
    ArkAddress,
    ESPLORA_URL,
    EsploraProvider,
    RestExecutorProvider,
    timelockToSequence,
} from "@arkade-os/sdk";

const { network, netConfig, operator, io } = context();

const buyer = await account();
let seller: { key: string | { descriptor: string }; address: string };
if (network === "regtest") {
    const dev2 = await account("dev:dev2");
    seller = { key: await dev2.nextKey(), address: await dev2.wallet.getAddress() };
} else {
    const { SELLER_KEY, SELLER_ADDRESS } = process.env;
    if (!SELLER_KEY || !SELLER_ADDRESS) {
        throw new Error("set SELLER_KEY and SELLER_ADDRESS to the seller's descriptor and address");
    }
    seller = { key: SELLER_KEY, address: SELLER_ADDRESS };
}
// An address under another operator's key would be paid a coin this operator cannot co-sign.
const { serverPubKey } = ArkAddress.decode(seller.address);
if (Buffer.from(serverPubKey).toString("hex") !== operator.signerPubkey.slice(2)) {
    throw new Error(`${seller.address} is not an address of the ${network} operator`);
}

// The timelocks count in the operator's unit: it states a delay of 512 or more in seconds, else in
// blocks, and refuses a unilateral exit in the other unit.
const exitDelay = operator.unilateralExitDelay;
const unit = exitDelay >= 512n ? "seconds" : "blocks";
const tip = await new EsploraProvider(netConfig.esploraUrl ?? ESPLORA_URL[network]).getChainTip();
// A time lock is checked against the chain's median time past, which `time` is.
const now = BigInt(unit === "blocks" ? tip.height : tip.time);
const untilRefund = unit === "seconds" ? 86_400n : network === "regtest" ? 30n : 144n;
// An unroll confirms after this tip, so refund_delay counted from it ends after refund_locktime; a
// time lock passes only once the clock is strictly past it, hence the extra second.
const refundDelay = untilRefund + (unit === "seconds" ? 1n : 0n);
const sequence = (value: bigint) =>
    BigInt(
        timelockToSequence({
            type: unit,
            // BIP68 counts seconds in units of 512: rounding up never ends a delay early.
            value: unit === "seconds" ? ((value + 511n) / 512n) * 512n : value,
        }),
    );

// Well inside the coin's lifetime, or each renewal would be due again as soon as it lands: the
// local executor stack's coins live 1,024 seconds.
const renewalWindow = network === "regtest" ? 512n : 86_400n;
const lifetime = operator.vtxoTreeExpiry;
if (lifetime !== undefined && lifetime >= 512n && renewalWindow >= lifetime) {
    throw new Error(`the renewal window must be shorter than the coins' lifetime, ${lifetime}s`);
}

// An executor renews the coin before its batch expires. The local stack runs one only under
// `arkade node up --executor`; on any other network a configured executor must answer.
const executor = netConfig.executorUrl;
const register =
    executor !== undefined &&
    (network !== "regtest" ||
        (await new RestExecutorProvider(executor).getInfo().then(
            () => true,
            () => false,
        )));
if (!register) io.err("no executor: renew the escrow by hand before its batch expires (README.md)");

await deploy(
    "Escrow",
    {
        buyer: await buyer.nextKey(),
        seller: seller.key,
        buyer_program: ArkAddress.decode(await buyer.wallet.getAddress()).vtxoTaprootKey,
        seller_program: ArkAddress.decode(seller.address).vtxoTaprootKey,
        refund_locktime: now + untilRefund,
        refund_delay: sequence(refundDelay > exitDelay ? refundDelay : exitDelay),
        exit_delay: sequence(exitDelay),
        renewal_window: renewalWindow,
    },
    { fund: 10_000n, register },
);
