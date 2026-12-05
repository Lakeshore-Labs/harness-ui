package agui

import (
	"encoding/json"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"testing"
)

// Recordings and goldens are committed, so they must carry no one's emails or home paths.
// The taps scrub what they record (traffic/scrub.mjs); this catches anything added another way.
var private = regexp.MustCompile(`/Users/|-Users-[A-Za-z]|[\w.%+-]+@[A-Za-z][\w-]*(\.[\w-]+)*\.[a-z]{2,}\b`)
var allowed = regexp.MustCompile(`@example\.com\b`)

// TestNoUserSetup fails on a recorded slash command or agent that is not one of the agent's generic built-ins
// (traffic/builtins.json). An agent offers its user's own skills and plugins as commands, and its plugins' agents in
// its agent picker, so a recording would otherwise carry the recording machine's setup; the taps keep only the listed
// ones (traffic/scrub.mjs).
func TestNoUserSetup(t *testing.T) {
	b, err := os.ReadFile(filepath.Join(traffic, "builtins.json"))
	if err != nil {
		t.Fatal(err)
	}
	var kept struct{ Commands, Agents []string }
	if err := json.Unmarshal(b, &kept); err != nil {
		t.Fatal(err)
	}
	for _, root := range []string{traffic, "testdata"} {
		filepath.WalkDir(root, func(path string, d fs.DirEntry, err error) error {
			if err != nil || d.IsDir() && d.Name() == "node_modules" {
				return filepath.SkipDir
			}
			if filepath.Ext(path) != ".jsonl" {
				return nil
			}
			b, _ := os.ReadFile(path)
			for _, line := range strings.Split(string(b), "\n") {
				var v any
				if json.Unmarshal([]byte(line), &v) != nil {
					continue
				}
				var found setup
				found.walk(v)
				for _, name := range found.commands {
					if !slices.Contains(kept.Commands, name) {
						t.Errorf("%s: the command %q (scrub it: traffic/scrub.mjs)", path, name)
						return nil
					}
				}
				for _, name := range found.agents {
					if !slices.Contains(kept.Agents, name) {
						t.Errorf("%s: the agent %q (scrub it: traffic/scrub.mjs)", path, name)
						return nil
					}
				}
			}
			return nil
		})
	}
}

// setup is what of the recording machine's setup a decoded JSON value names: every command, in an ACP
// `availableCommands` list, an AG-UI state's `commands` or a JSON Patch on `/commands`; and every option of the
// agent picker (the config option of id `agent`). JSON held as a string (a request body, an event's data line) is
// read too.
type setup struct{ commands, agents []string }

func (s *setup) walk(v any) {
	names := func(l any, key string) (out []string) {
		items, _ := l.([]any)
		for _, it := range items {
			if c, ok := it.(map[string]any); ok {
				if n, ok := c[key].(string); ok {
					out = append(out, n)
				}
			}
		}
		return out
	}
	switch v := v.(type) {
	case map[string]any:
		if v["id"] == "agent" {
			s.agents = append(s.agents, names(v["options"], "value")...)
		}
		for k, x := range v {
			path, _ := v["path"].(string)
			switch {
			case k == "availableCommands" || k == "commands":
				s.commands = append(s.commands, names(x, "name")...)
			case k == "value" && strings.HasPrefix(path, "/commands"):
				s.commands = append(s.commands, names(x, "name")...)
			default:
				s.walk(x)
			}
		}
	case []any:
		for _, x := range v {
			s.walk(x)
		}
	case string:
		for _, line := range append([]string{v}, strings.Split(v, "\n")...) {
			line = strings.TrimPrefix(line, "data: ")
			var inner any
			if (strings.HasPrefix(line, "{") || strings.HasPrefix(line, "[")) && json.Unmarshal([]byte(line), &inner) == nil {
				s.walk(inner)
			}
		}
	}
}

func TestNoPrivateData(t *testing.T) {
	for _, root := range []string{traffic, "testdata"} {
		filepath.WalkDir(root, func(path string, d fs.DirEntry, err error) error {
			if err != nil || d.IsDir() && d.Name() == "node_modules" {
				return filepath.SkipDir
			}
			if ext := filepath.Ext(path); ext != ".jsonl" && ext != ".json" || d.Name() == "package-lock.json" || d.Name() == "package.json" {
				return nil
			}
			b, _ := os.ReadFile(path)
			for _, m := range private.FindAll(b, -1) {
				if !allowed.Match(m) {
					t.Errorf("%s: %q (scrub it: traffic/scrub.mjs)", path, m)
					break
				}
			}
			return nil
		})
	}
}
