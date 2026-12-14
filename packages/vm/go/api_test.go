package main

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"testing"

	"github.com/arkade-os/arkd/pkg/ark-lib/asset"
	"github.com/btcsuite/btcd/chainhash/v2"
	"github.com/btcsuite/btcd/txscript/v2"
	"github.com/btcsuite/btcd/wire/v2"
	"github.com/stretchr/testify/require"

	"github.com/arkade-os/emulator/pkg/arkade"
)

// twoInputTx is a transaction with two inputs and no outputs.
func twoInputTx(t *testing.T) string {
	t.Helper()
	tx := wire.NewMsgTx(2)
	for i := byte(1); i <= 2; i++ {
		tx.AddTxIn(wire.NewTxIn(&wire.OutPoint{Hash: chainhash.Hash{i}}, nil, nil))
	}
	var buf bytes.Buffer
	require.NoError(t, tx.Serialize(&buf))
	return hex.EncodeToString(buf.Bytes())
}

func script(t *testing.T, ops ...byte) string {
	t.Helper()
	b := txscript.NewScriptBuilder()
	for _, op := range ops {
		b.AddOp(op)
	}
	s, err := b.Script()
	require.NoError(t, err)
	return hex.EncodeToString(s)
}

func run(t *testing.T, req map[string]any) (executeResult, string) {
	t.Helper()
	if _, ok := req["tx"]; !ok {
		req["tx"] = twoInputTx(t)
		req["prevouts"] = []map[string]string{
			{"amount": "5000", "script": "5120" + hex.EncodeToString(bytes.Repeat([]byte{1}, 32))},
			{"amount": "700", "script": "00"},
		}
	}
	raw, err := json.Marshal(req)
	require.NoError(t, err)
	out, err := Handle("execute", raw)
	require.NoError(t, err)
	var fault struct{ Fault string }
	require.NoError(t, json.Unmarshal(out, &fault))
	var res executeResult
	require.NoError(t, json.Unmarshal(out, &res))
	return res, fault.Fault
}

func TestArithmetic(t *testing.T) {
	res, fault := run(t, map[string]any{
		"script": script(t, txscript.OP_1, txscript.OP_2, txscript.OP_ADD), "inputIndex": 0,
	})
	require.Empty(t, fault)
	require.Empty(t, res.Error)
	require.Equal(t, []string{"03"}, res.Stack)
	require.True(t, res.Valid)
}

func TestWitnessStack(t *testing.T) {
	res, _ := run(t, map[string]any{
		"script": script(t, txscript.OP_ADD), "stack": []string{"02", "03"}, "inputIndex": 0,
	})
	require.Equal(t, []string{"05"}, res.Stack)
	require.True(t, res.Valid)
}

func TestIntrospection(t *testing.T) {
	res, _ := run(t, map[string]any{
		"script": script(t, arkade.OP_INSPECTNUMINPUTS), "inputIndex": 1,
	})
	require.Equal(t, []string{"02"}, res.Stack)

	// the value of the input the script runs in, then of input 1
	res, _ = run(t, map[string]any{
		"script":     script(t, txscript.OP_0, arkade.OP_INSPECTINPUTVALUE, txscript.OP_1, arkade.OP_INSPECTINPUTVALUE),
		"inputIndex": 1,
	})
	require.Empty(t, res.Error)
	require.Equal(t, []string{"8813", "bc02"}, res.Stack)
}

func TestExpiry(t *testing.T) {
	res, _ := run(t, map[string]any{
		"script": script(t, arkade.OP_PUSHEXPIRY), "inputIndex": 0, "expiry": 1700000000,
	})
	require.Empty(t, res.Error)
	require.Equal(t, []string{"00f15365"}, res.Stack)

	res, _ = run(t, map[string]any{"script": script(t, arkade.OP_PUSHEXPIRY), "inputIndex": 0})
	require.NotEmpty(t, res.Error)
	require.False(t, res.Valid)
}

