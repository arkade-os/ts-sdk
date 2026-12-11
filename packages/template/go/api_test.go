package main

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/btcsuite/btcd/btcec/v2"
	"github.com/btcsuite/btcd/psbt/v2"
	"github.com/btcsuite/btcd/wire/v2"
	"github.com/stretchr/testify/require"

	"github.com/arkade-os/executor/pkg/template"
)

func call(t *testing.T, op string, req any) map[string]any {
	t.Helper()
	raw, ok := req.(string)
	if !ok {
		b, err := json.Marshal(req)
		require.NoError(t, err)
		raw = string(b)
	}
	out, err := Handle(op, []byte(raw))
	require.NoError(t, err)
	var m map[string]any
	require.NoError(t, json.Unmarshal(out, &m))
	return m
}

func read(t *testing.T, name string) string {
	t.Helper()
	b, err := os.ReadFile(filepath.Join("testdata", name))
	require.NoError(t, err)
	return string(b)
}

func keyHex(n byte) string {
	var b [32]byte
	b[31] = n
	_, pub := btcec.PrivKeyFromBytes(b[:])
	return hex.EncodeToString(pub.SerializeCompressed())
}

func TestTemplateIDMatchesVectors(t *testing.T) {
	var ids map[string]string
	require.NoError(t, json.Unmarshal([]byte(read(t, "ids.json")), &ids))
	require.NotEmpty(t, ids)
	for name, id := range ids {
		require.Equal(t, id, call(t, "templateId", read(t, name))["id"], name)
	}
}

// onchainRequest spends a 100_000 sat coin locked to the minimal template's contract.
func onchainRequest(t *testing.T) map[string]any {
	t.Helper()
	doc := read(t, "minimal.json")
	keys := map[string]string{"server": keyHex(1), "emulator": keyHex(3), "cosigner": keyHex(1)}
	d, err := template.Decode([]byte(doc))
	require.NoError(t, err)
	tmpl, err := template.Compile(d, nil)
	require.NoError(t, err)
	k := func(n byte) *btcec.PublicKey {
		b, _ := hex.DecodeString(keyHex(n))
		pub, err := btcec.ParsePubKey(b)
		require.NoError(t, err)
		return pub
	}
	inst, err := tmpl.Instantiate(template.Context{Keys: template.Keys{Operator: k(1), Emulator: k(3), BatchCosigner: k(1)}})
	require.NoError(t, err)
	pk := inst.PkScript(0)

	tx := wire.NewMsgTx(3)
	tx.AddTxIn(&wire.TxIn{PreviousOutPoint: wire.OutPoint{Index: 1}})
	tx.AddTxOut(wire.NewTxOut(100_000, pk))
	var buf bytes.Buffer
	require.NoError(t, tx.Serialize(&buf))
	return map[string]any{
		"document": doc,
		"keys":     keys,
		"sources": []any{map[string]any{
			"txid": tx.TxHash().String(), "vout": 0, "tx": hex.EncodeToString(buf.Bytes()),
			"amount": "100000", "confirms": 1,
		}},
		"fee": map[string]any{"onchainFeeRate": 5, "dust": "330"},
	}
}

func TestBuildOnchainMinimal(t *testing.T) {
	res := call(t, "build", onchainRequest(t))
	require.Nil(t, res["error"])
	// 129 vbytes at 5 sat/vb
	require.Equal(t, "645", res["fee"])
	require.EqualValues(t, -1, res["extension"])

	pkt, err := psbt.NewFromRawBytes(strings.NewReader(res["psbt"].(string)), true)
	require.NoError(t, err)
	require.Len(t, pkt.UnsignedTx.TxOut, 1)
	require.EqualValues(t, 100_000-645, pkt.UnsignedTx.TxOut[0].Value)
}

func TestBuildRejectsUnknownVariable(t *testing.T) {
	req := onchainRequest(t)
	req["variables"] = map[string]string{"nope": "00"}
	res := call(t, "build", req)
	require.NotEmpty(t, res["error"])
}
