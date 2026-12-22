package main

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"slices"
	"testing"

	"github.com/btcsuite/btcd/btcec/v2"
	"github.com/btcsuite/btcd/btcec/v2/schnorr"
	"github.com/btcsuite/btcd/chainhash/v2"
	"github.com/btcsuite/btcd/txscript/v2"
	"github.com/btcsuite/btcd/wire/v2"

	"github.com/arkade-os/emulator/pkg/arkade"
)

// A signature made over the arkade sighash of one leaf verifies in a spend through that leaf only.
func TestSpendChecksSignatures(t *testing.T) {
	checksig := func(key *btcec.PublicKey) []byte {
		return append(append([]byte{txscript.OP_DATA_32}, schnorr.SerializePubKey(key)...), txscript.OP_CHECKSIG)
	}
	user, _ := btcec.NewPrivateKey()
	operator, _ := btcec.NewPrivateKey()
	leaf, otherLeaf := checksig(operator.PubKey()), checksig(user.PubKey())

	tx := wire.NewMsgTx(2)
	tx.AddTxIn(wire.NewTxIn(&wire.OutPoint{Hash: chainhash.Hash{1}}, nil, nil))
	tx.AddTxOut(wire.NewTxOut(4000, []byte{txscript.OP_1, txscript.OP_DATA_32, 33: 0}))
	prevout := wire.NewTxOut(5000, []byte{txscript.OP_1, txscript.OP_DATA_32, 33: 1})
	f := &fetcher{outs: map[wire.OutPoint]*wire.TxOut{tx.TxIn[0].PreviousOutPoint: prevout}}
	hash, err := arkade.CalcArkadeScriptSignatureHash(
		txscript.NewTxSigHashes(tx, f), txscript.SigHashDefault, tx, 0, f, txscript.NewBaseTapLeaf(leaf),
	)
	if err != nil {
		t.Fatal(err)
	}
	sig, err := schnorr.Sign(user, hash)
	if err != nil {
		t.Fatal(err)
	}
	var raw bytes.Buffer
	if err := tx.Serialize(&raw); err != nil {
		t.Fatal(err)
	}

	for name, c := range map[string]struct {
		leaf  []byte
		valid bool
	}{"the signed leaf": {leaf, true}, "another leaf": {otherLeaf, false}} {
		t.Run(name, func(t *testing.T) {
			req, _ := json.Marshal(map[string]any{
				"script":     hex.EncodeToString(checksig(user.PubKey())),
				"stack":      []string{hex.EncodeToString(sig.Serialize())},
				"tx":         hex.EncodeToString(raw.Bytes()),
				"inputIndex": 0,
				"prevouts":   []map[string]string{{"amount": "5000", "script": hex.EncodeToString(prevout.PkScript)}},
				"leaf":       hex.EncodeToString(c.leaf),
				"trace":      true,
			})
			out, err := execute(req)
			if err != nil {
				t.Fatal(err)
			}
			res := out.(executeResult)
			if res.Valid != c.valid || (res.Error == "") != c.valid {
				t.Fatalf("valid %v, error %q", res.Valid, res.Error)
			}
			if len(res.Steps) != 2 || res.Steps[1].Opcode != "01:0001: OP_CHECKSIG" {
				t.Fatalf("steps %+v", res.Steps)
			}
			if c.valid && (len(res.Stack) != 1 || res.Stack[0] != "01") {
				t.Fatalf("stack %v", res.Stack)
			}
		})
	}

	// In an Ark tx the prevout is a checkpoint: the signature commits to its script, and
	// introspection reads the script of the vtxo behind it.
	t.Run("a vtxo behind a checkpoint", func(t *testing.T) {
		vtxo := []byte{txscript.OP_1, txscript.OP_DATA_32, 33: 2}
		req, _ := json.Marshal(map[string]any{
			"script": hex.EncodeToString(slices.Concat(
				checksig(user.PubKey()),
				[]byte{txscript.OP_VERIFY, txscript.OP_0, arkade.OP_INSPECTINPUTSCRIPTPUBKEY, txscript.OP_DROP},
				vtxo[1:], []byte{txscript.OP_EQUAL},
			)),
			"stack":      []string{hex.EncodeToString(sig.Serialize())},
			"tx":         hex.EncodeToString(raw.Bytes()),
			"inputIndex": 0,
			"prevouts": []map[string]string{{
				"amount": "5000", "script": hex.EncodeToString(prevout.PkScript), "vtxoScript": hex.EncodeToString(vtxo),
			}},
			"leaf": hex.EncodeToString(leaf),
		})
		out, err := execute(req)
		if err != nil {
			t.Fatal(err)
		}
		if res := out.(executeResult); !res.Valid {
			t.Fatal(res.Error)
		}
	})
}
