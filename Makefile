# The router core comes from the `web` branch of the yggdrasil-go fork, pinned
# by the replace directive in go.mod: upstream plus a js/wasm dialer for ws and
# wss links. Rebase that branch on new upstream releases, push, then run
# `make update-fork` here.
#
#   make build        static site in build/web (the GitHub Pages artifact)
#   make test         native tests, including a two-node echo over a WebSocket link
#   make testpeer     native peer for exercising the browser build
#   make serve        build, then serve build/web on http://127.0.0.1:8080
#   make update-fork  move the pin to the head of the fork's web branch

GO ?= go
VERSION ?= $(shell git describe --tags --always --dirty 2>/dev/null || echo dev)
UPSTREAM ?= $(shell $(GO) list -m -f '{{.Version}}' github.com/yggdrasil-network/yggdrasil-go)
FORK = github.com/DrewCyber/yggdrasil-go
LDFLAGS = -s -w -X main.version=$(VERSION) -X main.upstreamVersion=$(UPSTREAM)
OUT = build/web

.PHONY: build test testpeer serve update-fork clean

build:
	mkdir -p $(OUT)
	GOOS=js GOARCH=wasm $(GO) build -trimpath -ldflags "$(LDFLAGS)" -o $(OUT)/main.wasm ./cmd/yggdrasil-web
	gzip -9 -c $(OUT)/main.wasm > $(OUT)/main.wasm.gz
	cp web/index.html web/app.js web/style.css web/worker.js $(OUT)/
	cp "$$($(GO) env GOROOT)/lib/wasm/wasm_exec.js" $(OUT)/

test:
	$(GO) test ./...

testpeer:
	$(GO) build -o build/testpeer ./cmd/testpeer

serve: build
	python3 -m http.server 8080 --bind 127.0.0.1 --directory $(OUT)

# `go get` refuses the fork path because its go.mod keeps the upstream module
# path, so resolve the branch head by hand and edit the replacement directly.
update-fork:
	@version=$$($(GO) list -m -f '{{.Version}}' $(FORK)@web) && \
		$(GO) mod edit -replace github.com/yggdrasil-network/yggdrasil-go=$(FORK)@$$version && \
		echo "pinned $(FORK) $$version"
	$(GO) mod tidy

clean:
	rm -rf build
