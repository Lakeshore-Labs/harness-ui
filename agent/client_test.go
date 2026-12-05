package agent

import (
	"context"
	"errors"
	"testing"

	acp "github.com/coder/acp-go-sdk"
)

type files struct{ read string }

func (f files) ReadTextFile(context.Context, acp.ReadTextFileRequest) (acp.ReadTextFileResponse, error) {
	return acp.ReadTextFileResponse{Content: f.read}, nil
}

func (files) WriteTextFile(context.Context, acp.WriteTextFileRequest) (acp.WriteTextFileResponse, error) {
	return acp.WriteTextFileResponse{}, nil
}

// The agent's file requests go to the host's Files; without one they are not found (and not
// advertised).
func TestClientFiles(t *testing.T) {
	ctx := context.Background()
	without := client{&Agent{}}
	var e *acp.RequestError
	if _, err := without.ReadTextFile(ctx, acp.ReadTextFileRequest{Path: "/a"}); !errors.As(err, &e) {
		t.Errorf("without Files: err %v, want method not found", err)
	}
	with := client{&Agent{opts: Options{Files: files{read: "hello"}}}}
	if r, err := with.ReadTextFile(ctx, acp.ReadTextFileRequest{Path: "/a"}); err != nil || r.Content != "hello" {
		t.Errorf("with Files: %+v, %v", r, err)
	}
	if _, err := without.CreateTerminal(ctx, acp.CreateTerminalRequest{Command: "ls"}); !errors.As(err, &e) {
		t.Errorf("without Terminals: err %v, want method not found", err)
	}
}
