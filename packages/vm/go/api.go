package main

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"runtime/debug"
	"strconv"

	"github.com/arkade-os/arkd/pkg/ark-lib/asset"
	"github.com/btcsuite/btcd/psbt/v2"
	"github.com/btcsuite/btcd/txscript/v2"
	"github.com/btcsuite/btcd/wire/v2"

	"github.com/arkade-os/emulator/pkg/arkade"
)

// vmModule is the Go module of the arkade package imported above.
const vmModule = "github.com/arkade-os/emulator/pkg/arkade"

// vmVersion is the version of vmModule the build embeds.
func vmVersion() string {
	if info, ok := debug.ReadBuildInfo(); ok {
		for _, dep := range info.Deps {
			if dep.Path == vmModule {
				return dep.Version
			}
		}
	}
	return "unknown"
}

type prevoutJSON struct {
	// Satoshis as a decimal string.
	Amount     string `json:"amount"`
	Script     string `json:"script"`
	VtxoScript string `json:"vtxoScript"`
	ArkTx      string `json:"arkTx"`
}

type executeRequest struct {
	Script        string        `json:"script"`
	Stack         []string      `json:"stack"`
	Tx            string        `json:"tx"`
	InputIndex    int           `json:"inputIndex"`
	Prevouts      []prevoutJSON `json:"prevouts"`
	Expiry        *int64        `json:"expiry"`
	IntentMessage string        `json:"intentMessage"`
	AssetPacket   string        `json:"assetPacket"`
	Leaf          string        `json:"leaf"`
	Trace         bool          `json:"trace"`
}

// options are the settings a run takes with or without a leaf.
func (r executeRequest) options() (opts []arkade.ExecuteOption) {
	if r.Expiry != nil {
		opts = append(opts, arkade.WithExpiry(*r.Expiry))
	}
	if r.IntentMessage != "" {
		opts = append(opts, arkade.WithIntentMessage(r.IntentMessage))
	}
	return opts
}

type step struct {
	Opcode string   `json:"opcode"`
	Stack  []string `json:"stack"`
}

type executeResult struct {
	Stack []string `json:"stack"`
	Error string   `json:"error,omitempty"`
	Valid bool     `json:"valid"`
	Steps []step   `json:"steps,omitempty"`
}

// fetcher serves the prevouts of the transaction being run, by outpoint.
type fetcher struct {
	outs        map[wire.OutPoint]*wire.TxOut
	vtxoScripts map[wire.OutPoint][]byte
	arkTxs      map[wire.OutPoint]*wire.MsgTx
}

func (f *fetcher) FetchPrevOutput(op wire.OutPoint) *wire.TxOut { return f.outs[op] }

func (f *fetcher) FetchPrevOutArkTx(op wire.OutPoint) *wire.MsgTx { return f.arkTxs[op] }

func (f *fetcher) FetchVtxoPrevOutPkScript(op wire.OutPoint) []byte { return f.vtxoScripts[op] }

// ops are the operations main exposes, by name.
var ops = map[string]func([]byte) (any, error){
	"execute": execute,
	"version": func([]byte) (any, error) {
		return map[string]string{"version": vmVersion()}, nil
	},
}

// handle runs one op over JSON. A malformed request or a panic comes back as {"fault": message},
// so one bad request cannot stop the WebAssembly runtime that serves every later call. A script
// that fails is not a fault: it is reported in the result.
func handle(op string, req []byte) (resp []byte) {
	defer func() {
		if r := recover(); r != nil {
			resp, _ = json.Marshal(map[string]string{"fault": fmt.Sprintf("%s: %v", op, r)})
		}
	}()
	out, err := ops[op](req)
	if err != nil {
		out = map[string]string{"fault": err.Error()}
	}
	resp, _ = json.Marshal(out)
	return resp
}

func decodeTx(h string) (*wire.MsgTx, error) {
	raw, err := hex.DecodeString(h)
	if err != nil {
		return nil, err
	}
	tx := wire.NewMsgTx(0)
	if err := tx.Deserialize(bytes.NewReader(raw)); err != nil {
		return nil, err
	}
	return tx, nil
}

func hexStack(stack [][]byte) []string {
	out := make([]string, len(stack))
	for i, item := range stack {
		out[i] = hex.EncodeToString(item)
	}
	return out
}

