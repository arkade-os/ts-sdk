import { compile } from "@arkade-os/compiler";
import { describe, expect, it } from "vitest";
import { DIA, OracleBeacon, Renewable } from "../src";

const fill = (len: number, seed: number) =>
    Uint8Array.from({ length: len }, (_, i) => (seed + i) & 0xff);

describe("OracleBeacon key-state codec", () => {
    it("roundtrips idle and staged states across 32B, 33B, 48B, and 96B keys", () => {
        for (const keyLen of [32, 33, 48, 96]) {
            const activeKey = fill(keyLen, 1);
            const idleEncoded = OracleBeacon.encodeKeyState({ activeKey });
            expect(idleEncoded.length).toBe(13 + keyLen);
            expect(idleEncoded[0]).toBe(0x01);
            expect(OracleBeacon.decodeKeyState(idleEncoded)).toEqual({
                activeKey,
                pendingKey: new Uint8Array(0),
                effectiveAt: 0n,
            });

            const pendingKey = fill(keyLen, 0x80);
            const effectiveAt = 1_750_000_000n;
            const stagedEncoded = OracleBeacon.encodeKeyState({
                activeKey,
                pendingKey,
                effectiveAt,
            });
            expect(stagedEncoded.length).toBe(13 + keyLen * 2);
            expect(OracleBeacon.decodeKeyState(stagedEncoded)).toEqual({
                activeKey,
                pendingKey,
                effectiveAt,
            });
        }

        // Decode from a non-zero byteOffset subarray and isolate decoded keys from input mutation.
        const maxInt64 = 0x7fffffffffffffffn;
        const pkt = OracleBeacon.encodeKeyState({
            activeKey: fill(32, 3),
            pendingKey: fill(33, 9),
            effectiveAt: maxInt64,
        });
        const padded = new Uint8Array(pkt.length + 5);
        padded.set(pkt, 3);
        const decoded = OracleBeacon.decodeKeyState(padded.subarray(3, 3 + pkt.length));
        padded.fill(0);
        expect(decoded).toEqual({
            activeKey: fill(32, 3),
            pendingKey: fill(33, 9),
            effectiveAt: maxInt64,
        });
    });

    it("enforces the 253-byte per-key cap (519-byte max packet) and int64 effectiveAt cap", () => {
        const maxStaged = OracleBeacon.encodeKeyState({
            activeKey: fill(253, 1),
            pendingKey: fill(253, 2),
            effectiveAt: 0x7fffffffffffffffn,
        });
        expect(maxStaged.length).toBe(519);
        expect(OracleBeacon.decodeKeyState(maxStaged)).toEqual({
            activeKey: fill(253, 1),
            pendingKey: fill(253, 2),
            effectiveAt: 0x7fffffffffffffffn,
        });

        expect(() => OracleBeacon.encodeKeyState({ activeKey: fill(254, 1) })).toThrow(/253/);
        expect(() =>
            OracleBeacon.encodeKeyState({
                activeKey: fill(32, 1),
                pendingKey: fill(254, 2),
                effectiveAt: 1n,
            }),
        ).toThrow(/253/);
        expect(() =>
            OracleBeacon.encodeKeyState({
                activeKey: fill(32, 1),
                pendingKey: fill(32, 2),
                effectiveAt: 0x8000000000000000n,
            }),
        ).toThrow(/int64/);

        const raw254Active = new Uint8Array(13 + 254);
        raw254Active[0] = 0x01;
        new DataView(raw254Active.buffer).setUint16(1, 254, true);
        expect(() => OracleBeacon.decodeKeyState(raw254Active)).toThrow(/activeKey/);

        const raw254Pending = new Uint8Array(13 + 32 + 254);
        raw254Pending[0] = 0x01;
        const viewPending = new DataView(raw254Pending.buffer);
        viewPending.setUint16(1, 32, true);
        viewPending.setUint16(35, 254, true);
        viewPending.setBigUint64(raw254Pending.length - 8, 1n, true);
        expect(() => OracleBeacon.decodeKeyState(raw254Pending)).toThrow(/length/);

        const rawInt64Overflow = maxStaged.slice();
        new DataView(rawInt64Overflow.buffer).setBigUint64(
            rawInt64Overflow.length - 8,
            0x8000000000000000n,
            true,
        );
        expect(() => OracleBeacon.decodeKeyState(rawInt64Overflow)).toThrow(/int64/);
    });

    it("rejects malformed encode inputs", () => {
        const key = fill(32, 7);
        expect(() => OracleBeacon.encodeKeyState({ activeKey: new Uint8Array(0) })).toThrow(
            /activeKey/,
        );
        expect(() =>
            OracleBeacon.encodeKeyState({ activeKey: key, pendingKey: key, effectiveAt: -1n }),
        ).toThrow(/int64/);
        expect(() => OracleBeacon.encodeKeyState({ activeKey: key, pendingKey: key })).toThrow(
            /pendingKey/,
        );
        expect(() =>
            OracleBeacon.encodeKeyState({ activeKey: key, pendingKey: key, effectiveAt: 0n }),
        ).toThrow(/pendingKey/);
        expect(() => OracleBeacon.encodeKeyState({ activeKey: key, effectiveAt: 100n })).toThrow(
            /pendingKey/,
        );
        expect(() =>
            OracleBeacon.encodeKeyState({
                activeKey: key,
                pendingKey: new Uint8Array(0),
                effectiveAt: 100n,
            }),
        ).toThrow(/pendingKey/);
    });

    it("rejects malformed decode inputs", () => {
        const validIdle = OracleBeacon.encodeKeyState({ activeKey: fill(32, 1) });
        const validStaged = OracleBeacon.encodeKeyState({
            activeKey: fill(32, 1),
            pendingKey: fill(32, 2),
            effectiveAt: 100n,
        });

        expect(() => OracleBeacon.decodeKeyState(new Uint8Array(12))).toThrow(/length/);
        expect(() => OracleBeacon.decodeKeyState(new Uint8Array(521))).toThrow(/length/);
        const zeroActive = new Uint8Array(13);
        zeroActive[0] = 0x01;
        expect(() => OracleBeacon.decodeKeyState(zeroActive)).toThrow(/activeKey/);

        for (const version of [0x00, 0x02]) {
            const bad = validIdle.slice();
            bad[0] = version;
            expect(() => OracleBeacon.decodeKeyState(bad)).toThrow(/version/);
        }

        const badActiveLen = validIdle.slice();
        new DataView(badActiveLen.buffer).setUint16(1, 33, true);
        expect(() => OracleBeacon.decodeKeyState(badActiveLen)).toThrow(/activeKey/);

        const trailing = new Uint8Array(validIdle.length + 1);
        trailing.set(validIdle);
        expect(() => OracleBeacon.decodeKeyState(trailing)).toThrow(/length/);

        const truncatedPending = validStaged.slice(0, validStaged.length - 1);
        expect(() => OracleBeacon.decodeKeyState(truncatedPending)).toThrow(/length/);

        const nonZeroTsWhenIdle = validIdle.slice();
        new DataView(nonZeroTsWhenIdle.buffer).setBigUint64(validIdle.length - 8, 1n, true);
        expect(() => OracleBeacon.decodeKeyState(nonZeroTsWhenIdle)).toThrow(/staging/);

        const zeroTsWhenStaged = validStaged.slice();
        new DataView(zeroTsWhenStaged.buffer).setBigUint64(validStaged.length - 8, 0n, true);
        expect(() => OracleBeacon.decodeKeyState(zeroTsWhenStaged)).toThrow(/staging/);
    });
});

