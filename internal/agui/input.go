package agui

import (
	"cmp"
	"encoding/json"
	"fmt"
	"strings"

	"github.com/ag-ui-protocol/ag-ui/sdks/community/go/pkg/core/types"
	acp "github.com/coder/acp-go-sdk"
)

// Prompt is the ACP prompt for an AG-UI run (without its session id): the app's context, then
// the new user message, which is the last message (with the part of an answer it quotes, from its
// metadata, first); the client's forwarded props in _meta. A run that resumes interrupts prompts
// nothing (an empty Prompt).
func Prompt(in types.RunAgentInput) acp.PromptRequest {
	var req acp.PromptRequest
	if len(in.Resume) > 0 || len(in.Messages) == 0 {
		return req
	}
	m := in.Messages[len(in.Messages)-1]
	if m.Role != types.RoleUser {
		return req
	}
	var user []acp.ContentBlock
	if s, ok := m.ContentString(); ok {
		user = []acp.ContentBlock{acp.TextBlock(s)}
	} else {
		parts, _ := m.ContentInputContents()
		for _, p := range parts {
			if b, ok := block(p); ok {
				user = append(user, b)
			}
		}
	}
	if len(user) == 0 {
		return req
	}
	// A quote (assistant-ui keeps it in the message's metadata: {text, messageId}) has no ACP
	// field: it goes before the message as a Markdown blockquote, as a chat shows it.
	if q, _ := m.Metadata["quote"].(map[string]any); q != nil {
		if text, _ := q["text"].(string); strings.TrimSpace(text) != "" {
			user = append([]acp.ContentBlock{acp.TextBlock("> " + strings.ReplaceAll(strings.TrimSpace(text), "\n", "\n> "))}, user...)
		}
	}
	// The state of the page's interactables (an artifact) the model doesn't know yet, which
	// assistant-ui stamps on the message's metadata.custom.interactables (react-ag-ui sends its
	// metadata.custom as the message's metadata: metadata.interactables), has no ACP field either:
	// it goes first, in assistant-ui's own wording, as its AI SDK integration does
	// (unstable_injectInteractableContext).
	if text := interactables(m.Metadata); text != "" {
		user = append([]acp.ContentBlock{forModel(acp.TextBlock(text))}, user...)
	}
	// AG-UI context is what the app tells the agent alongside the message; ACP has no field for
	// it, so each entry is a text block after the message: the user's words come first, which an
	// agent may take as the session's title (Pi Durable does). It is for the model, not the user
	// (ACP's annotations.audience), so a replay of the prompt (session/load) leaves it out of the
	// user's message.
	req.Prompt = user
	for _, c := range in.Context {
		req.Prompt = append(req.Prompt, forModel(acp.TextBlock(c.Description+": "+c.Value)))
	}
	if in.ForwardedProps != nil {
		req.Meta.Set("ag-ui/forwardedProps", in.ForwardedProps)
	}
	return req
}

// block is an AG-UI content part as an ACP content block: text as text, inline images and
// audio as such, anything by URL as a resource link, other inline data as an embedded resource.
func block(p types.InputContent) (acp.ContentBlock, bool) {
	if p.Type == types.InputContentTypeText {
		return acp.TextBlock(p.Text), p.Text != ""
	}
	src := p.Source
	if src == nil {
		return acp.ContentBlock{}, false
	}
	name := p.Filename
	if meta, ok := p.Metadata.(map[string]any); ok && name == "" {
		name, _ = meta["filename"].(string)
	}
	if src.Type == "url" {
		link := acp.ResourceLinkBlock(cmp.Or(name, src.Value), src.Value)
		if src.MimeType != "" {
			link.ResourceLink.MimeType = &src.MimeType
		}
		return link, true
	}
	switch p.Type {
	case types.InputContentTypeImage:
		return acp.ImageBlock(src.Value, src.MimeType), true
	case types.InputContentTypeAudio:
		return acp.AudioBlock(src.Value, src.MimeType), true
	}
	blob := &acp.BlobResourceContents{Blob: src.Value, Uri: cmp.Or(name, "attachment")}
	if src.MimeType != "" {
		blob.MimeType = &src.MimeType
	}
	return acp.ResourceBlock(acp.EmbeddedResourceResource{BlobResourceContents: blob}), true
}

// interactables is assistant-ui's model-facing text for the interactable snapshots in a message's
// metadata (unstable_formatInteractableSnapshot, one per line), or "" for none.
func interactables(meta types.Metadata) string {
	items, _ := meta["interactables"].([]any)
	var lines []string
	for _, it := range items {
		e, _ := it.(map[string]any)
		name, _ := e["name"].(string)
		if e == nil || name == "" {
			continue
		}
		if partial, _ := e["partial"].(bool); partial {
			lines = append(lines, fmt.Sprintf(`[State of %s (id: %s) changed — updated fields: %s; fields not listed are unchanged]`, jsonText(name), jsonText(e["id"]), jsonText(e["state"])))
		} else {
			lines = append(lines, fmt.Sprintf(`[Current state of %s (id: %s): %s]`, jsonText(name), jsonText(e["id"]), jsonText(e["state"])))
		}
	}
	if len(lines) == 0 {
		return ""
	}
	return strings.Join(lines, "\n") + "\n\n"
}

// jsonText is v as JSON.stringify writes it (no HTML escaping).
func jsonText(v any) string {
	var b strings.Builder
	e := json.NewEncoder(&b)
	e.SetEscapeHTML(false)
	_ = e.Encode(v)
	return strings.TrimSuffix(b.String(), "\n")
}

// forModel marks a block the bridge adds to the user's prompt for the model only (ACP's
// annotations: audience assistant).
func forModel(b acp.ContentBlock) acp.ContentBlock {
	b.Text.Annotations = &acp.Annotations{Audience: []acp.Role{acp.RoleAssistant}}
	return b
}

// onlyForModel reports whether a block is for the model only: one the bridge added (forModel),
// replayed as the user's (session/load).
func onlyForModel(b acp.ContentBlock) bool {
	if b.Text == nil || b.Text.Annotations == nil {
		return false
	}
	a := b.Text.Annotations.Audience
	return len(a) == 1 && a[0] == acp.RoleAssistant
}
