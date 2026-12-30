package worker

import "testing"

// A flood of log lines must not cost the TUI the end of a job, which would
// stay in its table.
func TestLogLinesLeaveRoomForJobEvents(t *testing.T) {
	events := make(chan TuiEvent, 100)
	for range 200 {
		Emit(events, TuiEvent{Type: EventActivity})
		Emit(events, TuiEvent{Type: EventJobOutput})
		Emit(events, TuiEvent{Type: EventSessionOutput})
	}
	Emit(events, TuiEvent{Type: EventJobStarted})
	Emit(events, TuiEvent{Type: EventJobCompleted})
	Emit(events, TuiEvent{Type: EventSessionClosed})
	close(events)
	got := map[TuiEventType]int{}
	for e := range events {
		got[e.Type]++
	}
	if got[EventJobStarted] != 1 || got[EventJobCompleted] != 1 || got[EventSessionClosed] != 1 {
		t.Errorf("events delivered: %v", got)
	}
}
