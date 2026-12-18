# Both patches stand between this repository and upstream, each as the `web`
# branch of a fork, pinned by a replace directive in go.mod: yggdrasil-go dials
# WebSocket links through the browser API on js/wasm, and yggstack answers
# RunPing for the ICMP ping. Each branch is upstream plus that one commit.
# Rebase a branch on new upstream commits, push, then run `make update-fork`.
#
#   make build        static site in build/web (the GitHub Pages artifact)
#   make test         native tests: two nodes linked over WebSocket exchange pings, TCP and a forward
#   make serve        build, then serve build/web on http://127.0.0.1:8080, and the proxy on http://127.0.0.1:8081/yggdrasil-web-proxy/
#   make update-fork  move both pins to the heads of the forks' web branches

GO ?= go
VERSION ?= $(shell git describe --tags --always --dirty 2>/dev/null || echo dev)
UPSTREAM ?= $(shell $(GO) list -m -f '{{.Version}}' github.com/yggdrasil-network/yggdrasil-go)
FORKS = github.com/yggdrasil-network/yggdrasil-go github.com/yggdrasil-network/yggstack
LDFLAGS = -s -w -X main.version=$(VERSION) -X main.upstreamVersion=$(UPSTREAM)
OUT = build/web
# The pages of the network come from an origin of their own, the repository of
# yggdrasil-web-proxy. For a look by hand it is served next to the page, on
# another port, which is another origin, and in the directory of its project,
# as its Pages site is: the addresses of the pages depend on where the proxy is.
PROXY ?= ../yggdrasil-web-proxy
PROXY_SITE = build/proxy-root

.PHONY: build test serve update-fork clean

build:
	mkdir -p $(OUT)
	GOOS=js GOARCH=wasm $(GO) build -trimpath -ldflags "$(LDFLAGS)" -o $(OUT)/main.wasm ./cmd/yggdrasil-web
	gzip -9 -c $(OUT)/main.wasm > $(OUT)/main.wasm.gz
	cp web/index.html web/app.js web/style.css web/worker.js web/proxy.js $(OUT)/
	mkdir -p $(OUT)/locales && cp web/locales/*.js $(OUT)/locales/
	cp "$$($(GO) env GOROOT)/lib/wasm/wasm_exec.js" $(OUT)/

test:
	$(GO) test ./...

serve: build
	@mkdir -p $(PROXY_SITE) && ln -sfn $(abspath $(PROXY)) $(PROXY_SITE)/yggdrasil-web-proxy && \
		python3 -m http.server 8081 --bind 127.0.0.1 --directory $(PROXY_SITE) & \
		trap 'kill $$!' EXIT INT TERM; \
		python3 -m http.server 8080 --bind 127.0.0.1 --directory $(OUT)

# `go get` refuses the fork paths because their go.mod files keep the upstream
# module paths, so resolve the branch heads by hand and edit the replacements
# directly. Both forks live under the same GitHub account.
update-fork:
	@for module in $(FORKS); do \
		fork=github.com/DrewCyber/$${module##*/}; \
		version=$$($(GO) list -m -f '{{.Version}}' $$fork@web) && \
		$(GO) mod edit -replace $$module=$$fork@$$version && \
		echo "pinned $$fork $$version"; \
	done
	$(GO) mod tidy

clean:
	rm -rf build
