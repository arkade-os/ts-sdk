package main

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"math/bits"
	"strconv"
	"time"

	arklib "github.com/arkade-os/arkd/pkg/ark-lib"
	"github.com/arkade-os/arkd/pkg/ark-lib/arkfee"
	"github.com/btcsuite/btcd/btcec/v2"
	"github.com/btcsuite/btcd/chainhash/v2"
	"github.com/btcsuite/btcd/wire/v2"

	"github.com/arkade-os/executor/pkg/template"
	"github.com/arkade-os/executor/pkg/template/artifact"
)

// In every request, bytes are hex and amounts are decimal strings.

type compileRequest struct {
	Template  string            `json:"template"`
	Artifacts map[string]string `json:"artifacts"`
}

type bindRequest struct {
	compileRequest
	Keys      keysJSON          `json:"keys"`
	Variables map[string]string `json:"variables"`
	// Ciphertext to plaintext; absent, the variables are plaintexts.
	Decryption map[string]string `json:"decryption"`
}

type keysJSON struct {
	Operator      string `json:"operator"`
	Emulator      string `json:"emulator"`
	BatchCosigner string `json:"batchCosigner"`
	ExitDelay     *struct {
		Value string `json:"value"`
		Type  string `json:"type"`
	} `json:"exitDelay"`
}

type instantiateRequest struct {
	bindRequest
	DirectOnchain bool `json:"directOnchain"`
}

type buildRequest struct {
	bindRequest
	Sources []sourceJSON `json:"sources"`
	Coins   []int        `json:"coins"`
	Fee     feeJSON      `json:"fee"`
}

type sourceJSON struct {
	TxID   string  `json:"txid"`
	Vout   *uint32 `json:"vout"`
	Tx     string  `json:"tx"`
	Amount string  `json:"amount"`
	Assets []struct {
		ID     string `json:"id"`
		Amount string `json:"amount"`
	} `json:"assets"`
	// Unix seconds.
	Expiry    *uint64 `json:"expiry"`
	CreatedAt *uint64 `json:"createdAt"`
	Swept     bool    `json:"swept"`
}

type feeJSON struct {
	Dust               string  `json:"dust"`
	OnchainSatPerVbyte *string `json:"onchainSatPerVbyte"`
	Intent             struct {
		OffchainInput  string `json:"offchainInput"`
		OnchainInput   string `json:"onchainInput"`
		OffchainOutput string `json:"offchainOutput"`
		OnchainOutput  string `json:"onchainOutput"`
	} `json:"intent"`
}

type compileResult struct {
	ID        string   `json:"id"`
	SpendID   string   `json:"spendId"`
	Canonical string   `json:"canonical"`
	Sealed    []string `json:"sealed"`
}

type inputContract struct {
	PkScript   string   `json:"pkScript"`
	Tapscripts []string `json:"tapscripts"`
}

type instantiateResult struct {
	Inputs []inputContract `json:"inputs"`
	// Absent when the services can spend offline.
	OfflineRefusal *templateError `json:"offlineRefusal,omitempty"`
}

type buildResult struct {
	PSBT      string `json:"psbt"`
	Tx        string `json:"tx"`
	Fee       string `json:"fee"`
	Extension int    `json:"extension"`
	Onchain   []int  `json:"onchain"`
}

type templateError struct {
	Stage   string `json:"stage"`
	Code    string `json:"code"`
	Path    string `json:"path"`
	Message string `json:"message"`
}

func errorJSON(e *template.Error) templateError {
	return templateError{Stage: e.Stage, Code: e.Code, Path: e.Path, Message: e.Error()}
}

// ops are the operations main exposes, by name.
var ops = map[string]func([]byte) (any, error){
	"compile":     compile,
	"instantiate": instantiate,
	"build":       build,
}

// handle runs one op over JSON. The engine's refusal comes back as {"error": templateError}; a
// malformed request or a panic as {"fault": message}, so one bad request cannot stop the
// WebAssembly runtime that serves every later call.
func handle(op string, req []byte) (resp []byte) {
	defer func() {
		if r := recover(); r != nil {
			resp, _ = json.Marshal(map[string]string{"fault": fmt.Sprintf("%s: %v", op, r)})
		}
	}()
	out, err := ops[op](req)
	if err != nil {
		var refusal *template.Error
		if errors.As(err, &refusal) {
			out = map[string]templateError{"error": errorJSON(refusal)}
		} else {
			out = map[string]string{"fault": err.Error()}
		}
	}
	resp, _ = json.Marshal(out)
	return resp
}

// load compiles the document as the engine's vector harness does: only the artifacts it names are
// parsed, and Compile checks their ids. template.CompileDocuments reports a wrong id under another
// code.
func (r compileRequest) load() (*template.Document, *template.Template, error) {
	d, err := template.Decode([]byte(r.Template))
	if err != nil {
		return nil, nil, err
	}
	artifacts := map[string]*artifact.Artifact{}
	for _, id := range d.ArtifactIDs() {
		raw, ok := r.Artifacts[id]
		if !ok {
			continue // Compile reports it
		}
		a, err := artifact.ParseVersion(artifact.Version1, []byte(raw))
		if err != nil {
			return nil, nil, &template.Error{
				Stage: "compile", Code: "invalid_artifact",
				Cause: fmt.Errorf("artifact %s: %w", id, err),
			}
		}
		artifacts[id] = a
	}
	t, err := template.Compile(d, artifacts)
	return d, t, err
}