func execute(raw []byte) (any, error) {
	// A missing or null index (NaN in JavaScript) stays -1 and fails the range check.
	r := executeRequest{InputIndex: -1}
	if err := json.Unmarshal(raw, &r); err != nil {
		return nil, err
	}
	script, err := hex.DecodeString(r.Script)
	if err != nil {
		return nil, fmt.Errorf("script: %w", err)
	}
	witness := make([][]byte, len(r.Stack))
	for i, item := range r.Stack {
		if witness[i], err = hex.DecodeString(item); err != nil {
			return nil, fmt.Errorf("stack item %d: %w", i, err)
		}
	}
	tx, err := decodeTx(r.Tx)
	if err != nil {
		return nil, fmt.Errorf("tx: %w", err)
	}
	if r.InputIndex < 0 || r.InputIndex >= len(tx.TxIn) {
		return nil, fmt.Errorf("input index %d out of range, tx has %d inputs", r.InputIndex, len(tx.TxIn))
	}
	if len(r.Prevouts) != len(tx.TxIn) {
		return nil, fmt.Errorf("%d prevouts for %d inputs", len(r.Prevouts), len(tx.TxIn))
	}
	f := &fetcher{
		outs:        map[wire.OutPoint]*wire.TxOut{},
		vtxoScripts: map[wire.OutPoint][]byte{},
		arkTxs:      map[wire.OutPoint]*wire.MsgTx{},
	}
	for i, p := range r.Prevouts {
		op := tx.TxIn[i].PreviousOutPoint
		// The prevouts are served by outpoint, so a repeated one would answer for the wrong input.
		if _, dup := f.outs[op]; dup {
			return nil, fmt.Errorf("input %d spends the outpoint of an earlier input", i)
		}
		amount, err := strconv.ParseInt(p.Amount, 10, 64)
		if err != nil || amount < 0 {
			return nil, fmt.Errorf("prevout %d amount must be a decimal string of satoshis", i)
		}
		pkScript, err := hex.DecodeString(p.Script)
		if err != nil {
			return nil, fmt.Errorf("prevout %d script: %w", i, err)
		}
		f.outs[op] = &wire.TxOut{Value: amount, PkScript: pkScript}
		f.vtxoScripts[op] = pkScript
		if p.VtxoScript != "" {
			if f.vtxoScripts[op], err = hex.DecodeString(p.VtxoScript); err != nil {
				return nil, fmt.Errorf("prevout %d vtxoScript: %w", i, err)
			}
		}
		if p.ArkTx != "" {
			if f.arkTxs[op], err = decodeTx(p.ArkTx); err != nil {
				return nil, fmt.Errorf("prevout %d arkTx: %w", i, err)
			}
		}
	}
	if r.Leaf != "" {
		if r.AssetPacket != "" {
			return nil, errors.New("assetPacket: a spend through a leaf reads the tx's own")
		}
		return spend(r, script, witness, tx, f)
	}
	packet := asset.Packet{}
	if r.AssetPacket != "" {
		if packet, err = asset.NewPacketFromString(r.AssetPacket); err != nil {
			return nil, fmt.Errorf("assetPacket: %w", err)
		}
	}

	res := executeResult{Stack: []string{}}
	// NewEngine grants no tapscript context, so the signature opcodes fail and the per-input
	// compute limits are off, and no sighash midstate is needed: spend runs with one.
	vm, err := arkade.NewEngine(
		script, tx, r.InputIndex, nil, nil, f.outs[tx.TxIn[r.InputIndex].PreviousOutPoint].Value, f,
	)
	if err != nil {
		res.Error = err.Error()
		return res, nil
	}
	for _, opt := range r.options() {
		opt(vm)
	}
	vm.SetAssetPacket(packet)
	emulatorPacket, err := arkade.FindEmulatorPacket(tx)
	if err != nil {
		res.Error = fmt.Sprintf("failed to parse emulator packet: %v", err)
		return res, nil
	}
	vm.SetEmulatorPacket(emulatorPacket)
	// As in BIP342 and the emulator, witness items obey the push size limit.
	for i, item := range witness {
		if len(item) > txscript.MaxScriptElementSize {
			res.Error = fmt.Sprintf("witness item %d size %d exceeds max allowed size %d",
				i, len(item), txscript.MaxScriptElementSize)
			return res, nil
		}
	}
	vm.SetStack(witness)
	for done := false; !done && err == nil; {
		var op string
		if r.Trace {
			op, _ = vm.DisasmPC()
		}
		done, err = vm.Step()
		if r.Trace {
			res.Steps = append(res.Steps, step{Opcode: op, Stack: hexStack(vm.GetStack())})
		}
	}
	res.Stack = hexStack(vm.GetStack())
	if err != nil {
		res.Error = err.Error()
	} else {
		res.Valid = vm.CheckErrorCondition(true) == nil
	}
	return res, nil
}

// spend runs script as the operator runs a spend through r.Leaf: in the leaf's tapscript context,
// with the asset packet the tx carries and the final stack check part of the run.
func spend(r executeRequest, script []byte, witness [][]byte, tx *wire.MsgTx, f *fetcher) (any, error) {
	leaf, err := hex.DecodeString(r.Leaf)
	if err != nil {
		return nil, fmt.Errorf("leaf: %w", err)
	}
	ptx := &psbt.Packet{UnsignedTx: tx, Inputs: make([]psbt.PInput, len(tx.TxIn))}
	ptx.Inputs[r.InputIndex].TaprootLeafScript = []*psbt.TaprootTapLeafScript{
		{LeafVersion: txscript.BaseLeafVersion, Script: leaf},
	}
	s, err := arkade.NewArkadeScript(ptx, arkade.EmulatorEntry{
		Vin: uint16(r.InputIndex), Script: script, Witness: witness,
	})
	if err != nil {
		return nil, fmt.Errorf("leaf: %w", err)
	}

	var res executeResult
	// The callback runs before the first step and after each step that succeeds: stack is the stack
	// it last saw, and next the opcode the coming step runs, empty once none is left.
	var vm *arkade.Engine
	var stack [][]byte
	var next string
	opts := append(r.options(), arkade.WithDebugCallback(func(info *arkade.StepInfo, e *arkade.Engine) error {
		if r.Trace && vm != nil {
			res.Steps = append(res.Steps, step{Opcode: next, Stack: hexStack(info.Stack)})
		}
		vm, stack = e, info.Stack
		next, _ = e.DisasmPC()
		return nil
	}))
	if err := s.Execute(tx, f, r.InputIndex, opts...); err != nil {
		res.Error = err.Error()
	} else {
		res.Valid = true
	}
	// The final stack check pops the stack, so a run past its last step keeps the callback's; a
	// step that failed left the engine's.
	if next != "" {
		stack = vm.GetStack()
		if r.Trace {
			res.Steps = append(res.Steps, step{Opcode: next, Stack: hexStack(stack)})
		}
	}
	res.Stack = hexStack(stack)
	return res, nil
}
