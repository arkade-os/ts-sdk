package main

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"strconv"
	"time"

	arklib "github.com/arkade-os/arkd/pkg/ark-lib"
	"github.com/btcsuite/btcd/btcec/v2"
	"github.com/btcsuite/btcd/chainhash/v2"
	"github.com/btcsuite/btcd/wire/v2"

	"github.com/arkade-os/executor/pkg/template"
	"github.com/arkade-os/executor/pkg/template/artifact"
)

type keysJSON struct {
	Server   string `json:"server"`
	Emulator string `json:"emulator"`
	Cosigner string `json:"cosigner"`
	// The operator's unilateral exit delay, as arkd reports it: blocks below 512, else seconds.
	ExitDelay string `json:"exitDelay"`
}

type assetJSON struct {
	ID     string `json:"id"`
	Amount string `json:"amount"`
}

type sourceJSON struct {
	Txid      string      `json:"txid"`
	Vout      uint32      `json:"vout"`
	Tx        string      `json:"tx"`
	Amount    string      `json:"amount"`
	Assets    []assetJSON `json:"assets"`
	Expiry    int64       `json:"expiry"`
	CreatedAt int64       `json:"createdAt"`
	Confirms  int         `json:"confirms"`
	Swept     bool        `json:"swept"`
}

type buildRequest struct {
	Document  string            `json:"document"`
	Artifacts []string          `json:"artifacts"`
	Keys      keysJSON          `json:"keys"`
	Variables map[string]string `json:"variables"`
	Sources   []sourceJSON      `json:"sources"`
	Fee       struct {
		OnchainFeeRate *float64 `json:"onchainFeeRate"`
		Dust           string   `json:"dust"`
	} `json:"fee"`
}

// ops are the operations Handle runs, by name.
var ops = map[string]func([]byte) (any, error){
	"templateId": templateID,
	"artifactId": artifactID,
	"version": func([]byte) (any, error) {
		return map[string]string{"version": template.Version1}, nil
	},
	"build": build,
}

// Handle runs one op over JSON. Failures come back as {"error": message}, a panic included, so
// one bad request cannot stop the WebAssembly runtime that serves every later call.
func Handle(op string, req []byte) (resp []byte, err error) {
	defer func() {
		if r := recover(); r != nil {
			resp, err = json.Marshal(map[string]string{"error": fmt.Sprintf("%s: %v", op, r)})
		}
	}()
	var out any
	if run, ok := ops[op]; ok {
		out, err = run(req)
	} else {
		err = fmt.Errorf("unknown op %q", op)
	}
	if err != nil {
		out = map[string]string{"error": err.Error()}
	}
	return json.Marshal(out)
}

// templateID and artifactID take the raw document, not a JSON envelope.
func templateID(doc []byte) (any, error) {
	d, err := template.Decode(doc)
	if err != nil {
		return nil, err
	}
	return map[string]string{"id": d.ID()}, nil
}

func artifactID(raw []byte) (any, error) {
	a, err := artifact.Parse(raw)
	if err != nil {
		return nil, err
	}
	return map[string]string{"id": a.ID()}, nil
}

func pubkey(name, h string) (*btcec.PublicKey, error) {
	if h == "" {
		return nil, nil
	}
	b, err := hex.DecodeString(h)
	if err != nil {
		return nil, fmt.Errorf("%s key: %w", name, err)
	}
	k, err := btcec.ParsePubKey(b)
	if err != nil {
		return nil, fmt.Errorf("%s key: %w", name, err)
	}
	return k, nil
}

func exitDelay(s string) (arklib.RelativeLocktime, error) {
	if s == "" {
		return arklib.RelativeLocktime{}, nil
	}
	n, err := strconv.ParseUint(s, 10, 32)
	if err != nil {
		return arklib.RelativeLocktime{}, fmt.Errorf("exit delay must be a decimal string")
	}
	delay, rounded := arklib.ParseRelativeLocktime(uint32(n))
	if rounded {
		return delay, fmt.Errorf("exit delay %d is in seconds, so it must be a multiple of 512", n)
	}
	return delay, nil
}

func uint(name, s string) (uint64, error) {
	n, err := strconv.ParseUint(s, 10, 64)
	if err != nil {
		return 0, fmt.Errorf("%s must be a decimal string", name)
	}
	return n, nil
}

