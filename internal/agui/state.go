package agui

import (
	"maps"
	"strconv"

	"github.com/ag-ui-protocol/ag-ui/sdks/community/go/pkg/core/events"
	"github.com/ag-ui-protocol/ag-ui/sdks/community/go/pkg/core/types"
	acp "github.com/coder/acp-go-sdk"
)

// State is the AG-UI state: the session's ACP data that the UI renders, as ACP types it.
// Each run starts with a STATE_SNAPSHOT; changes during a run go out as STATE_DELTA.
type State struct {
	WaitingForAppTools AppCalls                         `json:"waitingForAppTools,omitempty"`
	SessionID          acp.SessionId                    `json:"sessionId"`               // the ACP session: a client sends it back to continue it
	ConfigOptions      []acp.SessionConfigOption        `json:"configOptions,omitempty"` // model, effort, mode...
	Usage              *Usage                           `json:"usage,omitempty"`
	Plans              map[string]acp.PlanUpdateContent `json:"plans,omitempty"` // by plan id
	SessionInfo        *SessionInfo                     `json:"sessionInfo,omitempty"`
	Commands           []acp.AvailableCommand           `json:"commands,omitempty"`
	Suggestions        []acp.PromptSuggestion           `json:"suggestions,omitempty"` // likely next prompts
}

// Usage is the context window: tokens used of size, and the session's cost so far.
type Usage struct {
	Used int64     `json:"used"`
	Size int64     `json:"size"`
	Cost *acp.Cost `json:"cost,omitempty"`
}

type SessionInfo struct {
	Title     string `json:"title,omitempty"`
	UpdatedAt string `json:"updatedAt,omitempty"`
}

// Configure sets the session's config options, from session/new or session/set_config_option.
func (t *Translator) Configure(options []acp.SessionConfigOption) []events.Event {
	if options == nil {
		options = []acp.SessionConfigOption{}
	}
	t.state.ConfigOptions = options
	return t.changed("configOptions", options)
}

// state applies a state update; ok is false for updates that are not state.
func (t *Translator) stateUpdate(u acp.SessionUpdate) (out []events.Event, ok bool) {
	s := &t.state
	switch {
	case u.ConfigOptionUpdate != nil:
		return t.Configure(u.ConfigOptionUpdate.ConfigOptions), true
	case u.UsageUpdate != nil:
		s.Usage = &Usage{Used: u.UsageUpdate.Used, Size: u.UsageUpdate.Size, Cost: u.UsageUpdate.Cost}
		return t.changed("usage", s.Usage), true
	case u.SessionInfoUpdate != nil:
		info := SessionInfo{}
		if s.SessionInfo != nil {
			info = *s.SessionInfo
		}
		set(&info.Title, u.SessionInfoUpdate.Title)
		set(&info.UpdatedAt, u.SessionInfoUpdate.UpdatedAt)
		s.SessionInfo = &info
		return t.changed("sessionInfo", info), true
	case u.AvailableCommandsUpdate != nil:
		s.Commands = append([]acp.AvailableCommand{}, u.AvailableCommandsUpdate.AvailableCommands...)
		return t.changed("commands", s.Commands), true
	case u.PromptSuggestionsUpdate != nil: // an empty list withdraws them
		s.Suggestions = append([]acp.PromptSuggestion{}, u.PromptSuggestionsUpdate.Suggestions...)
		return t.changed("suggestions", s.Suggestions), true
	case u.Plan != nil: // the session's one plan (stable ACP)
		return t.plan("plan", &acp.PlanUpdateContent{Items: &acp.PlanUpdateContentItems{Type: "items", PlanId: "plan", Entries: u.Plan.Entries}}), true
	case u.PlanUpdate != nil: // one of several plans, by id (unstable ACP)
		p := u.PlanUpdate.Plan
		var id acp.PlanId
		if p.Items != nil {
			id = p.Items.PlanId
		} else if p.Markdown != nil {
			id = p.Markdown.PlanId
		}
		return t.plan(string(id), &p), true
	case u.PlanRemoved != nil:
		return t.plan(string(u.PlanRemoved.PlanId), nil), true
	}
	return nil, false
}

func (t *Translator) plan(id string, p *acp.PlanUpdateContent) []events.Event {
	plans := maps.Clone(t.state.Plans) // copy on write: sent events keep the map they were sent with
	if plans == nil {
		plans = map[string]acp.PlanUpdateContent{}
	}
	if p == nil {
		delete(plans, id)
	} else {
		plans[id] = *p
	}
	t.state.Plans = plans
	return t.changed("plans", plans)
}

// changed is the STATE_DELTA for one top-level key, during a run; between runs the next
// run's snapshot carries it.
func (t *Translator) changed(key string, value any) []events.Event {
	// A child's state is its session's, not the run's: AG-UI has one state document per run ("There is
	// no such thing as per-subagent state"), and a delta attributed to a subagent patches it like any
	// other, so the child's options would replace the thread's. The child keeps its own (its title names it).
	if t.runID == "" || t.parent != nil {
		return nil
	}
	if key == "configOptions" {
		t.shown = values(t.state.ConfigOptions)
	}
	return []events.Event{events.NewStateDeltaEvent([]events.JSONPatchOperation{{Op: "add", Path: "/" + key, Value: value}})}
}

// ConfigChange is a config option the client changed: set it before the next prompt.
type ConfigChange struct {
	ID    string
	Value any // a select's value id (string), a boolean's value (bool)
}

// text is a config value as compared: a value id, or a boolean as "true"/"false".
func text(v any) (string, bool) {
	switch v := v.(type) {
	case string:
		return v, v != ""
	case bool:
		return strconv.FormatBool(v), true
	}
	return "", false
}

// ConfigChanges finds what the user changed: options whose value in the client's state (the
// configOptions list, currentValue edited) differs from what the client was last shown. Call it
// before Start. Comparing with the session's current options instead would undo a change the
// agent made while no run was open to show it.
func (t *Translator) ConfigChanges(in types.RunAgentInput) []ConfigChange {
	state, _ := in.State.(map[string]any)
	sent, _ := state["configOptions"].([]any)
	var out []ConfigChange
	for _, o := range sent {
		o, _ := o.(map[string]any)
		id, _ := o["id"].(string)
		raw := o["currentValue"]
		if !fits(t.state.ConfigOptions, id, raw) { // a value of another type (a stale list) is not a change
			continue
		}
		value, _ := text(raw)
		if shown, known := t.shown[id]; known && value != shown && value != values(t.state.ConfigOptions)[id] {
			out = append(out, ConfigChange{id, raw})
		}
	}
	return out
}

// fits reports whether v is a value of option id's type: a select's non-empty value id, a
// boolean's bool.
func fits(options []acp.SessionConfigOption, id string, v any) bool {
	for _, o := range options {
		switch {
		case o.Select != nil && string(o.Select.Id) == id:
			s, ok := v.(string)
			return ok && s != ""
		case o.Boolean != nil && string(o.Boolean.Id) == id:
			_, ok := v.(bool)
			return ok
		}
	}
	return false
}

// values is each option's current value as text, by id.
func values(options []acp.SessionConfigOption) map[string]string {
	out := map[string]string{}
	for _, o := range options {
		if s := o.Select; s != nil {
			out[string(s.Id)] = string(s.CurrentValue)
		}
		if b := o.Boolean; b != nil {
			out[string(b.Id)] = strconv.FormatBool(b.CurrentValue)
		}
	}
	return out
}
