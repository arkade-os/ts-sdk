// @arkade-os/solver-discovery — a portable ESM client for discovering solver price
// feeds from Arkade solver registries. Runs in browsers, Node, and Expo /
// React Native. Nostr discovery loads its relay reader on demand. The optional
// ./react subpath imports React.
//
// Typical flow:
//   const { markets } = await discover({}); // this network's published index; [] opts out
//   const market = bestMarket(markets, { baseId: "arkade:bitcoin/slip44:0", quoteId: DEPIX_ID, wantSide: "quote" });
//   const plan   = await quoteOffer(market, { give: "base", giveAmount: "0.01" });
//   // plan.receive.display is the human amount received; plan.receive.atomic the
//   // wantAmount to request; then createOffer(...) as usual.

export * from "./types.ts";
export * from "./registries.ts";
export * from "./validate.ts";
export * from "./pricing.ts";
export * from "./assets.ts";
export * from "./offer.ts";
export * from "./feed.ts";
export * from "./discovery.ts";
export * from "./project.ts";
export * from "./solverRouting.ts";
export { verifyCardSig } from "./canonical.ts";
