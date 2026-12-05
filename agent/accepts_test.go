package agent

import (
	"errors"
	"testing"

	acp "github.com/coder/acp-go-sdk"
)

// A prompt carries only what the agent advertises, besides text and links.
func TestAccepts(t *testing.T) {
	image := acp.ImageBlock("aGk=", "image/png")
	audio := acp.AudioBlock("aGk=", "audio/wav")
	blob := acp.ResourceBlock(acp.EmbeddedResourceResource{BlobResourceContents: &acp.BlobResourceContents{Blob: "aGk=", Uri: "a"}})
	link := acp.ResourceLinkBlock("a", "https://example.com/a")
	for _, c := range []struct {
		takes acp.PromptCapabilities
		block acp.ContentBlock
		ok    bool
	}{
		{acp.PromptCapabilities{}, acp.TextBlock("hi"), true},
		{acp.PromptCapabilities{}, link, true},
		{acp.PromptCapabilities{}, image, false},
		{acp.PromptCapabilities{Image: true}, image, true},
		{acp.PromptCapabilities{Image: true}, audio, false},
		{acp.PromptCapabilities{Audio: true}, audio, true},
		{acp.PromptCapabilities{Image: true}, blob, false},
		{acp.PromptCapabilities{EmbeddedContext: true}, blob, true},
	} {
		err := (&Agent{takes: c.takes}).accepts([]acp.ContentBlock{c.block})
		if (err == nil) != c.ok || err != nil && !errors.Is(err, ErrBadInput) {
			t.Errorf("takes %+v, block %+v: err %v", c.takes, c.block, err)
		}
	}
}
