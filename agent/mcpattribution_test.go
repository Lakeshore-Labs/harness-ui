package agent

import (
	"encoding/json"
	"io"
	"strings"
	"testing"
	"testing/iotest"

	acp "github.com/coder/acp-go-sdk"
)

// The MCP-over-ACP RFD's toolCallId (ACP schema v1.35.0) is read off the stream, a byte at a time
// as a pipe may deliver it, and is the forwarded call's; the stream passes on unchanged. Each id is
// taken once. An id an agent puts anywhere else is no ACP field, and names nothing.
func TestAttributions(t *testing.T) {
	in := `{"jsonrpc":"2.0","id":7,"method":"mcp/message","params":{"serverId":"app-2","requestId":"3","sessionId":"s","toolCallId":"tc-rfd","method":"tools/call","params":{"name":"get-time","arguments":{},"_meta":{"claudecode/toolUseId":"tc-claude"}}}}` + "\n" +
		`{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"toolCallId mcp/message"}}}}` + "\n"
	a := newAttributions(iotest.OneByteReader(strings.NewReader(in)))
	out, err := io.ReadAll(a)
	if err != nil || string(out) != in {
		t.Fatalf("the stream changed: %q, %v", out, err)
	}
	r := acp.UnstableMessageMcpRequest{ServerId: "app-2", RequestId: "3", Method: "tools/call",
		Params: map[string]json.RawMessage{"_meta": json.RawMessage(`{"claudecode/toolUseId":"tc-claude"}`)}}
	r.Meta.Set("toolCallId", "tc-envelope")
	params := withToolCall(r, a.take(r))
	var meta map[string]any
	json.Unmarshal(params["_meta"], &meta)
	if got := meta[MetaToolCallID]; got != "tc-rfd" {
		t.Errorf("forwarded tool call %v, want the RFD's tc-rfd", got)
	}
	if got := a.take(r); got != "" {
		t.Errorf("taken twice: %q", got)
	}
	meta = nil
	json.Unmarshal(withToolCall(r, "")["_meta"], &meta)
	if got, ok := meta[MetaToolCallID]; ok {
		t.Errorf("without the RFD's, forwarded %v, want none", got)
	}
}
