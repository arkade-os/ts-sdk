//go:build !(js && wasm)

package main

// The program only runs as WebAssembly; elsewhere the package exists for its tests.
func main() {}
