package main

import (
	"errors"
	"io"
	"os"
	"os/exec"
	"strings"

	acp "github.com/coder/acp-go-sdk"
)

// harness starts the ACP agent args is the command of, on its standard input and output.
func harness(args []string) (io.ReadWriter, error) {
	if len(args) == 0 {
		return nil, errors.New("give an ACP agent's command: harness-ui [flags] -- <command> [args] (README lists the harnesses')")
	}
	cmd := exec.Command(args[0], args[1:]...)
	cmd.Stderr = os.Stderr
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return nil, err
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return nil, err
	}
	if err := cmd.Start(); err != nil {
		return nil, err
	}
	return struct {
		io.Reader
		io.Writer
	}{stdout, stdin}, nil
}

// systemPrompt is -system's text, or -system-file's, as instructions added to the agent's own
// (ACP's session systemPrompt in append mode, which an agent advertising it accepts); nil for none.
func systemPrompt(text, file string) (*acp.SystemPrompt, error) {
	if file != "" {
		if text != "" {
			return nil, errors.New("give -system or -system-file, not both")
		}
		b, err := os.ReadFile(file)
		if err != nil {
			return nil, err
		}
		text = string(b)
	}
	if strings.TrimSpace(text) == "" {
		return nil, nil
	}
	return &acp.SystemPrompt{Mode: acp.SystemPromptModeAppend, Content: []acp.ContentBlock{acp.TextBlock(text)}}, nil
}
