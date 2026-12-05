package agent

import (
	"encoding/json"
	"testing"

	"github.com/ag-ui-protocol/ag-ui/sdks/community/go/pkg/core/types"
	acp "github.com/coder/acp-go-sdk"
)

// The page's instructions go in the session's system prompt, after the host's, when the agent
// takes one; otherwise the session keeps the host's and the instructions stay in each prompt.
func TestSystemPrompt(t *testing.T) {
	host := &acp.SystemPrompt{Mode: acp.SystemPromptModeOverride, Content: []acp.ContentBlock{acp.TextBlock("host")}}
	takes := acp.SessionCapabilities{SystemPrompt: &acp.SessionSystemPromptCapabilities{}}
	for _, c := range []struct {
		name string
		a    *Agent
		page string
		want string // the system prompt as JSON, "null" for none
	}{
		{"no page instructions", &Agent{caps: takes}, "", `null`},
		{"page instructions", &Agent{caps: takes}, "page", `{"content":[{"text":"page","type":"text"}],"mode":"append"}`},
		{"after the host's, in its mode", &Agent{caps: takes, opts: Options{SystemPrompt: host}}, "page", `{"content":[{"text":"host","type":"text"},{"text":"page","type":"text"}],"mode":"override"}`},
		{"agent takes none", &Agent{}, "page", `null`},
	} {
		got, _ := json.Marshal(c.a.systemPrompt(nil, c.page))
		if string(got) != c.want {
			t.Errorf("%s: got %s, want %s", c.name, got, c.want)
		}
	}
	if len(host.Content) != 1 {
		t.Error("the host's system prompt was changed")
	}
}

// A run's prompt leaves out the instructions the session has in its system prompt, and keeps the
// rest of the context: what the page's UIs share, other entries, and changed instructions.
func TestPromptWithoutInstructions(t *testing.T) {
	run := func(s *session, context ...types.Context) string {
		in := types.RunAgentInput{Context: context, Messages: []types.Message{{ID: "u", Role: types.RoleUser, Content: "hi"}}}
		raw, _ := json.Marshal(s.promptOf(in).Prompt)
		return string(raw)
	}
	s := &session{system: "INSTR"}
	for _, c := range []struct {
		context []types.Context
		want    string
	}{
		{[]types.Context{{Description: "system", Value: "INSTR"}}, `[{"text":"hi","type":"text"}]`},
		{[]types.Context{{Description: "system", Value: "INSTR\n\nchoices"}, {Description: "page", Value: "p"}},
			`[{"text":"hi","type":"text"},{"annotations":{"audience":["assistant"]},"text":"system: choices","type":"text"},{"annotations":{"audience":["assistant"]},"text":"page: p","type":"text"}]`},
		{[]types.Context{{Description: "system", Value: "NEW"}}, `[{"text":"hi","type":"text"},{"annotations":{"audience":["assistant"]},"text":"system: NEW","type":"text"}]`},
	} {
		if got := run(s, c.context...); got != c.want {
			t.Errorf("context %v: got %s, want %s", c.context, got, c.want)
		}
	}
	// A session without instructions in its system prompt sends the context whole.
	if got, want := run(&session{}, types.Context{Description: "system", Value: "INSTR"}), `[{"text":"hi","type":"text"},{"annotations":{"audience":["assistant"]},"text":"system: INSTR","type":"text"}]`; got != want {
		t.Errorf("no instructions: got %s, want %s", got, want)
	}
}
