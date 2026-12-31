package worker

import "testing"

// A flood of log lines must not cost the TUI the end of a job, which would
// stay in its table.
func TestLogLinesLeaveRoomForJobEvents(t *testing.T) {
	events := make(chan TuiEvent, 100)
	log := NewTuiLogger(events, "Docker")
	for range 200 {
		Emit(events, TuiEvent{Type: EventActivity})
		Emit(events, TuiEvent{Type: EventJobOutput})
		Emit(events, TuiEvent{Type: EventSessionOutput})
		log.ImagePullProgress("j", "img", 0.5, false)
	}
	Emit(events, TuiEvent{Type: EventJobStarted})
	Emit(events, TuiEvent{Type: EventJobCompleted})
	Emit(events, TuiEvent{Type: EventSessionClosed})
	log.ImagePullProgress("j", "img", 1, true)
	close(events)
	got, pullDone := map[TuiEventType]int{}, false
	for e := range events {
		pullDone = pullDone || e.Done
		got[e.Type]++
	}
	if got[EventJobStarted] != 1 || got[EventJobCompleted] != 1 || got[EventSessionClosed] != 1 || !pullDone {
		t.Errorf("events delivered: %v, end of the pull: %t", got, pullDone)
	}
}
