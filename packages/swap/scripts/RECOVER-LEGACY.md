# Recovering stuck legacy swaps

This branch is never merged. It stays on `@arkade-os/sdk` 0.5.21 and `@arkade-os/swap` 0.1.23, the
last releases that still drive VHTLC lockups and the retired asset-swap versions, and adds a script
that runs that code against a wallet's exported swap state.

## Who needs this

Anyone whose wallet, on a later release, lists a swap as legacy and no longer refunds, claims or
cancels it. The funds stay in the swap's lockup until this script, or the old release, moves them.

## What the script does

1. Builds a wallet from your secret, in memory. Nothing is written to disk.
2. Loads your export into in-memory swap and contract stores.
3. Opens the 0.1.23 swap client on them. That client refunds, claims and cancels exactly as the
   wallet did before; the script adds no spend logic.
4. Cancels each live offer. An offer whose deposit the server has swept cannot be cancelled, so the
   script recovers it instead. Once every lockup's refund locktime has passed, it asks the client to
   recover each stuck swap, then polls until each one is finished or waiting on a timelock.
5. Prints one line per row.

## Before you start

- Node 24 (the repository's `.nvmrc`), which runs the TypeScript directly, and pnpm 10.
- A secret file with one line: the wallet's mnemonic, or its private key as `nsec1…` or 64 hex
  characters. Keep it off shared machines and delete it when you are done.
- The Arkade server URL your wallet uses.

```sh
git clone https://github.com/arkade-os/ts-sdk.git
cd ts-sdk
git checkout recovery/legacy-swaps
pnpm install
pnpm run build
```

## Make the export

The script reads one JSON file:

```json
{ "version": 1, "swaps": [], "contracts": [] }
```

`swaps` holds the rows of all three swap stores (`swapRecords`, `rfqSwaps` and `swaps`) and
`contracts` holds the wallet's contract rows, all exactly as stored. Do not edit them: every field is
a covenant parameter, and a changed one leaves the refund unsignable.

**Web wallet users:** the wallet's legacy swap export is not released yet. When it is, save the file
it writes and go to [Run it](#run-it).

**App integrators:** copy `exportLegacy` from `scripts/recover-legacy-plan.ts` into your app and run
it on your app's stores. It reads through the repository interfaces, so it works with every backend:

```ts
const exported = await exportLegacy(swapRepository, wallet.contractRepository);
writeFileSync("export.json", JSON.stringify(exported));
```

## Run it

From `packages/swap`, do a dry run first:

```sh
node scripts/recover-legacy-swaps.ts --secret-file secret.txt --export export.json \
    --ark-url <server url> --dry-run
```

The dry run opens the client read-only: it signs, cancels and recovers nothing. Check that each swap
you expect has a line. Then run the same command without `--dry-run`.

- `--esplora-url <url>`: only on a network with no default Esplora (regtest), or to use your own.
- `--timeout-minutes <n>`: how long to wait for the swaps to finish (default 10).

Running it again with the same export is safe: a refund that has landed cannot land twice.

## Reading the output

Each line is `id  kind  outcome  txid  reason`. `outcome` is the client's state for the swap; a row
the client does not surface shows its planned action instead, and `txid` shows `-` until there is
one.

- `refunded`, `claimed` or `cancelled`, with a txid: done.
- `(unlocks <time>)`: a refund locktime has not passed yet. Run the script again after that time. It
  waits for the latest locktime among the open rows, including lockups it does not drive, because one
  recovery sweeps the whole wallet and fails on any lockup that is not yet mature.
- `the swap was created on another wallet` in the reason: the secret is not the wallet that made the
  swap. Nothing moves with the wrong secret. Only a run without `--dry-run` shows this.
- `recovery round ran; its outputs are not home yet`: the round's txid is shown, but the client did
  not see its outputs arrive before the timeout. Run the script again; the client checks for them
  before it starts another round.
- `the client does not surface this row`: the row did not load. Report the line.

## Rows the script does not drive

- **v1 offers the client does not adopt.** When the client finds the deposit of a funded v1 offer
  (one with a `fundingTxid`, and an `offerHex` or a `binding`) in the wallet's history, it adopts the
  row and the script cancels or recovers it like any other offer. A funded one it does not find
  shows `the client did not adopt this v1 offer`; for one with `offerHex`, call
  `cancelOffer(wallet, row.offerHex, { repository, fundingTxid: row.fundingTxid, swapAddress:
  row.swapAddress })` from `@arkade-os/swap/protocol`. A row marked `the client cannot adopt this v1
  row` has no `fundingTxid` or no covenant; if you funded it, report the line.
- **Lockups that no swap row references** (`no swap row references this lockup`), including VHTLC v1
  lockups from the Boltz era. Report the line with its unlock time.

## Known risks

- A refund is cosigned under the operator key fixed in the lockup. If the operator has retired that
  key, the refund fails when it is submitted. Report the line to the operator.
