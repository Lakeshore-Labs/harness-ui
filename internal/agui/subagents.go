package agui

import (
	"fmt"
	"maps"
	"reflect"
	"slices"

	"github.com/ag-ui-protocol/ag-ui/sdks/community/go/pkg/core/events"
	"github.com/ag-ui-protocol/ag-ui/sdks/community/go/pkg/core/types"
	acp "github.com/coder/acp-go-sdk"
)

// Subagents (ACP's unstable subagent sessions, AG-UI's subagents): a child session its parent
// announces (subagent_update, sent before any of the child's traffic) is an AG-UI subagent of the
// parent's thread, its subagentRunId the child's session id, its name and description the
// child's title and description. Its foreground work (state running or requires_action) is a
// subagent segment, SUBAGENT_STARTED to SUBAGENT_FINISHED when it goes idle (SUBAGENT_ERROR when
// it ends on an error); a child the parent reuses starts a new segment. The child's own updates
// are translated as the parent's are, each event attributed to it (AG-UI's subagentRunId).

// subagent is a child session of the thread's.
type subagent struct {
	tr     *Translator // the child's own translation (its messages, tool calls), in the parent's run
	shown  subagentShown
	active bool // a segment is open: SUBAGENT_STARTED sent, not finished
}

// subagentUpdate applies the parent's subagent_update.
func (t *Translator) subagentUpdate(u acp.SessionSubagentUpdate) []events.Event {
	c := t.children[u.SessionId]
	if c == nil {
		if t.children == nil {
			t.children = map[acp.SessionId]*subagent{}
		}
		c = &subagent{tr: &Translator{state: State{SessionID: u.SessionId}, parent: t}, shown: subagentShown{SessionID: u.SessionId}}
		t.children[u.SessionId] = c
	}
	c.shown.apply(u)
	out := append(t.closeSegment(), t.activity("subagent-"+string(u.SessionId), "acp:subagent", c.shown))
	st, ok := u.State.Value()
	switch {
	case ok && (st.Running != nil || st.RequiresAction != nil):
		out = append(out, t.startSubagent(u.SessionId, c)...)
	case ok && st.Idle != nil:
		out = append(out, t.finishSubagent(u.SessionId, c, st.Idle)...)
	}
	return out
}

func (t *Translator) startSubagent(id acp.SessionId, c *subagent) []events.Event {
	if c.active {
		return nil
	}
	c.active = true
	var opts []events.SubagentStartedOption
	if c.shown.Description != "" {
		opts = append(opts, events.WithSubagentDescription(c.shown.Description))
	}
	return []events.Event{events.NewSubagentStartedEvent(string(id), c.name(), opts...)}
}

// name is how the parent's thread names the child, as Zed's subagent_label: the parent's title for
// it, else the child session's own title, else "Subagent". ACP leaves a missing title to the
// client ("the Client chooses a fallback presentation"); AG-UI's SUBAGENT_STARTED needs a name.
func (c *subagent) name() string {
	if c.shown.Title != "" {
		return c.shown.Title
	}
	if info := c.tr.state.SessionInfo; info != nil && info.Title != "" {
		return info.Title
	}
	return "Subagent"
}

// finishSubagent ends the child's segment as it went idle: its open text and tool calls end, then
// SUBAGENT_FINISHED, or SUBAGENT_ERROR for an error; ACP's idle state goes with it as is
// (metadata.acp), its stop reason included.
func (t *Translator) finishSubagent(id acp.SessionId, c *subagent, idle *acp.StateUpdateIdle) []events.Event {
	if !c.active {
		return nil
	}
	c.active = false
	out := t.within(id, func(tr *Translator) []events.Event {
		return append(tr.closeSegment(), tr.closeTools("subagent ended")...)
	})
	var e events.Event
	if idle.Error != nil {
		msg := idle.Error.StopReason
		if idle.Error.Error != nil {
			msg = idle.Error.Error.Message
		}
		e = events.NewSubagentErrorEvent(string(id), msg)
	} else {
		e = events.NewSubagentFinishedEvent(string(id))
	}
	e.GetBaseEvent().Metadata = map[string]any{"acp": idle}
	return append(out, e)
}

// childUpdate translates an update of a child session, attributed to it. Its segments follow only
// the state its parent reports (ACP: foreground work is the child's reported state; an update
// after it went idle, a background command's output say, is no new work).
func (t *Translator) childUpdate(c *subagent, n acp.SessionNotification) []events.Event {
	return t.within(n.SessionId, func(tr *Translator) []events.Event { return tr.Update(n) })
}

// within runs f on a child's translation in the parent's run, and attributes what it sends to the
// child (AG-UI's subagentRunId on each event).
func (t *Translator) within(id acp.SessionId, f func(*Translator) []events.Event) []events.Event {
	c := t.children[id]
	c.tr.threadID, c.tr.runID, c.tr.lastRunID = t.threadID, t.runID, t.lastRunID
	out := f(c.tr)
	for _, e := range out {
		if v := reflect.ValueOf(e).Elem().FieldByName("SubagentRunID"); v.IsValid() && v.CanSet() {
			v.SetString(string(id))
		}
	}
	return out
}

