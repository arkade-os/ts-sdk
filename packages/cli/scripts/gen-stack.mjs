// Derives the starter regtest stack (starters/stack) from the pinned arkade-regtest submodule.
// `--check` regenerates in memory and exits 1 on any difference.
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse, stringify } from "yaml";

const pkg = join(dirname(fileURLToPath(import.meta.url)), "..");
const repo = join(pkg, "..", "..");
const regtest = join(repo, "regtest");
const out = join(pkg, "starters", "stack");

const ARK_SERVICES = ["arkd-wallet", "arkd-signer", "redis", "arkd"];
const EXECUTOR_SERVICES = ["emulator", "executor"];
const DROPPED_BASE = ["lnd"];

const read = (...p) => readFileSync(join(...p), "utf8");

function parseEnv(text) {
    const env = new Map();
    for (const raw of text.split(/\r?\n/)) {
        const line = raw.trim();
        const eq = line.indexOf("=");
        if (!line || line.startsWith("#") || eq < 0) continue;
        env.set(
            line.slice(0, eq).trim(),
            line
                .slice(eq + 1)
                .trim()
                .replace(/^(["'])(.*)\1$/, "$2"),
        );
    }
    return env;
}

function compose() {
    const base = parse(read(regtest, "docker", "compose.base.yml"));
    const ark = parse(read(regtest, "docker", "compose.ark.yml"));
    const services = {};
    for (const [name, svc] of Object.entries(base.services)) {
        if (!DROPPED_BASE.includes(name)) services[name] = svc;
    }
    for (const name of [...ARK_SERVICES, ...EXECUTOR_SERVICES]) {
        if (!ark.services[name]) throw new Error(`arkade-regtest has no ${name} service`);
        services[name] = ark.services[name];
    }
    for (const [name, svc] of Object.entries(services)) {
        // Compose-scoped container names cannot collide with another Docker stack's; the service
        // name is still the in-network hostname.
        delete svc.container_name;
        if (EXECUTOR_SERVICES.includes(name)) svc.profiles = ["executor"];
        else delete svc.profiles;
    }
    // `arkade deploy` registers artifacts and templates, which an executor takes on its public port
    // only with a public registry, as a local one may have.
    services.executor.environment.EXECUTOR_PUBLIC_REGISTRY = "true";
    for (const [name, svc] of Object.entries(services)) {
        for (const dep of [].concat(
            Array.isArray(svc.depends_on) ? svc.depends_on : Object.keys(svc.depends_on ?? {}),
        )) {
            if (!services[dep]) throw new Error(`${name} depends on dropped service ${dep}`);
        }
    }
    const used = new Set(
        Object.values(services)
            .flatMap((s) => s.volumes ?? [])
            .map((v) => (typeof v === "string" ? v.split(":")[0] : v.source)),
    );
    const volumes = Object.fromEntries(
        Object.entries({ ...base.volumes, ...ark.volumes }).filter(([v]) => used.has(v)),
    );
    const text = stringify({ name: "arkade", services, volumes }, { lineWidth: 0 });
    return [
        "# Local regtest stack driven by `arkade node`, derived from arkade-regtest. Edits are honored.",
        text.replaceAll("${REGTEST_CONTAINER_PREFIX:-}", ""),
    ].join("\n");
}

function envFile(composeText, overridesPath, title, extra = {}) {
    const env = parseEnv(read(regtest, ".env.defaults"));
    for (const [k, v] of parseEnv(read(overridesPath))) env.set(k, v);
    env.delete("REGTEST_PROFILES");
    env.set("AUTOMINE_INTERVAL", "0");
    for (const [k, v] of Object.entries(extra)) env.set(k, v);
    const lines = [...env]
        .filter(([k]) => composeText.includes(`\${${k}`))
        .map(([k, v]) => `${k}=${/[\s#*"']/.test(v) ? JSON.stringify(v) : v}`);
    return `# ${title}\n${lines.join("\n")}\n`;
}

function generate() {
    const yml = compose();
    const files = new Map([
        ["docker-compose.yml", yml],
        [
            ".env.regtest",
            envFile(
                yml,
                join(repo, "packages/spellbook/.env.regtest"),
                "Default profile: block-typed timelocks, auto-miner off.",
                // arkd's indexer reports a block-typed tree expiry of N as N seconds after the
                // commitment, though its sweeper waits N blocks, so 20 lapses coins within seconds.
                // 511 is the largest block-typed value (arkd refuses a mix with seconds-typed delays).
                { ARKD_VTXO_TREE_EXPIRY: "511" },
            ),
        ],
        [
            ".env.regtest.executor",
            envFile(
                yml,
                join(repo, "packages/sdk/.env.regtest.executor"),
                "Executor profile: seconds-typed timelocks, auto-miner off.",
            ),
        ],
    ]);
    const pools = join(regtest, "docker", "mock-pools");
    for (const f of readdirSync(pools)) files.set(`mock-pools/${f}`, read(pools, f));
    return files;
}

if (!existsSync(join(regtest, ".env.defaults"))) {
    console.error("regtest/ is empty: run `git submodule update --init`");
    process.exit(1);
}
const files = generate();
if (process.argv.includes("--check")) {
    const stale = [...files].filter(([f, c]) => !existsSync(join(out, f)) || read(out, f) !== c);
    if (stale.length) {
        console.error(
            `starters/stack is stale (${stale.map(([f]) => f).join(", ")}): run pnpm gen:stack`,
        );
        process.exit(1);
    }
} else {
    mkdirSync(join(out, "mock-pools"), { recursive: true });
    for (const [f, c] of files) writeFileSync(join(out, f), c);
}
