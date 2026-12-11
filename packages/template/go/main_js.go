//go:build js && wasm

package main

import "syscall/js"

func main() {
	api := js.Global().Get("Object").New()
	for _, op := range []string{"templateId", "artifactId", "version", "build"} {
		api.Set(op, js.FuncOf(func(_ js.Value, args []js.Value) any {
			req := ""
			if len(args) > 0 {
				req = args[0].String()
			}
			out, err := Handle(op, []byte(req))
			if err != nil {
				return `{"error":"internal error"}`
			}
			return string(out)
		}))
	}
	js.Global().Set("arkadeTemplate", api)
	select {}
}