func (r bindRequest) bindings() (template.Bindings, template.Runtime, error) {
	b := template.Bindings{Variables: map[string][]byte{}}
	var runtime template.Runtime
	var err error
	for _, k := range []struct {
		name, hex string
		to        **btcec.PublicKey
	}{
		{"operator", r.Keys.Operator, &b.Keys.Operator},
		{"emulator", r.Keys.Emulator, &b.Keys.Emulator},
		{"batchCosigner", r.Keys.BatchCosigner, &b.Keys.BatchCosigner},
	} {
		if k.hex == "" {
			continue
		}
		if *k.to, err = publicKey(k.hex); err != nil {
			return b, runtime, fmt.Errorf("keys.%s: %w", k.name, err)
		}
	}
	if d := r.Keys.ExitDelay; d != nil {
		value, err := strconv.ParseUint(d.Value, 10, 32)
		if err != nil {
			return b, runtime, fmt.Errorf("keys.exitDelay.value: %w", err)
		}
		b.Keys.ExitDelay.Value = uint32(value)
		switch d.Type {
		case "seconds":
			b.Keys.ExitDelay.Type = arklib.LocktimeTypeSecond
		case "blocks":
			b.Keys.ExitDelay.Type = arklib.LocktimeTypeBlock
			// BIP68 reads the low 16 bits, and BIP68Sequence bounds only seconds.
			if value > arklib.SEQUENCE_LOCKTIME_MASK {
				return b, runtime, fmt.Errorf(
					"keys.exitDelay.value: %d blocks exceeds %d",
					value, arklib.SEQUENCE_LOCKTIME_MASK,
				)
			}
		default:
			return b, runtime, fmt.Errorf(`keys.exitDelay.type: %q is not "seconds" or "blocks"`, d.Type)
		}
	}
	for name, value := range r.Variables {
		if b.Variables[name], err = hex.DecodeString(value); err != nil {
			return b, runtime, fmt.Errorf("variable %q: %w", name, err)
		}
	}
	if r.Decryption == nil {
		return b, runtime, nil
	}
	plaintexts := map[string][]byte{} // by ciphertext
	for ciphertext, plaintext := range r.Decryption {
		c, err := hex.DecodeString(ciphertext)
		if err != nil {
			return b, runtime, fmt.Errorf("decryption ciphertext: %w", err)
		}
		if plaintexts[string(c)], err = hex.DecodeString(plaintext); err != nil {
			return b, runtime, fmt.Errorf("decryption plaintext: %w", err)
		}
	}
	runtime.Decrypt = func(ciphertext []byte) ([]byte, error) {
		p, ok := plaintexts[string(ciphertext)]
		if !ok {
			return nil, errors.New("no plaintext given for the ciphertext")
		}
		return bytes.Clone(p), nil
	}
	return b, runtime, nil
}

func publicKey(h string) (*btcec.PublicKey, error) {
	raw, err := hex.DecodeString(h)
	if err != nil {
		return nil, err
	}
	// ParsePubKey also takes uncompressed and hybrid keys.
	if len(raw) != btcec.PubKeyBytesLenCompressed {
		return nil, errors.New("not a compressed public key")
	}
	return btcec.ParsePubKey(raw)
}

func amount(s string) (uint64, error) {
	n, err := strconv.ParseUint(s, 10, 64)
	if err != nil {
		return 0, fmt.Errorf("%q is not a decimal string of satoshis or asset units", s)
	}
	return n, nil
}

func (s sourceJSON) source() (*template.Source, error) {
	// NewHashFromStr pads a short string.
	if len(s.TxID) != chainhash.MaxHashStringSize {
		return nil, errors.New("txid must be 64 hex characters")
	}
	txid, err := chainhash.NewHashFromStr(s.TxID)
	if err != nil {
		return nil, fmt.Errorf("txid: %w", err)
	}
	if s.Vout == nil {
		return nil, errors.New("missing vout")
	}
	raw, err := hex.DecodeString(s.Tx)
	if err != nil {
		return nil, fmt.Errorf("tx: %w", err)
	}
	tx, reader := wire.NewMsgTx(0), bytes.NewReader(raw)
	if err := tx.Deserialize(reader); err != nil {
		return nil, fmt.Errorf("tx: %w", err)
	}
	if reader.Len() != 0 {
		return nil, fmt.Errorf("tx: %d trailing bytes", reader.Len())
	}
	src := &template.Source{
		Outpoint: wire.OutPoint{Hash: *txid, Index: *s.Vout}, Tx: tx, Swept: s.Swept,
	}
	if src.Amount, err = amount(s.Amount); err != nil {
		return nil, fmt.Errorf("amount: %w", err)
	}
	for i, a := range s.Assets {
		id, err := hex.DecodeString(a.ID)
		if err != nil {
			return nil, fmt.Errorf("asset %d id: %w", i, err)
		}
		n, err := amount(a.Amount)
		if err != nil {
			return nil, fmt.Errorf("asset %d amount: %w", i, err)
		}
		src.Assets = append(src.Assets, template.Asset{ID: id, Amount: n})
	}
	if src.Expiry, err = unixTime(s.Expiry); err != nil {
		return nil, fmt.Errorf("expiry: %w", err)
	}
	if src.CreatedAt, err = unixTime(s.CreatedAt); err != nil {
		return nil, fmt.Errorf("createdAt: %w", err)
	}
	return src, nil
}

