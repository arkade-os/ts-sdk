# {{name}}

A stateless Arkade app made by `arkade init`: `Escrow`, a two-party escrow with a timeout. `AGENTS.md` lists the commands.

## The contract

The buyer funds `contracts/Escrow.ark`. Buyer and seller together release it to the seller; from `refund_locktime` the buyer alone takes it back. If the operator stops co-signing, either party leaves on chain after unrolling the coin.

| Function | Signed by | When | Pays |
|---|---|---|---|
| `release` | buyer, seller, operator | any time | the whole coin to `seller_program` |
| `refund` | buyer, operator | from `refund_locktime` | the whole coin to `buyer_program` |
| `renew` | operator (and emulator, where there is one) | within `renewal_window` of the coin's expiry | the coin itself, into the next batch |
| `unilateralRelease` | buyer, seller | `exit_delay` after the unroll | where both signatures agree, on chain |
| `unilateralRefund` | buyer | `refund_delay` after the unroll | where the buyer says, on chain |

- `release` and `refund` are Arkade Script: the operator co-signs only when the output at the coin's own input index pays `5120<program>` at least the coin's value. The covenants count sats. Off chain, an asset on the coin goes with them as the templates route it; the on-chain templates route none.
- On chain no script can pin an output, so the unilateral paths rely on their signatures alone, and wait at least the operator's exit delay, so that the operator can answer an unroll of a coin already spent off chain.
- A leaf holds one timelock, so `unilateralRefund` cannot also check `refund_locktime`. `scripts/deploy.ts` makes `refund_delay` reach from the deployment to `refund_locktime` instead: counted from the unroll, which comes later, it never ends before it.
- Every path but `renew` needs the buyer's key: if the buyer loses it, the coin cannot move.
- **Trust:** `renew` needs no party's signature, so that an executor can renew the coin with nobody online: the operator signs it alone, or, on a network with an emulator, the operator and the emulator together. They sign only when renew's script passes, which keeps the address, the value and the assets, but they hold the keys: a dishonest operator (with its emulator) could spend the coin through `renew`, off chain or after an unroll, where that leaf waits for nothing, so no exit protects the parties from it. Anyone may trigger a renewal inside the window, which moves the coin and voids a spend built on the old one, so sign it again. To keep them out, delete `renew`, `templates/Escrow/renew.json` and `renewal_window` (in the contract and `scripts/deploy.ts`); nothing can renew the coin then, so release, refund or unroll it before its batch expires (see [Expiry](#expiry)). For this reason `arkade build` prints one warning on `@arkade-os/compiler` 0.2.0, `unsigned-spend-path` on `renew`: it is expected, so leave it, and compiler 0.3 drops that lint.

## Use it

```sh
npx arkade node up                                   # the local regtest stack (Docker)
npx arkade deploy                                    # dev0, the default account, buys from dev2
npx arkade call Escrow release --sign-only -o spend.json   # dev0 signs as the buyer
npx arkade sign spend.json --account dev:dev2        # the seller, possibly on another machine
npx arkade submit spend.json
```

The refund: `npx arkade node mine 30`, then `npx arkade call Escrow refund`. An exit on chain: `npx arkade unroll Escrow`, mine the blocks `call` says are left, then `npx arkade call Escrow unilateral_refund --var destination=<output script hex> --var max_fee=<sats>` (`unilateral_release` the same, signed by both as above).

`scripts/deploy.ts` makes the deploying account the buyer: `--account`, else `dev:dev0` on regtest, so pass `--account` to `call` and `unroll` too when you deploy with another. On regtest the seller is `dev:dev2`; on another network the seller runs `arkade account key <name>` and sends the descriptor it prints with an Arkade address, and the buyer deploys with `SELLER_KEY=<descriptor> SELLER_ADDRESS=<address> npx arkade deploy --network <name> --account <buyer>`. Commit `deployments/`: it is how the seller finds the escrow. Refunds open a day after deployment (thirty blocks on regtest, past the exit delay, so the two exits wait differently); edit the script for other terms.

The seller relies on what the buyer deployed, so before delivering, the seller runs `npx arkade inspect Escrow` on that record. It derives the address again and prints the numbers in decimal and each exit's delay as consensus reads it. Check that `seller` is the key you gave (the exit lines print it) and `seller_program` the witness program of the address you gave: with a `seller` key of its own, the buyer takes the coin through `unilateralRelease` after `exit_delay`. Check that `refund_locktime` is the agreed one, and that both delays read as blocks or seconds of at least the operator's exit delay, `refund_delay` reaching `refund_locktime`: a delay that reads `none` lets the buyer leave at once. And check that the contract and artifact are the ones you reviewed, since `inspect` reads the committed artifact: `contracts/Escrow.ark` has no diff against the starter, or against what you agreed, and `npx arkade build --check` passes.

## Expiry

A coin off chain lives until its batch expires. After that the operator may sweep the batch: the coin can no longer be unrolled, and the parties are left with what the operator grants them. So an escrow whose `refund_locktime` falls after that expiry works only if its coin is renewed in time:

- With an executor, `arkade deploy` registers the artifact and delegates `templates/Escrow/renew.json`, and the executor renews the coin within `renewal_window` of each expiry, with nobody online. The local stack runs one under `arkade node up --executor`; elsewhere set `executorUrl` in `arkade.config.ts`.
- Without one, `arkade deploy` says so, and the parties release, refund or unroll the coin before the expiry (on chain it does not expire, and the unilateral paths apply). While the contract keeps `renew`, anyone may also renew the coin through it, with no key, as `test/e2e/escrow.test.ts` does with the SDK's `arkade.renewProgramContractOutputs`.

A renewal keeps the coin's full value, so it works only on an operator that charges no fee for it.

## Tests

- `npx arkade test`: no network. The contract compiles to the committed artifact, its address under a pinned snapshot of the local operator (`test/fixtures/regtest.json`) is the recorded one, and the templates build the release, the refund (locked until `refund_locktime`) and an exit from a fixture coin.
- `npx arkade test --e2e`: the local stack. Release with two signers, a refund refused before `refund_locktime` and paid after, and both unilateral paths, refused before their delay and confirmed on chain after it.
- `npx arkade test --e2e --executor`: the executor renews a deployed escrow before it expires, and the renewed coin still releases.
