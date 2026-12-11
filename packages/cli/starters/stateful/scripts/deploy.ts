// `arkade deploy` runs this with --network and --account resolved: the deploying account
// (--account, else dev0 on regtest) owns the counter and funds it, with a count of 0.
import { account, context, deploy } from "@arkade-os/cli";
import { RestExecutorProvider, timelockToSequence, UnknownPacket } from "@arkade-os/sdk";

const { network, netConfig, operator, io } = context();

// The count's packet type: 8 bytes, little-endian. contracts/Counter.ark and the templates read
// the same type.
const COUNT = 2;

// The exit delay counts in the operator's unit: it states a delay of 512 or more in seconds, else
// in blocks, and refuses a unilateral exit in the other unit.
const exitDelay = operator.unilateralExitDelay;
const unit = exitDelay >= 512n ? "seconds" : "blocks";
const sequence = BigInt(
    timelockToSequence({
        type: unit,
        // BIP68 counts seconds in units of 512: rounding up never ends a delay early.
        value: unit === "seconds" ? ((exitDelay + 511n) / 512n) * 512n : exitDelay,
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
if (!register)
    io.err("no executor renews the counter: unroll it before its batch expires (README.md)");

const owner = await account();
await deploy(
    "Counter",
    { owner: await owner.nextKey(), exit_delay: sequence, renewal_window: renewalWindow },
    { fund: 10_000n, register, extensions: [new UnknownPacket(COUNT, new Uint8Array(8))] },
);
