package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/btcsuite/btcd/psbt/v2"
	"github.com/stretchr/testify/require"
)

func read(t *testing.T, name string) string {
	t.Helper()
	b, err := os.ReadFile(filepath.Join("testdata", name))
	require.NoError(t, err)
	return string(b)
}

func call(t *testing.T, op, req string) map[string]any {
	t.Helper()
	out, err := Handle(op, []byte(req))
	require.NoError(t, err)
	var m map[string]any
	require.NoError(t, json.Unmarshal(out, &m))
	return m
}

func TestTemplateIDMatchesVectors(t *testing.T) {
	var ids map[string]string
	require.NoError(t, json.Unmarshal([]byte(read(t, "ids.json")), &ids))
	require.NotEmpty(t, ids)
	for name, id := range ids {
		require.Equal(t, id, call(t, "templateId", read(t, name))["id"], name)
	}
}

// onchain_request.json spends a 100_000 sat coin locked to minimal.json's contract.
func TestBuildOnchainMinimal(t *testing.T) {
	res := call(t, "build", read(t, "onchain_request.json"))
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
	var req map[string]any
	require.NoError(t, json.Unmarshal([]byte(read(t, "onchain_request.json")), &req))
	req["variables"] = map[string]string{"nope": "00"}
	raw, err := json.Marshal(req)
	require.NoError(t, err)
	require.NotEmpty(t, call(t, "build", string(raw))["error"])
}

// exit_delay_request.json adds an exit leaf behind <OPERATOR_EXIT_DELAY>, which the builder binds
// even though the spend takes another leaf.
func TestBuildBindsOperatorExitDelay(t *testing.T) {
	require.Nil(t, call(t, "build", read(t, "exit_delay_request.json"))["error"])

	for delay, want := range map[string]string{
		"":     "missing operator exit delay",
		"1000": "must be a multiple of 512",
	} {
		var req map[string]any
		require.NoError(t, json.Unmarshal([]byte(read(t, "exit_delay_request.json")), &req))
		req["keys"].(map[string]any)["exitDelay"] = delay
		raw, err := json.Marshal(req)
		require.NoError(t, err)
		require.Contains(t, call(t, "build", string(raw))["error"], want, delay)
	}
}

func TestHandleRecoversFromAPanic(t *testing.T) {
	ops["panics"] = func([]byte) (any, error) { panic("boom") }
	t.Cleanup(func() { delete(ops, "panics") })
	require.Equal(t, "panics: boom", call(t, "panics", "")["error"])
}
