# Arkade Connect

This experimental workspace package lets an app request an action from a separate Arkade wallet. The wallet owns the signer, payout address, balance and payment execution. The app can assemble a contract transaction without access to the wallet seed. Existing SDK users and `Arkade.connect()` (operator access) are unaffected.

## Run both sides

From the repository root, with the Node and pnpm versions in the [root README](../../README.md#prerequisites), use a POSIX-compatible script shell for the SDK build.

```sh
pnpm install --frozen-lockfile
pnpm -C packages/sdk build
pnpm -C packages/connect build
pnpm -C packages/connect demo
```

Open [Skyvault](http://127.0.0.1:4173/) and choose a route.

* **Try inside the wallet** opens the [wallet](http://127.0.0.1:4174/) with Skyvault in a cross-origin frame. Select **Connect wallet**. The wallet shows the verified frame origin and asks for permission.
* **Connect wallet** from the standalone app shows a pairing URI. Select **Open wallet**, approve in the other tab and compare the entire payout address in both tabs before continuing. Keep the wallet tab open. The QR and copy actions carry the same URI. The WebSocket relay binds to `127.0.0.1:4175`, so use the same machine. A relay URL for another computer will be refused.

Try declining the purchase, then approve it. The simulated balance should go from 12,500 to 12,250 sats exactly once.

Skyvault only offers the glider when the last balance check shows at least 250 sats and any previous purchase is resolved. The wallet checks its own balance again before asking for approval. If the balance changed, choose **Refresh** in Skyvault. You can still sign a pass or return with an empty demo balance.

Choose **Sign sky pass**. The app calls this message “Sky pass”. That label stays unsigned. The wallet compares the 32-byte value with its own payout program. Open **Inspect 44 bytes and digest** to see the 11 bytes of `skyvault-v1`, one byte `02` and the 32-byte program in order. After approval, compare the digest under **Inspect wallet checks** with the one under **Verified pass signature** in Skyvault.

Sign the return and expand the assembled transaction. Revoke in the wallet and refresh in the app to see the refusal. **Disconnect** in Skyvault also ends the connection in a paired wallet.

To try a lost reply, reload the standalone Skyvault tab while the wallet is asking you to approve a purchase. Skyvault connects again. Finish the request in the wallet, then choose **Ask the wallet again**. Skyvault repeats the purchase with the same payment id, and the wallet answers from its journal without a second prompt or debit. The reminder stays in this tab even if your grant expires or you pair again. Skyvault does not offer to ask on a new connection, because the wallet would pay again. Check **Simulated payments** in the original wallet tab instead. Each debit shows the recipient, amount, time, receipt ID and remaining balance. **I checked the wallet** clears the reminder without sending a payment. The app records the request time, which can differ from the debit time.

If the relay refuses the announcement of the wallet, reload the wallet to try again. If the wallet declines, choose **Cancel pairing** in Skyvault. The app cannot authenticate a refusal before it knows which wallet to trust.

Reload either tab to resume a confirmed connection. The wallet serves it again without asking you. After a relay restart, wait for **Local relay** in the wallet. Choose **Retry connection** in Skyvault to check the same wallet and refresh the balance. Neither side repeats a purchase or signature request by itself. If you closed the wallet tab, **Forget connection** stops the wait and clears this tab's saved connection. Revoke access separately in the wallet.

The demo uses a disposable SDK signer, real BIP340 signatures, encrypted relay traffic and real SDK transaction construction. The balance, purchase receipt, operator key and funding coin are fixtures. There is no operator connection, submission or settlement. A paired wallet keeps its key, connection and receipts in the session storage of its tab, so closing the tab resets it. A real wallet encrypts them. Never send money to a demo address. Both programs use this workspace package, so this exercise establishes local interoperability only.

Stop the demo before running `pnpm -C packages/connect test:demo`. The test starts its own three listeners and uses installed Chrome (or `CHROME_PATH`). Run `pnpm -C packages/connect test:unit` for wire vectors and refusal cases.

On Windows with Git for Windows installed, set `$env:npm_config_script_shell = 'C:\Program Files\Git\bin\bash.exe'` in the current PowerShell session before running the build commands.

## App integration

The same [connection](src/client.ts) supports either route. Ask only for the methods you need. Pin the SDK network name and operator's x-only key from trusted configuration.

```ts
import { connectEmbedded } from "@arkade-os/connect";

const connection = await connectEmbedded(walletOrigin, {
    name: "Skyvault",
    request_methods: ["get_info", "ark_sign_message"],
    expires_at: Math.floor(Date.now() / 1000) + 1800,
    metadata: {
        arkade: { network: "regtest", operatorPubkey, prefix: "skyvault-v1" },
    },
});
try {
    const pass = await connection.signMessage({
        fields: [
            { name: "kind", type: "uint", size: 1, value: "2" },
            { name: "program", type: "bytes", size: 32, value: connection.info.arkade.payoutProgram },
        ],
    });
    // The app has verified the signature against the granted key and local digest.
    console.log(pass.digest);
} finally {
    connection.close();
}
```

For the relay path see [app.ts](demo/app.ts). Generate a fresh **communication** key and at least 16 random bytes of state per pairing attempt. Persist the original link, secret and start time before opening another tab. Call `pairWallet` with a [relayBus](src/bus.ts) for the chosen relays, or with your own [EventBus](src/relay.ts). Its callback must get explicit confirmation of the address. Save the returned binding only after approval. `resumeRelay` uses the original app key, service pubkey, grant, signing key and payout program. It never rediscovers a replacement wallet.

Keep communication secrets protected. The demo uses tab-scoped session storage to demonstrate reloads. A client secret authorizes requests within the grant. It never belongs in a link, log or return URL. Calling `close()` on the client ends local communication. `logout()` also ends the grant in a wallet behind a relay.

## Wallet integration

Use [hostEmbedded](src/client.ts) for a frame. For a relay, call [approvePairing](src/pairing.ts), store its result with a fresh service key, then call `servePairing`, also after each restart. All of them take the same [WalletOptions](src/wallet.ts). [wallet.ts](demo/wallet.ts) shows approval, decline, revocation and a restart. A wallet must supply its own signer, review UI, payout address and optional operations.

The TSDoc of [servePairing](src/pairing.ts) describes the wallet announcement, its deadline and its failures. Use one [relayBus](src/bus.ts) per connection. It keeps the relays connected and says when all of them are gone.

* Handle one peer per host. Scope by exact frame origin or authenticated relay pubkey. Treat app labels, icons, field meanings and relay URLs as claims. Show the selected wallet key mode, requested methods, prefix, network, operator and expiration. Wallet mode shares a key across apps. The optional key-mode preference grants no key isolation.
* Use a stable, wallet-owned payout destination. `servePairing` always serves the one that the user approved. Revoke on signer, operator or frame changes. Connect exposes one payout program and one x-only signing key. An address prefix alone cannot distinguish the test networks.
* Provide a [signer](src/wallet.ts) whose Schnorr implementation uses fresh auxiliary randomness. SDK `SingleKey.signMessage` does. Never substitute deterministic secret derivation. Leave out `signMessage` if the signer cannot sign a raw digest. A signer that waits for a device gets a signal and the end of the request. Keep one map of [signing names](src/wallet.ts) per key, in durable and atomic storage across processes. A revoke leaves it intact. A name that starts like a Nostr event or another text that wallets sign is refused. If another app holds the name, the prompt gets its owners. Show both apps. A matching claimed URL does not prove that it is the same app.
* Cancel the prompt when its signal aborts. A wallet may refuse any request. Show checked bytes, computed effects and claimed labels separately. The [`pay`](src/wallet.ts) callback owns fee review, durable execution and a journal per peer and payment id, which keeps refusals too. Never send a payment again because its outcome is unknown. Revocation cannot recall a signature or dispatched payment.
* For `ark_sign_message`, the local approval includes `message.preimage` as lowercase hex. Decoding it and hashing the bytes with SHA-256 reproduces `message.digest`. Different field names, types and boundaries can describe the same bytes. Check the expected layout independently before claiming what a message does. The app can neither supply a preimage override nor change the granted prefix.
* Bind the optional contract policy to this peer using the wallet's own verified artifact, operator, live asset-free source, checkpoint script and complete script ownership test. The demo [pins a local artifact](demo/covenant.ts) and uses a synthetic source. The root artifact needs its own hash check. No app URL is fetched.

## Wire profile for implementers

This is an experimental Arkade extension. [NIP-47](https://github.com/nostr-protocol/nips/blob/master/47.md) supplies the envelopes, event kinds and correlation. [NWC-08](https://github.com/nostr-wallet-connect/nwc/blob/main/08.md) supplies the client-initiated Nostr pairing pattern. A generic Lightning NWC or WalletConnect wallet needs explicit support for these methods.

### Why extend a wallet protocol?

[WebLN](https://www.webln.guide/building-lightning-apps/webln-reference/webln.enable) and [Bitcoin Connect](https://github.com/getAlby/bitcoin-connect) show how little an app needs to know to request a Lightning payment. [WalletConnect Sign](https://specs.walletconnect.com/2.0/specs/clients/sign/namespaces) negotiates account, chain and method permissions. An Arkade connection must also bind the operator and payout program. A WalletConnect adapter could reuse the same checks once both peers agree on the methods.

[Sats Connect](https://docs.xverse.app/sats-connect/bitcoin-methods/signpsbt) lets an app propose a Bitcoin PSBT and select signing inputs. Here the wallet also needs the checkpoint, registered contract and emulator packet. And while [EIP-712](https://eips.ethereum.org/EIPS/eip-712) signs structured types with a domain, an existing Arkade contract fixes the exact preimage it checks. The typed fields below reproduce those bytes. Wallet review follows the distinction between verified data and app claims in [Liquid's clear signing proposal](https://github.com/ElementsProject/ELIPs/blob/main/elip-0206.mediawiki).

### Requests

| Method | Contract |
| --- | --- |
| `connect` | Frame only. [ConnectParams](src/protocol.ts) includes all required methods, `get_info` among them. Grant the entire set or refuse. Before approval `get_info` reveals only alias, network, operator and `connect` support. |
| `get_info` | Granted methods plus `arkade` with the SDK network name, lowercase x-only operator and signing keys, prefix, capabilities, key mode, payout address and program. Both network fields use SDK names, including `bitcoin` and `mutinynet`. This Arkade-only profile omits Lightning node details. |
| `logout` | Relay only, as in [NWC-14](https://github.com/nostr-wallet-connect/nwc/blob/main/14.md). Granted without a request and listed in `methods`. The wallet stores the end of the grant before it answers with `{}`. A repeated `logout` succeeds. Any other request then gets `UNAUTHORIZED`. An app also sends it when it gives up a pairing that the wallet has announced. |
| `get_balance` | [Balance and wire units](src/protocol.ts) returned by the wallet. |
| `ark_pay` | `{ id, recipients: [{ address, amount }], label? }` with one address and positive integer sat amount. The app chooses `id`, 16 random bytes in lowercase hex. On one connection the same `id` is always the same payment. The wallet executes it once per peer and returns `txid`. No asset, contract reference, multi-recipient or budget support. |
| `ark_sign_message` | The wallet hashes `ASCII(prefix) ‖ encoded fields` with SHA-256. An explicit `uint` is decimal encoded little-endian at the specified width. `bytes` is exact-width lowercase hex. Limit 520 bytes including prefix. The wallet returns digest and signature. Names, field boundaries and display hints are excluded. Fix the layout per action and commit a nonce or expiry in the fields where replay matters. See [vectors](test/messages.test.ts). |
| `ark_sign_tx` | Requires `contract_return_v1`. [Build](src/transaction.ts) one app transaction and checkpoint. The checkpoint spends a registered single-signature contract. The Arkade transaction spends the checkpoint and returns every sat to the wallet. The wallet reconstructs and byte-compares both PSBTs, clears emulator witnesses for `ArkadeTapSighash` and returns one signature. The app verifies it and fills the emulator witness with `completeContractReturn`. [Examples and refusals](test/transaction.test.ts) cover the exact profile. |

Requests carry `{method, params}`. Replies carry `{result_type, result, error}` with the inactive field null. Readers also accept an omitted inactive field. `USER_REJECTED` means that the user declined, `EXPIRED` that nobody answered in time, `UNAUTHORIZED` that the connection ended, `RESTRICTED` that the method was not granted, `RATE_LIMITED` that another request waits for the user and `UNEXPLAINED` that a check failed. Treat `INTERNAL` as an uncertain outcome.

A payment `id` is settled by a `txid`, by `USER_REJECTED`, or by [NIP-47's `INSUFFICIENT_BALANCE` and `PAYMENT_FAILED`](https://github.com/nostr-protocol/nips/blob/master/47.md#error-codes). A wallet answers `UNAUTHORIZED` or `RESTRICTED` only before it pays, so on the first request for an `id` they mean that nothing was sent. After anything else, also a timeout, the debit may have occurred or may still occur. The app asks again with the same `id`. Once an `id` is settled, the wallet repeats that answer to every request for it, also to an older one that arrives late. `pay` of the [client](src/client.ts) and of the [wallet](src/wallet.ts) document the rules for each side.

**Frames.** [Request envelopes](src/embedded.ts) carry `{arkadeConnect: 1, id, expiresAtMs, payload}`. The sender's deadline bounds approval: 60 seconds for a read and 300 for a request to the user. The wallet accepts at most 300. Both parties check source, origin and response correlation. Use a known parent origin. A browse link opens a page and grants nothing. After connecting, echo the returned `arkade.grantId` alongside the request method and params. A replacement grant invalidates older callers. Identical grants retain the same ID.

**Relay.** [Pairing links](src/links.ts) use `arkade+walletauth://<app-pubkey>` with public state, relay, name, request methods, metadata, optional expiry in Unix seconds and an optional `return_to` page. `arkade+browse://`, `web+arkade:` and wallet URL encoding are covered by [carrier vectors](test/links.test.ts). Decline spending limits and relay redirects. Ignore other options that you do not know, so that later apps can add hints. Use a fresh service communication key per connection because kind 13194 is replaceable by author. Sign the info event with `p`, `state`, `proof`, `extensions=08 14 ark` and `encryption=nip44_v2`. The metadata of a link must carry a random `nonce`, which no relay sees, and the [`proof`](src/pairing.ts) is made with it. The app ignores an info event without the right proof, so neither a relay nor a stranger can answer with a wallet of its own or stop the pairing. A second author with a proof before confirmation cancels pairing. Discovery lasts ten minutes at most. A sole responder can still be the wrong wallet if someone else saw the link. Always compare addresses.

[Encrypted traffic](src/relay.ts) uses 23194 and 23195, verified author and recipient, and `e` referencing request part zero. [Chunks](src/chunks.ts) share a random 16-byte hex `c` tag and `["chunk", index, count]` with zero-based decimal strings. Send parts of at most 40,000 bytes, so that an event fits the default limit of a strfry relay. Readers accept 60,000, a compatibility choice within [NIP-44 v2](https://github.com/nostr-protocol/nips/blob/master/44.md). At most 16 parts and eight incomplete sets per peer and kind. Drop a set when one of its parts expires. A request carries an `expiration` 300 seconds ahead, because a strfry relay keeps an ephemeral event for that time. An app gives up on a read after 60 seconds, but a wallet that comes back later still has to see a `logout`. Accept a request that is up to 120 seconds ahead of your clock, and add the difference to the time of your replies, because strfry refuses an ephemeral event that is more than 60 seconds old. Do not check the time of a reply or an announcement, because its `e` tag or `state` already binds it. Event deduplication is scoped to a subscription. A wallet that serves a pairing again after a restart must also remember the requests that it has answered, see [RelayHooks](src/relay.ts). A request that was still open comes back.

## Scope of the experiment

The package is private. It exposes no raw digest signing, wallet input signing, full coin list, standing approvals, intent proofs, notification stream or automatic key derivation. The experimental app-key path helper only reproduces a proposed index. A wallet needs authenticated origins and collision handling before enabling such keys. Broader transaction flows require wallet-side checks for asset movement, fees, coin reservations, checkpoint ownership and recovery, backed by operator integration tests.
