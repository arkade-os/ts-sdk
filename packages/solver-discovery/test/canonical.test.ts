import { test } from "node:test";
import assert from "node:assert/strict";
import { verifyCardSig } from "../src/canonical.ts";
import { KEYS, makeMarket, signed } from "./helpers.ts";

test("verifyCardSig: no card at all is false, not a throw", () => {
    assert.equal(verifyCardSig(null as never), false);
    assert.equal(verifyCardSig(undefined as never), false);
});

test("verifyCardSig: the signer's card verifies in any key order; tampered or malformed is false, never a throw", () => {
    const card = signed({
        version: 0,
        name: "alice",
        discovery_pubkey: KEYS[0].pk,
        markets: [makeMarket()],
    });
    assert.equal(verifyCardSig(card), true);
    const { sig, markets, ...rest } = card;
    const reordered = { markets, sig, ...rest };
    assert.equal(verifyCardSig(reordered), true);

    const renamed = { ...card, name: "bob" };
    assert.equal(verifyCardSig(renamed), false);
    assert.equal(verifyCardSig({ ...card, discovery_pubkey: KEYS[1].pk }), false);
    assert.equal(verifyCardSig({ ...card, sig: "zz" }), false);
    assert.equal(verifyCardSig({ ...card, sig: undefined }), false);
    assert.equal(verifyCardSig({ ...card, discovery_pubkey: 7 as never }), false);
});

test("verifyCardSig: a parsed __proto__ key is signed content, not a prototype to skip", () => {
    const card = signed({
        version: 0,
        name: "alice",
        discovery_pubkey: KEYS[0].pk,
        transports: { nostr: { relays: ["wss://r.example"] } },
        markets: [makeMarket()],
    });
    const tampered = JSON.parse(
        JSON.stringify(card).replace('"relays":', '"__proto__":{"x":1},"relays":'),
    );
    assert.ok(Object.hasOwn(tampered.transports.nostr, "__proto__"));
    assert.equal(verifyCardSig(tampered), false);
});
