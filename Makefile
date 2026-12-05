# harness-ui: the Go library and CLI (cmd/harness-ui) and the React packages, one checkout.
.PHONY: build web test workbench
# bin/harness-ui, with the UI built in.
build: web
	go build -o bin/harness-ui ./cmd/harness-ui
web:
	pnpm install --frozen-lockfile
	pnpm --filter web build
test:
	go test ./...
	pnpm typecheck
	pnpm lint
	pnpm --filter @harness-ui/react test
	pnpm --filter @harness-ui/voice test
	pnpm --filter @harness-ui/voice-elevenlabs test
	pnpm --filter @harness-ui/ui checks

# Run the single-user example with the ACP adapters installed under dev/ on PATH.
workbench:
	pnpm install --frozen-lockfile
	pnpm --filter harness-workbench build
	PATH="$(CURDIR)/dev/node_modules/.bin:$$PATH" go run ./examples/workbench $(WORKBENCH_ARGS)