// scope runs f on the translation of session id's work: a child's (within), else the thread's own.
func (t *Translator) scope(id acp.SessionId, f func(*Translator) []events.Event) []events.Event {
	if t.children[id] != nil {
		return t.within(id, f)
	}
	return f(t)
}

// suspendSubagents ends the segments of the children still working as the run ends on the user
// (AG-UI: a subagent paused awaiting outside input finishes suspended, with the interrupts it
// waits on; a later run continues it): their open text ends, and their tool calls' arguments.
func (t *Translator) suspendSubagents(interrupts []types.Interrupt) []events.Event {
	var out []events.Event
	for _, id := range slices.Sorted(maps.Keys(t.children)) {
		c := t.children[id]
		if !c.active {
			continue
		}
		c.active = false
		out = append(out, t.within(id, func(tr *Translator) []events.Event {
			out := tr.closeSegment()
			for _, call := range tr.tools {
				if !call.ended && !call.hidden {
					out = append(out, tr.end(call)...)
				}
			}
			return out
		})...)
		var ids []string
		for _, i := range interrupts {
			if i.SubagentRunID == string(id) {
				ids = append(ids, i.ID)
			}
		}
		out = append(out, events.NewSubagentFinishedEvent(string(id), events.WithSubagentSuspendedOutcome(ids)))
	}
	return out
}

// endSubagents ends the segments of the children still working as the turn ends: their open
// tool calls end with the turn's reason as result.
func (t *Translator) endSubagents(reason string) []events.Event {
	var out []events.Event
	for _, id := range slices.Sorted(maps.Keys(t.children)) {
		c := t.children[id]
		if !c.active {
			continue
		}
		c.active = false
		out = append(out, t.within(id, func(tr *Translator) []events.Event {
			return append(tr.closeSegment(), tr.closeTools(reason)...)
		})...)
		out = append(out, events.NewSubagentFinishedEvent(string(id)))
	}
	return out
}

// subagentShown is a child session's ACP data as its parent last announced it (subagent_update's
// fields, each patch applied), shown as an acp:subagent activity, subagent-<sessionId>: AG-UI
// keeps no subagent in a thread's messages, so its title and state survive a reload this way.
type subagentShown struct {
	SessionID    acp.SessionId                    `json:"sessionId"`
	Title        string                           `json:"title,omitempty"`
	Description  string                           `json:"description,omitempty"`
	Capabilities *acp.SubagentSessionCapabilities `json:"capabilities,omitempty"`
	State        *acp.StateUpdate                 `json:"state,omitempty"`
}

func (s *subagentShown) apply(u acp.SessionSubagentUpdate) {
	set(&s.Title, u.Title)
	set(&s.Description, u.Description)
	if !u.Capabilities.IsUnset() {
		s.Capabilities = u.Capabilities.Ptr()
	}
	if !u.State.IsUnset() {
		s.State = u.State.Ptr()
	}
}

// sessionMessage is an inter-session message's ACP data in this session's transcript (each
// session_message an upsert, each session_message_chunk appended to its content), shown as an
// acp:session_message activity, message-<sessionId>-<messageId>, in its session's scope: AG-UI has
// no message from one agent to another. Each view of a message is in its own transcript (the
// parent's outgoing task and incoming reply, the child's incoming task), linked by their ids.
type sessionMessage struct {
	MessageID          acp.MessageId      `json:"messageId"`
	SenderSessionID    acp.SessionId      `json:"senderSessionId,omitempty"`
	RecipientSessionID acp.SessionId      `json:"recipientSessionId,omitempty"`
	SenderMessageID    acp.MessageId      `json:"senderMessageId,omitempty"`
	RecipientMessageID acp.MessageId      `json:"recipientMessageId,omitempty"`
	Content            []acp.ContentBlock `json:"content"`
}

func (t *Translator) sessionMessage(id acp.MessageId) *sessionMessage {
	if t.messages == nil {
		t.messages = map[acp.MessageId]*sessionMessage{}
	}
	if t.messages[id] == nil {
		t.messages[id] = &sessionMessage{MessageID: id, Content: []acp.ContentBlock{}}
	}
	return t.messages[id]
}

func (t *Translator) showSessionMessage(m *sessionMessage) []events.Event {
	return append(t.closeSegment(), t.activity(fmt.Sprintf("message-%s-%s", t.state.SessionID, m.MessageID), "acp:session_message", m))
}

// childOf is the subagent an elicitation's session is, "" for the thread's own.
func (t *Translator) childOf(s *acp.ElicitationSessionScope) string {
	if s != nil && t.children[s.SessionId] != nil {
		return string(s.SessionId)
	}
	return ""
}
