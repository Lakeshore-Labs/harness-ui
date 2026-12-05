package agent

import (
	"bytes"
	"encoding/json"
	"io"
	"sync"

	acp "github.com/coder/acp-go-sdk"
)

// attributions reads, from the agent's side of the stream, the tool call each mcp/message request
// names: the MCP-over-ACP RFD's toolCallId (agentclientprotocol.com/rfds/mcp-over-acp; ACP schema
// v1.35.0, #2988), next to serverId and requestId. acp-go-sdk v0.20.0 decodes the request without it.
// ponytail: delete this file once acp-go-sdk's UnstableMessageMcpRequest has ToolCallId.
type attributions struct {
	r   io.Reader
	buf []byte // the current line so far

	mu  sync.Mutex
	ids map[attributionKey]string // by request, until its handler takes it
}

type attributionKey struct {
	server  acp.McpServerAcpId
	request acp.UnstableMcpRequestId
}

func newAttributions(r io.Reader) *attributions {
	return &attributions{r: r, ids: map[attributionKey]string{}}
}

// Read passes the stream on as it is, noting each complete line's attribution first: the SDK reads
// a line only once it is whole, so a request's id is noted before its handler runs.
func (a *attributions) Read(p []byte) (int, error) {
	n, err := a.r.Read(p)
	a.buf = append(a.buf, p[:n]...)
	for {
		i := bytes.IndexByte(a.buf, '\n')
		if i < 0 {
			break
		}
		a.note(a.buf[:i])
		a.buf = a.buf[i+1:]
	}
	return n, err
}

func (a *attributions) note(line []byte) {
	if !bytes.Contains(line, []byte(`"mcp/message"`)) || !bytes.Contains(line, []byte(`"toolCallId"`)) {
		return
	}
	var m struct {
		Method string `json:"method"`
		Params struct {
			ServerId   acp.McpServerAcpId       `json:"serverId"`
			RequestId  acp.UnstableMcpRequestId `json:"requestId"`
			ToolCallId string                   `json:"toolCallId"`
		} `json:"params"`
	}
	if json.Unmarshal(line, &m) != nil || m.Method != acp.ClientMethodMcpMessage || m.Params.ToolCallId == "" {
		return
	}
	a.mu.Lock()
	a.ids[attributionKey{m.Params.ServerId, m.Params.RequestId}] = m.Params.ToolCallId
	a.mu.Unlock()
}

// take is the tool call the request names, "" if none, and forgets it.
func (a *attributions) take(r acp.UnstableMessageMcpRequest) string {
	k := attributionKey{r.ServerId, r.RequestId}
	a.mu.Lock()
	defer a.mu.Unlock()
	id := a.ids[k]
	delete(a.ids, k)
	return id
}
