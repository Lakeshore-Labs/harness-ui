package main

import "testing"

// Only the four generative UI tools of the page's server are direct, never the whole server: with the whole server
// direct, google/gemini-3-flash-preview never called render_spec.
func TestOnlyTheGenerativeUIToolsAreDirect(t *testing.T) {
	if len(pageToolsExposure) != 1 {
		t.Fatalf("servers = %v, want only %q", pageToolsExposure, pageTools)
	}
	s, ok := pageToolsExposure[pageTools]
	if !ok {
		t.Fatalf("no entry for the page's server %q", pageTools)
	}
	if s.Exposure != "" {
		t.Errorf("server exposure = %q, want unset", s.Exposure)
	}
	want := []string{"render_spec", "show_widget", "read_me", "edit_widget"}
	if len(s.ToolExposure) != len(want) {
		t.Errorf("tool exposure = %v, want %v direct", s.ToolExposure, want)
	}
	if len(s.Tools) != len(want) || s.DefaultToolsApprovalMode != "" {
		t.Errorf("approvals = %v (default %q), want only %v approved", s.Tools, s.DefaultToolsApprovalMode, want)
	}
	for _, n := range want {
		if s.ToolExposure[n] != "direct" {
			t.Errorf("%s = %q, want direct", n, s.ToolExposure[n])
		}
		if s.Tools[n].ApprovalMode != "approve" { // a drawing is never asked about
			t.Errorf("%s approval = %q, want approve", n, s.Tools[n].ApprovalMode)
		}
	}
}