func TestAssetPacket(t *testing.T) {
	packet := asset.Packet{{
		AssetId: &asset.AssetId{Txid: chainhash.Hash{0x11}},
		Inputs:  []asset.AssetInput{{Type: asset.AssetInputTypeLocal, Vin: 0, Amount: 500}},
		Outputs: []asset.AssetOutput{{Type: asset.AssetOutputTypeLocal, Vout: 0, Amount: 500}},
	}}
	raw, err := packet.Serialize()
	require.NoError(t, err)
	s := script(t, arkade.OP_INSPECTNUMASSETGROUPS)

	res, fault := run(t, map[string]any{"script": s, "inputIndex": 0, "assetPacket": hex.EncodeToString(raw)})
	require.Empty(t, fault)
	require.Empty(t, res.Error)
	require.Equal(t, []string{"01"}, res.Stack)

	// without a packet the inputs hold no assets
	res, _ = run(t, map[string]any{"script": s, "inputIndex": 0})
	require.Empty(t, res.Error)
	require.Equal(t, []string{""}, res.Stack)
}

func TestFailingScript(t *testing.T) {
	res, fault := run(t, map[string]any{
		"script": script(t, txscript.OP_1, txscript.OP_0, txscript.OP_VERIFY), "inputIndex": 0,
	})
	require.Empty(t, fault)
	require.NotEmpty(t, res.Error)
	require.False(t, res.Valid)
	require.Equal(t, []string{"01"}, res.Stack)
}

func TestInvalidFinalState(t *testing.T) {
	res, _ := run(t, map[string]any{"script": script(t, txscript.OP_0), "inputIndex": 0})
	require.Empty(t, res.Error)
	require.False(t, res.Valid)
	require.Equal(t, []string{""}, res.Stack)
}

func TestMalformedRequests(t *testing.T) {
	s := script(t, txscript.OP_1)
	for name, req := range map[string]map[string]any{
		"bad script hex":     {"script": "zz", "inputIndex": 0},
		"bad stack hex":      {"script": s, "stack": []string{"q"}, "inputIndex": 0},
		"index out of range": {"script": s, "inputIndex": 2},
		"negative index":     {"script": s, "inputIndex": -1},
		"bad tx":             {"script": s, "inputIndex": 0, "tx": "00", "prevouts": []any{}},
		"missing prevouts":   {"script": s, "inputIndex": 0, "tx": twoInputTx(t), "prevouts": []any{}},
		"bad amount": {"script": s, "inputIndex": 0, "tx": twoInputTx(t), "prevouts": []map[string]string{
			{"amount": "x", "script": ""}, {"amount": "1", "script": ""},
		}},
		"bad asset packet": {"script": s, "inputIndex": 0, "assetPacket": "00ff"},
	} {
		t.Run(name, func(t *testing.T) {
			_, fault := run(t, req)
			require.NotEmpty(t, fault)
		})
	}
	out, err := Handle("execute", []byte("{"))
	require.NoError(t, err)
	require.Contains(t, string(out), "fault")
	out, _ = Handle("nope", nil)
	require.Contains(t, string(out), "unknown op")
}

func TestTrace(t *testing.T) {
	res, _ := run(t, map[string]any{
		"script": script(t, txscript.OP_1, txscript.OP_2, txscript.OP_ADD), "inputIndex": 0, "trace": true,
	})
	require.Equal(t, []step{
		{"01:0000: OP_1", []string{"01"}},
		{"01:0001: OP_2", []string{"01", "02"}},
		{"01:0002: OP_ADD", []string{"03"}},
	}, res.Steps)
	res, _ = run(t, map[string]any{"script": script(t, txscript.OP_1), "inputIndex": 0})
	require.Nil(t, res.Steps)
}

func TestVersion(t *testing.T) {
	out, err := Handle("version", nil)
	require.NoError(t, err)
	// the module version go.mod requires, so vmModule names the module imported
	require.Regexp(t, `^{"version":"v[0-9]`, string(out))
}
