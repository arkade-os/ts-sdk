//go:build js && wasm

package main

import "syscall/js"

func main() {
	api := js.Global().Get("Object").New()
	for op := range ops {
		api.Set(op, js.FuncOf(func(_ js.Value, args []js.Value) any {
			req := ""
			if len(args) > 0 {
				req = args[0].String()
			}
			return string(handle(op, []byte(req)))
		}))
	}
	js.Global().Set("arkadeTemplateEngine", api)
	select {}
}
