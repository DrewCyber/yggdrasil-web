module github.com/drewcyber/yggdrasil-web

go 1.26.3

toolchain go1.27.1

require (
	github.com/yggdrasil-network/yggdrasil-go v0.5.15
	github.com/yggdrasil-network/yggstack v0.0.0-20261206095614-dd5b2b2356da
)

require (
	filippo.io/edwards25519 v1.2.0 // indirect
	github.com/Arceliar/ironwood v0.0.0-20261023231900-0712eccbb962 // indirect
	github.com/Arceliar/phony v0.0.0-20220903101357-530938a4b13d // indirect
	github.com/bits-and-blooms/bitset v1.26.0 // indirect
	github.com/bits-and-blooms/bloom/v3 v3.7.1 // indirect
	github.com/coder/websocket v1.8.15 // indirect
	github.com/gologme/log v1.3.0 // indirect
	github.com/google/btree v1.1.3 // indirect
	github.com/quic-go/quic-go v0.64.1 // indirect
	golang.org/x/crypto v0.58.0 // indirect
	golang.org/x/exp v0.0.0-20250711185948-6ae5c78190dc // indirect
	golang.org/x/net v0.61.0 // indirect
	golang.org/x/sys v0.49.0 // indirect
	golang.org/x/time v0.15.0 // indirect
	gvisor.dev/gvisor v0.0.0-20261008000517-3b87f090dbda // indirect
)

replace github.com/yggdrasil-network/yggdrasil-go => github.com/DrewCyber/yggdrasil-go v0.5.15-0.20261217162253-2610e7417cfa

replace github.com/yggdrasil-network/yggstack => github.com/DrewCyber/yggstack v0.0.0-20261217172524-6c97fd7c42d7
