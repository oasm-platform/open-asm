package worker

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	workerspb "oasm-worker/internal/gen/workers"
)

// A session id names a directory directly under the workspace root, or a
// container: anything that is not one plain path element is refused.
func TestCommandNeedsAPlainSessionID(t *testing.T) {
	const cmd = workerspb.RemoteExecuteSubscribeEventType_REMOTE_EXECUTE_SUBSCRIBE_EVENT_COMMAND
	parent := t.TempDir()
	root := filepath.Join(parent, "sessions")
	refused := []string{"..", "../x", "/x", "a/b", `a\b`, ".", "a/../../x"}
	var events []*workerspb.RemoteExecuteSubscribeResponse
	for _, id := range refused {
		events = append(events, &workerspb.RemoteExecuteSubscribeResponse{Id: "bad:" + id, SessionId: id, Type: cmd, Command: "echo ran"})
	}
	events = append(events, &workerspb.RemoteExecuteSubscribeResponse{Id: "ok", SessionId: "2f1c8a52-0f6e-4c61-9a51-6b1f0c1d2e3f", Type: cmd, Command: "echo ran"})

	srv := runScriptedStream(t, events, nil, root, func(s *streamWorkerServer) bool {
		if len(s.resultsFor("ok")) < 2 {
			return false
		}
		entries, err := os.ReadDir(parent)
		if err != nil {
			t.Fatal(err)
		}
		for _, e := range entries {
			if e.Name() != "sessions" {
				t.Errorf("%s was created outside the workspace root", e.Name())
			}
		}
		entries, _ = os.ReadDir(root)
		if len(entries) != 1 {
			t.Errorf("workspace root holds %v, want the one valid session", entries)
		}
		return true
	})
	for _, id := range refused {
		got := srv.resultsFor("bad:" + id)
		if len(got) != 1 || got[0].Type != workerspb.RemoteExecuteResultEventType_REMOTE_EXECUTE_RESULT_ERROR || !strings.Contains(string(got[0].Data), "invalid session id") {
			t.Errorf("session id %q: results = %v, want one refusal", id, got)
		}
	}
	if len(srv.resultsFor("ok")) < 2 {
		t.Error("a valid session id was refused")
	}
	if _, err := os.Stat(parent); err != nil {
		t.Errorf("the workspace root's parent is gone: %v", err)
	}
}