func source(s sourceJSON) (*template.Source, error) {
	raw, err := hex.DecodeString(s.Tx)
	if err != nil {
		return nil, fmt.Errorf("source tx: %w", err)
	}
	tx := wire.NewMsgTx(0)
	if err := tx.Deserialize(bytes.NewReader(raw)); err != nil {
		return nil, fmt.Errorf("source tx: %w", err)
	}
	hash, err := chainhash.NewHashFromStr(s.Txid)
	if err != nil {
		return nil, fmt.Errorf("source txid: %w", err)
	}
	if tx.TxHash() != *hash {
		return nil, fmt.Errorf("source tx does not hash to txid %s", s.Txid)
	}
	if int(s.Vout) >= len(tx.TxOut) {
		return nil, fmt.Errorf("source %s has no output %d", s.Txid, s.Vout)
	}
	amount, err := uint("source amount", s.Amount)
	if err != nil {
		return nil, err
	}
	out := &template.Source{
		Outpoint: wire.OutPoint{Hash: *hash, Index: s.Vout},
		Tx:       tx, Amount: amount, Confirms: s.Confirms, Swept: s.Swept,
	}
	if s.Expiry != 0 {
		out.Expiry = time.Unix(s.Expiry, 0)
	}
	if s.CreatedAt != 0 {
		out.CreatedAt = time.Unix(s.CreatedAt, 0)
	}
	for _, a := range s.Assets {
		id, err := hex.DecodeString(a.ID)
		if err != nil {
			return nil, fmt.Errorf("asset id: %w", err)
		}
		n, err := uint("asset amount", a.Amount)
		if err != nil {
			return nil, err
		}
		out.Assets = append(out.Assets, template.Asset{ID: id, Amount: n})
	}
	return out, nil
}

func build(raw []byte) (any, error) {
	var r buildRequest
	if err := json.Unmarshal(raw, &r); err != nil {
		return nil, err
	}
	doc, err := template.Decode([]byte(r.Document))
	if err != nil {
		return nil, err
	}
	arts := map[string]*artifact.Artifact{}
	for _, a := range r.Artifacts {
		parsed, err := artifact.Parse([]byte(a))
		if err != nil {
			return nil, err
		}
		arts[parsed.ID()] = parsed
	}
	tmpl, err := template.Compile(doc, arts)
	if err != nil {
		return nil, err
	}

	var keys template.Keys
	for _, k := range []struct {
		name, hex string
		dst       **btcec.PublicKey
	}{
		{"server", r.Keys.Server, &keys.Operator},
		{"emulator", r.Keys.Emulator, &keys.Emulator},
		{"cosigner", r.Keys.Cosigner, &keys.BatchCosigner},
	} {
		if *k.dst, err = pubkey(k.name, k.hex); err != nil {
			return nil, err
		}
	}
	if keys.ExitDelay, err = exitDelay(r.Keys.ExitDelay); err != nil {
		return nil, err
	}
	vars := map[string][]byte{}
	for name, h := range r.Variables {
		if vars[name], err = hex.DecodeString(h); err != nil {
			return nil, fmt.Errorf("variable %s: %w", name, err)
		}
	}
	bound, err := tmpl.Bind(template.Bindings{Keys: keys, Variables: vars})
	if err != nil {
		return nil, err
	}

	req := template.BuildRequest{}
	for _, s := range r.Sources {
		src, err := source(s)
		if err != nil {
			return nil, err
		}
		req.Sources = append(req.Sources, src)
	}
	if req.Fee.Dust, err = uint("fee dust", r.Fee.Dust); err != nil {
		return nil, err
	}
	if rate := r.Fee.OnchainFeeRate; rate != nil {
		req.Fee.Onchain = func(vsize int) uint64 { return uint64(float64(vsize) * *rate) }
	}
	act, err := bound.Build(req)
	if err != nil {
		return nil, err
	}
	b64, err := act.Tx.B64Encode()
	if err != nil {
		return nil, err
	}
	onchain := act.Onchain
	if onchain == nil {
		onchain = []int{}
	}
	return map[string]any{
		"psbt": b64, "extension": act.Extension,
		"fee": strconv.FormatUint(act.Fee, 10), "onchain": onchain,
	}, nil
}
