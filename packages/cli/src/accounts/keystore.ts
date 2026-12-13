import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { link, mkdir, readdir, readFile, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { gcm } from "@noble/ciphers/aes.js";
import { scryptAsync } from "@noble/hashes/scrypt.js";
import { MnemonicIdentity, SingleKey } from "@arkade-os/sdk";
import { UserError, type Io } from "../cli";
import { writeDurably } from "../records";
import type { AccountSource } from "./source";
import { openWallet } from "./wallet";

export interface KeystoreFile {
    version: 1;
    kind: "mnemonic" | "key";
    kdf: { name: "scrypt"; N: number; r: 8; p: 1; salt: string };
    cipher: { name: "aes-256-gcm"; nonce: string };
    ciphertext: string;
}

const DEFAULT_N = 2 ** 18;
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export function arkadeHome(): string {
    return process.env.ARKADE_HOME ?? join(homedir(), ".arkade");
}

const dir = () => join(arkadeHome(), "keystore");

function pathFor(name: string): string {
    if (!NAME.test(name)) throw new UserError(`invalid account name "${name}"`);
    return join(dir(), `${name}.json`);
}

const deriveKey = (password: string, kdf: KeystoreFile["kdf"]) =>
    scryptAsync(password, Buffer.from(kdf.salt, "base64"), {
        N: kdf.N,
        r: kdf.r,
        p: kdf.p,
        dkLen: 32,
    });

/** Writes a new keystore; never replaces an existing one. */
export async function writeKeystore(
    name: string,
    secret: string,
    kind: KeystoreFile["kind"],
    password: string,
    opts: { N?: number } = {},
): Promise<void> {
    const path = pathFor(name);
    const exists = () => new UserError(`keystore ${name} already exists`);
    if (existsSync(path)) throw exists();
    const kdf = {
        name: "scrypt",
        N: opts.N ?? DEFAULT_N,
        r: 8,
        p: 1,
        salt: randomBytes(16).toString("base64"),
    } as const;
    const nonce = randomBytes(12);
    const key = await deriveKey(password, kdf);
    const ciphertext = gcm(key, nonce).encrypt(Buffer.from(secret, "utf8"));
    const file: KeystoreFile = {
        version: 1,
        kind,
        kdf,
        cipher: { name: "aes-256-gcm", nonce: nonce.toString("base64") },
        ciphertext: Buffer.from(ciphertext).toString("base64"),
    };
    await mkdir(dir(), { recursive: true, mode: 0o700 });
    const tmp = `${path}.${process.pid}.tmp`;
    try {
        await writeDurably(tmp, JSON.stringify(file, null, 2), { mode: 0o600, flag: "wx" });
        // link fails if the target exists, unlike rename, which would replace a racing keystore.
        await link(tmp, path).catch((e: NodeJS.ErrnoException) => {
            throw e.code === "EEXIST" ? exists() : e;
        });
    } finally {
        await unlink(tmp).catch(() => undefined);
    }
}

export async function readKeystore(
    name: string,
    password: string,
): Promise<{ kind: KeystoreFile["kind"]; secret: string }> {
    const path = pathFor(name);
    let raw: string;
    try {
        raw = await readFile(path, "utf8");
    } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") {
            throw new UserError(`no keystore named ${name}`);
        }
        throw e;
    }
    const corrupted = () => new UserError(`keystore ${name} is corrupted`);
    let f: KeystoreFile;
    try {
        f = JSON.parse(raw);
    } catch {
        throw corrupted();
    }
    const nonce = Buffer.from(f?.cipher?.nonce ?? "", "base64");
    const salt = Buffer.from(f?.kdf?.salt ?? "", "base64");
    const ciphertext = Buffer.from(f?.ciphertext ?? "", "base64");
    if (
        f?.version !== 1 ||
        (f.kind !== "mnemonic" && f.kind !== "key") ||
        f.kdf?.name !== "scrypt" ||
        f.cipher?.name !== "aes-256-gcm" ||
        !Number.isInteger(f.kdf.N) ||
        f.kdf.N < 2 ||
        f.kdf.N > 2 ** 20 ||
        (f.kdf.N & (f.kdf.N - 1)) !== 0 ||
        f.kdf.r !== 8 ||
        f.kdf.p !== 1 ||
        salt.length !== 16 ||
        nonce.length !== 12 ||
        ciphertext.length <= 16
    ) {
        throw corrupted();
    }
    const key = await deriveKey(password, f.kdf);
    try {
        const secret = Buffer.from(gcm(key, nonce).decrypt(ciphertext)).toString("utf8");
        return { kind: f.kind, secret };
    } catch {
        throw new UserError(`wrong password for keystore ${name}`);
    }
}

export async function listKeystores(): Promise<string[]> {
    const files = await readdir(dir()).catch(() => []);
    return files
        .filter((f) => f.endsWith(".json"))
        .map((f) => f.slice(0, -5))
        .sort();
}

/** `ARKADE_PASSWORD` for CI, else a hidden prompt (asked twice when `confirm` sets a new one). */
export async function password(io: Io, confirm = false): Promise<string> {
    const fromEnv = process.env.ARKADE_PASSWORD;
    if (fromEnv !== undefined) {
        if (confirm && !fromEnv) throw new UserError("password must not be empty");
        return fromEnv;
    }
    const pw = await io.prompt("password: ", { hidden: true });
    if (confirm && !pw) throw new UserError("password must not be empty");
    if (confirm && pw !== (await io.prompt("repeat password: ", { hidden: true }))) {
        throw new UserError("passwords do not match");
    }
    return pw;
}

export const keystoreSource: AccountSource = {
    list: listKeystores,
    async open(name, { network, netConfig, io }) {
        const { kind, secret } = await readKeystore(name, await password(io));
        const identity =
            kind === "mnemonic"
                ? MnemonicIdentity.fromMnemonic(secret, { isMainnet: network === "bitcoin" })
                : SingleKey.fromHex(secret);
        const wallet = await openWallet(identity, kind === "mnemonic", {
            source: "keystore",
            name,
            network,
            netConfig,
        });
        return { id: `keystore:${name}`, wallet, identity };
    },
};
