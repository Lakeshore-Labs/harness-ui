package main

import (
	"errors"
	"os"
	"strings"

	acp "github.com/coder/acp-go-sdk"
)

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
