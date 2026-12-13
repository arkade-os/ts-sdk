# {{name}}

A stateful Arkade app made by `arkade init`: `Counter`, a count carried from one coin to the next. `AGENTS.md` lists the commands.

## The contract

`contracts/Counter.ark` keeps its count in extension packet **2** of the transaction that made its coin, as 8 bytes, little-endian. Nothing else stores it: `arkade call` and `arkade inspect` read it from that transaction.

| Function | Signed by | When | Does |
|---|---|---|---|
| `increment` | owner, operator | any time | pays the next coin to the same address, with at least this coin's value, in a transaction whose packet 2 holds the count plus one |
| `renew` | operator (and emulator, where there is one) | within `renewal_window` of the coin's expiry | moves the coin into the next batch, with its value, assets and count |
| `unilateralExit` | owner | `exit_delay` after the unroll | pays where the owner says, on chain |

- `templates/Counter/increment.json` computes the next count with a binding expression that the SDK's template builder runs in the Arkade VM: `2 OP_PUSHCURRENTINPUTINDEX OP_INSPECTINPUTPACKET OP_VERIFY OP_BIN2NUM OP_1ADD 8 OP_NUM2BIN` reads packet 2 of the transaction that made the coin and adds one. The VM is the SDK's optional peer `@arkade-os/vm`, which is not yet published, so this project does not list it: until it is installed, `arkade call Counter increment` refuses, and the tests that build `increment` skip. The operator runs `increment`'s script and co-signs only when the output at the coin's own input index pays the same address at least the coin's value, and the transaction's packet 2 holds exactly that count.
- `renew` requires the renewal to carry the coin's packet 2 unchanged, and `templates/Counter/renew.json` copies it; a renewal that drops it, as the SDK's keyless `arkade.renewProgramContractOutputs` does, is refused. The count reaches the renewed coin because arkd (v0.9.27) copies a renewal's packets into the batch transaction that makes it, which `renew`'s script cannot check: on an operator that does not, the renewed coin has no packet 2, so neither `increment` nor `renew` can spend it, and only `unilateralExit` can.
- Every path but `renew` needs the owner's key: if the owner loses it, the count stops and the coin cannot leave.

Two limits come with the design:

1. **The covenant is enforced off chain only.** The operator runs `increment`'s and `renew`'s scripts before it co-signs; on chain nothing reads a packet. So the unilateral exit always lets the owner leave the state machine: after `arkade unroll` and `exit_delay`, `unilateralExit` pays wherever the owner signs, whatever the count.
2. **Anyone can pay the address with any packet.** A coin at the Counter's address with packet 2 holding 99 is easy to make, so a count is meaningful only along the chain of spends from the funding outpoint that `deployments/<network>/Counter.json` records, and starts from what that funding transaction's packet 2 holds: `scripts/deploy.ts` writes 0, and no script checks it. `arkade call` and `arkade inspect` follow that chain, through renewals too, where they tell the renewed coin from another payment of its value by its packet; any other coin at the address is not the counter, whatever its packet says.

**Trust:** `renew` needs no party's signature, so that an executor can renew the coin with nobody online: the operator signs it alone, or, on a network with an emulator, the operator and the emulator together. They sign only when renew's script passes, which keeps the address, the value, the assets and the count, but they hold the keys: a dishonest operator (with its emulator) could spend the coin through `renew`, off chain or after an unroll, where that leaf waits for nothing, so no exit protects the owner from it. Anyone may trigger a renewal inside the window, which moves the coin and voids an increment built on the old one, so build it again. To keep them out, delete `renew`, `templates/Counter/renew.json` and `renewal_window` (in the contract and `scripts/deploy.ts`); nothing can renew the coin then, so unroll it before its batch expires (see [Expiry](#expiry)). For this reason `arkade build` prints one warning on `@arkade-os/compiler` 0.2.0, `unsigned-spend-path` on `renew`: it is expected, so leave it, and compiler 0.3 drops that lint.

## Use it

```sh
npx arkade node up                     # the local regtest stack (Docker)
npx arkade deploy                      # dev0, the default account, owns it, at count 0
npx arkade call Counter increment      # count 1
npx arkade inspect Counter             # the live coin, and "packet 2: 0100000000000000"
```

An exit on chain: `npx arkade unroll Counter`, mine the blocks `call` says are left (`npx arkade node mine <n>`), then `npx arkade call Counter unilateral_exit --var destination=<output script hex> --var max_fee=<sats>`.

`scripts/deploy.ts` makes the deploying account the owner: `--account`, else `dev:dev0` on regtest, so pass `--account` to `call` and `unroll` too when you deploy with another. It funds 10,000 sats in a transaction whose packet 2 holds 0. Commit `deployments/`: its funding outpoint is where the count starts.

## Expiry

A coin off chain lives until its batch expires. After that the operator may sweep the batch: the coin can no longer be unrolled, and the owner is left with what the operator grants. So the counter outlives its batch only if its coin is renewed in time:

- With an executor, `arkade deploy` registers the artifact and delegates `templates/Counter/renew.json`, and the executor renews the coin, count included, within `renewal_window` of each expiry, with nobody online. The local stack runs one under `arkade node up --executor`; elsewhere set `executorUrl` in `arkade.config.ts`.
- Without one, `arkade deploy` says so, and the owner unrolls the coin before the expiry and leaves through `unilateralExit` (on chain it does not expire). The SDK's keyless renewal cannot help here: it carries no packet 2, so `renew` refuses it.

A renewal keeps the coin's full value, so it works only on an operator that charges no fee for it.

## Tests

- `npx arkade test`: no network. The contract compiles to the committed artifact, its address under a pinned snapshot of the local operator (`test/fixtures/regtest.json`) is the recorded one, `increment.json` turns a fixture coin's count of 4 into 5 at the coin's own address, `renew.json` copies the count, and the exit pays where the owner says.
- `npx arkade test --e2e`: the local stack. Two increments counted from 0; a spend that adds 2 and a renewal that drops the count, both refused by the operator; a coin paid to the address with a forged count of 99, which `call` passes over to count on from 2 to 3; and the owner's exit, refused before its delay and confirmed on chain after it.
- `npx arkade test --e2e --executor`: the executor renews an incremented counter before it expires, the count with it, and the renewed coin counts on.
