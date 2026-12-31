# Arkade BTC → Base USDC PoC

Local page that receives Arkade BTC, opens a Breez bridge order to a Base USDC
recipient, pays the returned BOLT11 through `@arkade-os/swap`, and verifies the
USDC transfer on Base.

Breez bridging is mainnet-only. The Breez API key, wallet mnemonic, and bridge
status token stay in `poc/arkade-base-usdc/.data/` and are never committed.

```bash
pnpm install
pnpm start
```

Open `http://127.0.0.1:8787`. If `BREEZ_API_KEY` is unset, enter it on the page;
the value is stored locally and is not shown again.
