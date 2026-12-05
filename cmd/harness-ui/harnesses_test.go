package main

import (
	"os"
	"path/filepath"
	"testing"

	acp "github.com/coder/acp-go-sdk"
)

func TestSystemPrompt(t *testing.T) {
	file := filepath.Join(t.TempDir(), "assistant.md")
	os.WriteFile(file, []byte("Be brief."), 0o600)
	for _, c := range []struct {
		text, file, want string // want: the prompt's text, "" for none, "error"
	}{
		{"Be brief.", "", "Be brief."},
		{"", file, "Be brief."},
		{"  ", "", ""},
		{"", "", ""},
		{"x", file, "error"},
		{"", filepath.Join(t.TempDir(), "missing"), "error"},
	} {
		p, err := systemPrompt(c.text, c.file)
		got := ""
		switch {
		case err != nil:
			got = "error"
		case p != nil:
			if p.Mode != acp.SystemPromptModeAppend || len(p.Content) != 1 {
				t.Errorf("%q %q: %+v, want one text block in append mode", c.text, c.file, p)
			}
			got = p.Content[0].Text.Text
		}
		if got != c.want {
			t.Errorf("systemPrompt(%q, %q) = %q, want %q", c.text, c.file, got, c.want)
		}
	}
}