describe("OracleBeacon compilation", () => {
    it("compiles a concrete Schnorr beacon with expected leaves and matches a hand-flattened equivalent", async () => {
        const inheritedSrc = `pragma arkade ^0.3.0;
import { OracleBeacon } from "${OracleBeacon.path}";

contract SchnorrBeacon(
  AssetId beacon_id,
  pubkey admin,
  int key_update_delay,
  int message_packet_type,
  int key_packet_type,
  int renewal_window
) is OracleBeacon(beacon_id, admin, key_update_delay, message_packet_type, key_packet_type, renewal_window) {
  override private function verifyAttestation(
    bytes oracleKey,
    bytes prevMessage,
    bytes nextMessage,
    bytes proof
  ) {
    require(size(prevMessage) >= 8 && size(nextMessage) >= 8, "invalid message");
    let timestamp = bytes2uint(substr(nextMessage, 0, 8));
    require(timestamp > bytes2uint(substr(prevMessage, 0, 8)), "stale message");
    require(checkTime(timestamp), "future timestamp");
    require(size(oracleKey) == 32, "invalid oracle key");
    let digest = sha256("OracleBeacon" + beacon_id.txid + int2bytes(beacon_id.gidx, 4) + sha256(nextMessage));
    require(checkSigFromStack(signature(proof), oracleKey, digest), "invalid attestation");
  }
}`;

        const flattenedSrc = `pragma arkade ^0.3.0;

struct BeaconKeyState {
  bytes activeKey;
  bytes pendingKey;
  int effectiveAt;
}

contract SchnorrBeacon(
  AssetId beacon_id,
  pubkey admin,
  int key_update_delay,
  int message_packet_type,
  int key_packet_type,
  int renewal_window
) {
  const int MAX_KEY_LEN = 253;
  const int MAX_EFFECTIVE_AT = 9223372036854775807;

  private function requireBeaconIdentity() {
    require(
      message_packet_type >= 2 && key_packet_type >= 2 && message_packet_type != key_packet_type,
      "invalid packet types"
    );
    require(size(admin) == 32, "invalid admin pubkey");
    require(tx.inputs[this.activeInputIndex].assets.lookup(beacon_id) == 1, "missing beacon id");
    let group = tx.assetGroups.lookup(beacon_id);
    require(group.sumInputs == 1 && group.sumOutputs == 1, "beacon id supply");
  }

  private function requireBeaconContinuation(int outputIndex) {
    require(!tx.proof.has("type"), "beacon path in a proof");
    requireBeaconIdentity();
    require(this.tunnel(outputIndex), "beacon continuation");
  }

  private function parseKeyPacket(bytes pkt) BeaconKeyState {
    let total = size(pkt);
    require(total >= 13, "key packet too short");
    require(substr(pkt, 0, 1) == 0x01, "unsupported key packet version");
    let activeLen = bytes2uint(substr(pkt, 1, 2));
    require(
      activeLen > 0 && activeLen <= MAX_KEY_LEN && 13 + activeLen <= total,
      "invalid active key length"
    );
    let activeKey = substr(pkt, 3, activeLen);
    let pendingLen = bytes2uint(substr(pkt, 3 + activeLen, 2));
    require(
      pendingLen <= MAX_KEY_LEN && total == 13 + activeLen + pendingLen,
      "invalid key packet length"
    );
    let pendingKey = substr(pkt, 5 + activeLen, pendingLen);
    let effectiveAt = bytes2uint(substr(pkt, 5 + activeLen + pendingLen, 8));
    require(effectiveAt <= MAX_EFFECTIVE_AT, "effectiveAt overflow");
    require(
      (pendingLen == 0 && effectiveAt == 0) || (pendingLen > 0 && effectiveAt > 0),
      "invalid key staging state"
    );
    return BeaconKeyState { activeKey: activeKey, pendingKey: pendingKey, effectiveAt: effectiveAt };
  }

  private function verifyAttestation(
    bytes oracleKey,
    bytes prevMessage,
    bytes nextMessage,
    bytes proof
  ) {
    require(size(prevMessage) >= 8 && size(nextMessage) >= 8, "invalid message");
    let timestamp = bytes2uint(substr(nextMessage, 0, 8));
    require(timestamp > bytes2uint(substr(prevMessage, 0, 8)), "stale message");
    require(checkTime(timestamp), "future timestamp");
    require(size(oracleKey) == 32, "invalid oracle key");
    let digest = sha256("OracleBeacon" + beacon_id.txid + int2bytes(beacon_id.gidx, 4) + sha256(nextMessage));
    require(checkSigFromStack(signature(proof), oracleKey, digest), "invalid attestation");
  }

  function read(int outputIndex) {
    requireBeaconContinuation(outputIndex);
    require(
      tx.packet(message_packet_type) == tx.inputs[this.activeInputIndex].packet(message_packet_type),
      "message packet changed"
    );
    require(
      tx.packet(key_packet_type) == tx.inputs[this.activeInputIndex].packet(key_packet_type),
      "key packet changed"
    );
  }

  function update(int outputIndex, bytes proof) {
    requireBeaconContinuation(outputIndex);
    let prevKeyPkt = tx.inputs[this.activeInputIndex].packet(key_packet_type);
    require(tx.packet(key_packet_type) == prevKeyPkt, "key packet changed");
    let prevKey = parseKeyPacket(prevKeyPkt);
    require(prevKey.effectiveAt == 0 || !checkTime(prevKey.effectiveAt), "staged key active");
    verifyAttestation(
      prevKey.activeKey,
      tx.inputs[this.activeInputIndex].packet(message_packet_type),
      tx.packet(message_packet_type),
      proof
    );
  }

  function stageKeyUpdate(int outputIndex) {
    requireBeaconContinuation(outputIndex);
    require(
      tx.packet(message_packet_type) == tx.inputs[this.activeInputIndex].packet(message_packet_type),
      "message packet changed"
    );
    let prev = parseKeyPacket(tx.inputs[this.activeInputIndex].packet(key_packet_type));
    require(prev.effectiveAt == 0, "key update already staged");
    let next = parseKeyPacket(tx.packet(key_packet_type));
    require(next.activeKey == prev.activeKey, "active key changed");
    require(next.effectiveAt > 0, "missing staged key");
    require(key_update_delay > 0 && next.effectiveAt > key_update_delay, "invalid key update delay");
    require(!checkTime(next.effectiveAt - key_update_delay), "key update delay too short");
  }

  function stageKeyUpdate(signature adminSig, signature operatorSig) tapscript {
    require(checkMultisig([admin, tweak(operator, stageKeyUpdate)], [adminSig, operatorSig]));
  }

  function cancelKeyUpdate(int outputIndex) {
    requireBeaconContinuation(outputIndex);
    require(
      tx.packet(message_packet_type) == tx.inputs[this.activeInputIndex].packet(message_packet_type),
      "message packet changed"
    );
    let prevPkt = tx.inputs[this.activeInputIndex].packet(key_packet_type);
    let prev = parseKeyPacket(prevPkt);
    require(prev.effectiveAt > 0, "no staged key update");
    require(
      tx.packet(key_packet_type) == substr(prevPkt, 0, 3 + size(prev.activeKey)) + 0x00000000000000000000,
      "invalid cancelled key packet"
    );
  }

  function cancelKeyUpdate(signature adminSig, signature operatorSig) tapscript {
    require(checkMultisig([admin, tweak(operator, cancelKeyUpdate)], [adminSig, operatorSig]));
  }

  function finalizeKeyUpdate(int outputIndex) {
    requireBeaconContinuation(outputIndex);
    require(
      tx.packet(message_packet_type) == tx.inputs[this.activeInputIndex].packet(message_packet_type),
      "message packet changed"
    );
    let prevPkt = tx.inputs[this.activeInputIndex].packet(key_packet_type);
    let prev = parseKeyPacket(prevPkt);
    require(prev.effectiveAt > 0, "no staged key update");
    require(checkTime(prev.effectiveAt), "key update delay not elapsed");
    let expected = 0x01 + substr(prevPkt, 3 + size(prev.activeKey), 2 + size(prev.pendingKey)) + 0x00000000000000000000;
    require(tx.packet(key_packet_type) == expected, "invalid finalized key packet");
  }

  function renew() {
    requireRenewal(renewal_window);
    require(this.activeInputIndex == 1, "beacon must be the first proof input");
    requireBeaconIdentity();
    require(
      tx.packet(message_packet_type) == tx.inputs[this.activeInputIndex].packet(message_packet_type),
      "message packet changed"
    );
    require(
      tx.packet(key_packet_type) == tx.inputs[this.activeInputIndex].packet(key_packet_type),
      "key packet changed"
    );
  }

  function renew(signature operatorSig) tapscript {
    require(checkSig(operatorSig, tweak(operator, renew)));
  }
}`;

        const inherited = await compile(
            {
                entry: "schnorr-beacon.ark",
                files: { "schnorr-beacon.ark": inheritedSrc, ...OracleBeacon.files },
            },
            { debug: false },
        );
        const flattened = await compile(
            { entry: "schnorr-beacon.ark", files: { "schnorr-beacon.ark": flattenedSrc } },
            { debug: false },
        );

        expect(inherited.diagnostics).toEqual([]);
        expect(flattened.diagnostics).toEqual([]);
        expect(inherited.artifact?.structs).toBeUndefined();
        expect(inherited.artifact?.functions.map((f) => f.name).sort()).toEqual([
            "cancelKeyUpdate",
            "finalizeKeyUpdate",
            "read",
            "renew",
            "stageKeyUpdate",
            "update",
        ]);

        const leavesByGroup = Object.fromEntries(
            (inherited.artifact?.functions ?? []).map((f) => [f.name, f.leaves]),
        );
        for (const name of ["stageKeyUpdate", "cancelKeyUpdate"]) {
            expect(leavesByGroup[name]).toHaveLength(1);
            expect(leavesByGroup[name][0].asm).toEqual([
                "<admin>",
                "OP_CHECKSIGVERIFY",
                `<OPERATOR_KEY:${name}>`,
                "OP_CHECKSIG",
            ]);
        }
        for (const name of ["read", "update", "finalizeKeyUpdate", "renew"]) {
            expect(leavesByGroup[name]).toHaveLength(1);
            expect(leavesByGroup[name][0].asm).toEqual([`<OPERATOR_KEY:${name}>`, "OP_CHECKSIG"]);
        }
        for (const fn of inherited.artifact?.functions ?? []) {
            for (const leaf of fn.leaves) {
                expect(leaf.asm).not.toContain("OP_CHECKSEQUENCEVERIFY");
                expect(leaf.asm).not.toContain("<OPERATOR_KEY>");
            }
        }

        const arkadeAsmByGroup = Object.fromEntries(
            (inherited.artifact?.functions ?? []).map((f) => [f.name, f.arkade?.asm ?? []]),
        );
        for (const name of [
            "read",
            "update",
            "stageKeyUpdate",
            "cancelKeyUpdate",
            "finalizeKeyUpdate",
        ]) {
            expect(arkadeAsmByGroup[name]).toContain("OP_INSPECTINTENTMESSAGE");
        }
        expect(arkadeAsmByGroup.update.filter((op) => op === "OP_CHECKTIME")).toHaveLength(2);
        expect(arkadeAsmByGroup.renew).toContain("OP_PUSHCURRENTINPUTINDEX");
        expect(arkadeAsmByGroup.renew.join(" ")).toContain(
            "OP_PUSHCURRENTINPUTINDEX OP_1 OP_NUMEQUALVERIFY",
        );

        expect(inherited.artifact?.codeHash).toBe(flattened.artifact?.codeHash);
    });

    it("rejects extending OracleBeacon without implementing verifyAttestation", async () => {
        const missingVerifierSrc = `pragma arkade ^0.3.0;
import { OracleBeacon } from "${OracleBeacon.path}";

contract IncompleteBeacon(
  AssetId beacon_id,
  pubkey admin,
  int key_update_delay,
  int message_packet_type,
  int key_packet_type,
  int renewal_window
) is OracleBeacon(beacon_id, admin, key_update_delay, message_packet_type, key_packet_type, renewal_window) {}`;

        const { artifact, diagnostics } = await compile(
            {
                entry: "incomplete-beacon.ark",
                files: { "incomplete-beacon.ark": missingVerifierSrc, ...OracleBeacon.files },
            },
            { debug: false },
        );
        expect(artifact).toBeNull();
        expect(
            diagnostics.some(
                (d) => d.severity === "error" && d.message.includes("verifyAttestation"),
            ),
        ).toBe(true);
    });

    it("rejects overriding final renew() on OracleBeacon", async () => {
        const badRenewSrc = `pragma arkade ^0.3.0;
import { OracleBeacon } from "${OracleBeacon.path}";

contract BadRenewBeacon(
  AssetId beacon_id,
  pubkey admin,
  int key_update_delay,
  int message_packet_type,
  int key_packet_type,
  int renewal_window
) is OracleBeacon(beacon_id, admin, key_update_delay, message_packet_type, key_packet_type, renewal_window) {
  override private function verifyAttestation(bytes oracleKey, bytes prevMessage, bytes nextMessage, bytes proof) {
    require(size(prevMessage) > 0 && checkSigFromStack(signature(proof), oracleKey, sha256(nextMessage)));
  }

  override function renew() {
    super.renew();
  }
}`;

        const { artifact, diagnostics } = await compile(
            {
                entry: "bad-renew-beacon.ark",
                files: { "bad-renew-beacon.ark": badRenewSrc, ...OracleBeacon.files },
            },
            { debug: false },
        );
        expect(artifact).toBeNull();
        expect(diagnostics.some((d) => d.severity === "error" && d.message.includes("renew"))).toBe(
            true,
        );
    });

    it("compiles a concrete beacon implementing verifyAttestation and extending update() with super.update()", async () => {
        const extendedUpdateSrc = `pragma arkade ^0.3.0;
import { OracleBeacon } from "${OracleBeacon.path}";

contract GuardedBeacon(
  AssetId beacon_id,
  pubkey admin,
  int key_update_delay,
  int message_packet_type,
  int key_packet_type,
  int renewal_window,
  int max_msg_len
) is OracleBeacon(beacon_id, admin, key_update_delay, message_packet_type, key_packet_type, renewal_window) {
  override private function verifyAttestation(
    bytes oracleKey,
    bytes prevMessage,
    bytes nextMessage,
    bytes proof
  ) {
    require(size(prevMessage) >= 8 && size(nextMessage) >= 8, "invalid message");
    let timestamp = bytes2uint(substr(nextMessage, 0, 8));
    require(timestamp > bytes2uint(substr(prevMessage, 0, 8)), "stale message");
    require(checkTime(timestamp), "future timestamp");
    require(size(oracleKey) == 32, "invalid oracle key");
    let digest = sha256("OracleBeacon" + beacon_id.txid + int2bytes(beacon_id.gidx, 4) + sha256(nextMessage));
    require(checkSigFromStack(signature(proof), oracleKey, digest), "invalid attestation");
  }

  override function update(int outputIndex, bytes proof) {
    super.update(outputIndex, proof);
    require(size(tx.packet(message_packet_type)) <= max_msg_len, "message too large");
  }
}`;

        const { artifact, diagnostics } = await compile(
            {
                entry: "guarded-beacon.ark",
                files: { "guarded-beacon.ark": extendedUpdateSrc, ...OracleBeacon.files },
            },
            { debug: false },
        );
        expect(diagnostics).toEqual([]);
        const updateFn = artifact?.functions.find((f) => f.name === "update");
        expect(updateFn?.arkade?.asm).toContain("OP_CHECKSIGFROMSTACK");
        expect(updateFn?.arkade?.asm).toContain("OP_TUNNEL");
        expect(updateFn?.arkade?.asm).toContain("<max_msg_len>");
    });

    it("compiles a concrete DIA beacon with 32-byte price and 33-byte compressed key", async () => {
        const diaBeaconSrc = `pragma arkade ^0.3.0;
import { DIA } from "${DIA.path}";
import { OracleBeacon } from "${OracleBeacon.path}";

contract DiaBeacon(
  AssetId beacon_id,
  pubkey admin,
  int key_update_delay,
  int message_packet_type,
  int key_packet_type,
  int renewal_window,
  bytes symbol
) is OracleBeacon(beacon_id, admin, key_update_delay, message_packet_type, key_packet_type, renewal_window) {
  override private function verifyAttestation(
    bytes oracleKey,
    bytes prevMessage,
    bytes nextMessage,
    bytes proof
  ) {
    require(size(prevMessage) == 40 && size(nextMessage) == 40, "invalid message");
    let timestamp = bytes2uint(substr(nextMessage, 0, 8));
    require(timestamp > bytes2uint(substr(prevMessage, 0, 8)), "stale message");
    require(checkTime(timestamp), "future message");
    let price = bytes2uint(substr(nextMessage, 8, 32));
    require(size(proof) == 80, "invalid proof");
    let nonce = bytes2uint(substr(proof, 0, 8));
    let expiry = bytes2uint(substr(proof, 8, 8));
    require(expiry > timestamp && !checkTime(expiry), "expired intent");
    let sig = signature(substr(proof, 16, 64));
    DIA.verify(oracleKey, symbol, price, timestamp, nonce, expiry, sig);
  }
}`;

        const { artifact, diagnostics } = await compile(
            {
                entry: "dia-beacon.ark",
                files: { "dia-beacon.ark": diaBeaconSrc, ...OracleBeacon.files },
            },
            { debug: false },
        );
        expect(diagnostics).toEqual([]);
        const updateFn = artifact?.functions.find((f) => f.name === "update");
        expect(updateFn?.arkade?.asm).toContain("OP_CHECKSIGFROMSTACK");
        expect(updateFn?.arkade?.asm).toContain("OP_TUNNEL");
    });

    it("resolves ../lifecycle/renewable.ark without duplicate-file errors when both OracleBeacon and Renewable are imported", async () => {
        const dualImportSrc = `pragma arkade ^0.3.0;
import { Renewable } from "${Renewable.path}";
import { OracleBeacon } from "${OracleBeacon.path}";

contract DualImportBeacon(
  AssetId beacon_id,
  pubkey admin,
  int key_update_delay,
  int message_packet_type,
  int key_packet_type,
  int renewal_window
) is OracleBeacon(beacon_id, admin, key_update_delay, message_packet_type, key_packet_type, renewal_window) {
  override private function verifyAttestation(
    bytes oracleKey,
    bytes prevMessage,
    bytes nextMessage,
    bytes proof
  ) {
    require(size(prevMessage) >= 8 && size(nextMessage) >= 8, "invalid message");
    let timestamp = bytes2uint(substr(nextMessage, 0, 8));
    require(timestamp > bytes2uint(substr(prevMessage, 0, 8)), "stale message");
    require(checkTime(timestamp), "future timestamp");
    require(size(oracleKey) == 32, "invalid oracle key");
    let digest = sha256("OracleBeacon" + beacon_id.txid + int2bytes(beacon_id.gidx, 4) + sha256(nextMessage));
    require(checkSigFromStack(signature(proof), oracleKey, digest), "invalid attestation");
  }
}`;

        const { artifact, diagnostics } = await compile(
            {
                entry: "dual-import-beacon.ark",
                files: { "dual-import-beacon.ark": dualImportSrc, ...OracleBeacon.files },
            },
            { debug: false },
        );
        expect(diagnostics).toEqual([]);
        expect(Object.keys(artifact?.source?.files ?? {}).sort()).toEqual([
            Renewable.path,
            OracleBeacon.path,
            "dual-import-beacon.ark",
        ]);
        expect(artifact?.functions.map((f) => f.name).sort()).toEqual([
            "cancelKeyUpdate",
            "finalizeKeyUpdate",
            "read",
            "renew",
            "stageKeyUpdate",
            "update",
        ]);
    });

    it("compiles a consumer contract authenticating beacon_id and reading the message packet", async () => {
        const readerSrc = `pragma arkade ^0.3.0;

contract BeaconReader(
  AssetId beacon_id,
  int message_packet_type,
  int floor,
  int max_age,
  pubkey beneficiary,
  pubkey owner
) {
  function settle(int beaconVin, signature beneficiarySig) {
    require(tx.inputs[beaconVin].assets.lookup(beacon_id) == 1, "missing beacon");
    let msg = tx.packet(message_packet_type);
    require(size(msg) == 16, "invalid message");
    let timestamp = bytes2uint(substr(msg, 0, 8));
    let price = bytes2uint(substr(msg, 8, 8));
    require(!checkTime(timestamp + max_age), "stale price");
    require(price >= floor, "below floor");
    require(checkSig(beneficiarySig, beneficiary), "beneficiary");
  }

  function exit(signature ownerSig) tapscript {
    require(older(operatorExitDelay));
    require(checkSig(ownerSig, owner));
  }
}`;

        const { artifact, diagnostics } = await compile(
            { entry: "beacon-reader.ark", files: { "beacon-reader.ark": readerSrc } },
            { debug: false },
        );
        expect(diagnostics).toEqual([]);
        const settleFn = artifact?.functions.find((f) => f.name === "settle");
        expect(settleFn?.arkade?.asm).toContain("OP_INSPECTINASSETLOOKUP");
        expect(settleFn?.arkade?.asm).toContain("OP_INSPECTPACKET");
        const exitFn = artifact?.functions.find((f) => f.name === "exit");
        expect(exitFn?.leaves[0]?.asm).toContain("OP_CHECKSEQUENCEVERIFY");
    });
});
