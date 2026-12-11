import { MnemonicIdentity, OnchainWallet } from "@arkade-os/sdk";
import { generateMnemonic } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english.js";
import { type Command, type Flags, type Io, UserError } from "../cli";
import { password, writeKeystore } from "../accounts/keystore";
import { type AccountContext, openAccount, sources } from "../accounts/source";
import { loadProject, networkConfig, type Project } from "../project";
import { onchainProvider } from "../spend";

export const usage = "new|import <name>, list, balance|key [account]: manage accounts";

async function context(flags: Flags, io: Io): Promise<AccountContext> {
    let project: Project;
    try {
        project = await loadProject(process.cwd());
    } catch (e) {
        // Accounts are usable outside a project, with the built-in networks.
        if (!(e instanceof UserError)) throw e;
        project = { root: "", name: "", kind: "app", config: {} };
    }
    return { network: flags.network, netConfig: networkConfig(project, flags.network), io };
}

const target = (args: string[], flags: Flags) => {
    const spec = args[0] ?? flags.account;
    if (!spec) throw new UserError("name an account: pass it as an argument or with --account");
    return spec;
};

export const run: Command["run"] = async (args, flags, io) => {
    const [sub, ...rest] = args;
    if (sub === "new" || sub === "import") {
        const name = rest[0];
        if (!name) throw new UserError(`usage: arkade account ${sub} <name>`);
        let secret: string;
        let kind: "mnemonic" | "key";
        if (sub === "new") {
            // The wallet's seed phrase is the one key the CLI generates itself.
            secret = generateMnemonic(wordlist);
            kind = "mnemonic";
        } else {
            const input = (await io.prompt("mnemonic or private key (hex): ", { hidden: true }))
                .trim()
                .replace(/\s+/g, " ");
            kind = /^[0-9a-f]{64}$/i.test(input) ? "key" : "mnemonic";
            secret = input;
            if (kind === "mnemonic") {
                try {
                    MnemonicIdentity.fromMnemonic(secret);
                } catch {
                    throw new UserError("not a valid mnemonic or 32-byte hex private key");
                }
            }
        }
        await writeKeystore(name, secret, kind, await password(io, true));
        io.out(`created keystore:${name}`);
        if (sub === "new") {
            io.out(`mnemonic (shown once, write it down):\n${secret}`);
        }
    } else if (sub === "list") {
        for (const [source, s] of Object.entries(sources)) {
            for (const name of await s.list()) io.out(`${source}:${name}`);
        }
    } else if (sub === "balance" || sub === "key") {
        const ctx = await context(flags, io);
        const account = await openAccount(target(rest, flags), ctx);
        try {
            if (sub === "key") {
                io.out((await account.wallet.getNextSigningDescriptor()) ?? "");
            } else {
                const b = await account.wallet.getBalance();
                io.out(`account       ${account.id}`);
                io.out(`available     ${b.available}`);
                io.out(`settled       ${b.settled}`);
                io.out(`preconfirmed  ${b.preconfirmed}`);
                io.out(`total         ${b.total}`);
                io.out(`boarding      ${b.boarding.total}`);
                // The account key's own address, which pays the fees of `arkade unroll`.
                const own = await OnchainWallet.create(
                    account.identity,
                    ctx.network,
                    onchainProvider(ctx),
                );
                io.out(`on-chain      ${await own.getBalance()} ${own.address}`);
            }
        } finally {
            await account.wallet.dispose();
        }
    } else {
        throw new UserError(`usage: arkade account ${usage}`);
    }
};