// unixTime is Go's zero time, the engine's "unset", for an absent value.
func unixTime(seconds *uint64) (time.Time, error) {
	if seconds == nil {
		return time.Time{}, nil
	}
	if *seconds > math.MaxInt64 {
		return time.Time{}, errors.New("out of range")
	}
	return time.Unix(int64(*seconds), 0), nil
}

func (f feeJSON) fee() (template.Fee, error) {
	out := template.Fee{Intent: arkfee.Config{
		IntentOffchainInputProgram:  f.Intent.OffchainInput,
		IntentOnchainInputProgram:   f.Intent.OnchainInput,
		IntentOffchainOutputProgram: f.Intent.OffchainOutput,
		IntentOnchainOutputProgram:  f.Intent.OnchainOutput,
	}}
	var err error
	if out.Dust, err = amount(f.Dust); err != nil {
		return out, fmt.Errorf("fee.dust: %w", err)
	}
	if f.OnchainSatPerVbyte != nil {
		rate, err := amount(*f.OnchainSatPerVbyte)
		if err != nil {
			return out, fmt.Errorf("fee.onchainSatPerVbyte: %w", err)
		}
		out.Onchain = func(vsize int) uint64 {
			// Saturate: a wrapped product would pass as a small fee.
			if high, low := bits.Mul64(uint64(vsize), rate); high == 0 {
				return low
			}
			return math.MaxUint64
		}
	}
	return out, nil
}

func compile(raw []byte) (any, error) {
	var r compileRequest
	if err := json.Unmarshal(raw, &r); err != nil {
		return nil, err
	}
	d, t, err := r.load()
	if err != nil {
		return nil, err
	}
	return compileResult{
		ID:        t.ID(),
		SpendID:   t.SpendID(),
		Canonical: hex.EncodeToString(d.Canonical()),
		Sealed:    append([]string{}, t.Sealed()...),
	}, nil
}

func instantiate(raw []byte) (any, error) {
	var r instantiateRequest
	if err := json.Unmarshal(raw, &r); err != nil {
		return nil, err
	}
	b, runtime, err := r.bindings()
	if err != nil {
		return nil, err
	}
	_, t, err := r.load()
	if err != nil {
		return nil, err
	}
	i, err := t.Instantiate(
		template.Context{Keys: b.Keys, Variables: b.Variables, Decrypt: runtime.Decrypt},
	)
	if err != nil {
		return nil, err
	}
	var res instantiateResult
	for slot := range t.Inputs() {
		res.Inputs = append(res.Inputs, inputContract{
			PkScript:   hex.EncodeToString(i.PkScript(slot)),
			Tapscripts: i.Tapscripts(slot),
		})
	}
	if err := i.OfflineSpend(r.DirectOnchain); err != nil {
		var refusal *template.Error
		if !errors.As(err, &refusal) {
			return nil, err
		}
		e := errorJSON(refusal)
		res.OfflineRefusal = &e
	}
	return res, nil
}

func build(raw []byte) (any, error) {
	var r buildRequest
	if err := json.Unmarshal(raw, &r); err != nil {
		return nil, err
	}
	b, runtime, err := r.bindings()
	if err != nil {
		return nil, err
	}
	sources := make([]*template.Source, len(r.Sources))
	for i, s := range r.Sources {
		if sources[i], err = s.source(); err != nil {
			return nil, fmt.Errorf("source %d: %w", i, err)
		}
	}
	fee, err := r.Fee.fee()
	if err != nil {
		return nil, err
	}
	_, t, err := r.load()
	if err != nil {
		return nil, err
	}
	bound, err := t.Bind(b)
	if err != nil {
		return nil, err
	}
	a, err := bound.Build(
		template.BuildRequest{Sources: sources, Coins: r.Coins, Fee: fee, Runtime: runtime},
	)
	if err != nil {
		return nil, err
	}
	var packet, tx bytes.Buffer
	if err := a.Tx.Serialize(&packet); err != nil {
		return nil, err
	}
	if err := a.Tx.UnsignedTx.Serialize(&tx); err != nil {
		return nil, err
	}
	return buildResult{
		PSBT:      hex.EncodeToString(packet.Bytes()),
		Tx:        hex.EncodeToString(tx.Bytes()),
		Fee:       strconv.FormatUint(a.Fee, 10),
		Extension: a.Extension,
		Onchain:   append([]int{}, a.Onchain...),
	}, nil
}
