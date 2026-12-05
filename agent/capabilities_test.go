package agent

import (
	"encoding/json"
	"testing"

	acp "github.com/coder/acp-go-sdk"
)

// The page is told the agent forks only when Fork works (the agent forks and loads sessions), and
// renames only when it sets session titles. It is told it does not otherwise (AG-UI: an omitted
// field is undeclared, not unsupported).
func TestCapabilitiesFork(t *testing.T) {
	forks := acp.SessionCapabilities{Fork: &acp.SessionForkCapabilities{}}
	for _, c := range []struct {
		caps acp.SessionCapabilities
		load bool
		want string
	}{
		{forks, true, `{"custom":{"fork":true,"rename":false}}`},
		{forks, false, `{"custom":{"fork":false,"rename":false}}`},
		{acp.SessionCapabilities{}, true, `{"custom":{"fork":false,"rename":false}}`},
		{acp.SessionCapabilities{Title: &acp.SessionTitleCapabilities{}}, false, `{"custom":{"fork":false,"rename":true}}`},
	} {
		got, _ := json.Marshal((&Agent{caps: c.caps, load: c.load}).Capabilities())
		if string(got) != c.want {
			t.Errorf("fork %v, load %v: %s, want %s", c.caps.Fork != nil, c.load, got, c.want)
		}
	}
}
