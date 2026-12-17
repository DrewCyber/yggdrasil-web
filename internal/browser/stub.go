//go:build !js || !wasm

// Package browser exists natively only so that builds and editors resolve the
// import; the API itself is implemented solely for GOOS=js GOARCH=wasm.
package browser
