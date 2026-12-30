package worker

import (
	"fmt"
	"os"
	"time"
)

type TuiEventType int

const (
	EventConnected TuiEventType = iota
	EventDisconnected
	EventJobStarted
	EventJobCompleted
	EventJobOutput
	EventActivity
	EventError
	EventMetrics
	EventSessionCreated
	EventSessionCommand
	EventSessionClosed
	EventSessionOutput
	// EventImagePullProgress reports container-image pull progress (bytes
	// downloaded across layers) for a single job. High-volume by nature — it
	// is dropped like job output when the channel is half full.
	EventImagePullProgress
	// EventStopped is the last event: the worker has ended.
	EventStopped
)

type TuiEvent struct {
	Type      TuiEventType
	Timestamp time.Time
	Source    string // source component (e.g., "RemoteExec", "Jobs")

	// Connected
	WorkerID string
	Host     string
	Port     int

	// Disconnected
	DisconnectReason string

	// Job events
	JobID        string
	Command      string
	AssetID      string
	AssetValue   string
	Success      bool
	Duration     time.Duration
	ErrorMsg     string
	OutputLine   string
	OutputStream string // "stdout" or "stderr"

	// Activity / Error
	ActivityLevel string // "info", "success", "warning", "error"
	Message       string

	// Metrics
	ActiveJobs int

	// Image pull progress
	Image  string
	Pulled float64 // 0..1 bytes downloaded across layers; -1 = indeterminate
	Done   bool

	// Session events
	SessionID       string
	SessionCmdCount int
	SessionActive   bool
	SessionOutput   string
	SessionStream   string
	SessionCommand  string

	// System metrics
	CPUUsage    float64
	MemoryUsed  uint64
	MemoryTotal uint64
	MemoryPct   float64
	GoRoutines  int
	HeapAlloc   uint64
	HeapSys     uint64
}

// eventLabel returns a short human-readable label for each event type.
func eventLabel(t TuiEventType) string {
	switch t {
	case EventConnected:
		return "CONNECT"
	case EventDisconnected:
		return "DISCONN"
	case EventJobStarted:
		return "JOB"
	case EventJobCompleted:
		return "JOB"
	case EventJobOutput:
		return "OUTPUT"
	case EventError:
		return "ERROR"
	case EventMetrics:
		return "METRIC"
	case EventSessionCreated:
		return "SESSION"
	case EventSessionCommand:
		return "SESSION"
	case EventSessionClosed:
		return "SESSION"
	case EventSessionOutput:
		return "OUTPUT"
	case EventImagePullProgress:
		return "IMAGE"
	default:
		return "EVENT"
	}
}

// Emit sends an event to the TUI channel.
// Critical events (completion, connection, error) are always delivered.
// High-volume events (output, activity) are dropped when the channel is half full.
// In headless mode (events == nil), important events are logged to stderr.
func Emit(events chan<- TuiEvent, event TuiEvent) {
	if events == nil {
		// Headless mode: write event to stderr instead.
		// TuiLogger calls already log via their own emit() fallback;
		// this handles direct Emit() calls for job/connection lifecycle.
		event.Timestamp = time.Now()
		ts := event.Timestamp.Format(time.RFC3339)
		src := event.Source
		if src == "" {
			src = "Core"
		}

		switch event.Type {
		case EventMetrics:
			// High volume (1s ticker) — skip in headless mode.
		case EventJobStarted:
			fmt.Fprintf(os.Stderr, "[%s] %-7s [%s] Started: cmd=%q asset=%s id=%s\n",
				ts, eventLabel(event.Type), src, event.Command, event.AssetValue, event.JobID)
		case EventJobCompleted:
			status := "success"
			if !event.Success {
				status = "FAILED"
			}
			fmt.Fprintf(os.Stderr, "[%s] %-7s [%s] %s: id=%s duration=%s msg=%q\n",
				ts, eventLabel(event.Type), src, status, event.JobID, event.Duration, event.ErrorMsg)
		case EventJobOutput:
			line := event.OutputLine
			if len(line) > 300 {
				line = line[:300] + "..."
			}
			fmt.Fprintf(os.Stderr, "[%s] %-7s [%s] %s\n", ts, eventLabel(event.Type), src, line)
		case EventConnected:
			fmt.Fprintf(os.Stderr, "[%s] %-7s [%s] Connected: worker=%s host=%s:%d\n",
				ts, eventLabel(event.Type), src, event.WorkerID, event.Host, event.Port)
		case EventImagePullProgress:
			// One self-overwriting line instead of a line per update: a pull
			// emits tens of progress ticks and headless logs are line-oriented.
			// Nothing is printed once the pull finishes — the activity line
			// that follows already reports the outcome.
			if event.Done {
				break
			}
			pct := "  ?  "
			if event.Pulled >= 0 {
				pct = fmt.Sprintf("%3.0f%%", event.Pulled*100)
			}
			fmt.Fprintf(os.Stderr, "\r[%s] %-7s [%s] pulling %s %s ",
				ts, eventLabel(event.Type), src, event.Image, pct)
		case EventDisconnected:
			fmt.Fprintf(os.Stderr, "[%s] %-7s [%s] %s\n",
				ts, eventLabel(event.Type), src, event.DisconnectReason)
		case EventSessionCreated:
			fmt.Fprintf(os.Stderr, "[%s] %-7s [%s] Created: session=%s\n",
				ts, eventLabel(event.Type), src, event.SessionID)
		case EventSessionClosed:
			fmt.Fprintf(os.Stderr, "[%s] %-7s [%s] Closed: session=%s\n",
				ts, eventLabel(event.Type), src, event.SessionID)
		case EventSessionCommand, EventSessionOutput:
			// Agent commands and their output can hold credentials: the log
			// gets their session, result and size only (logCommandEnd).
		case EventError:
			fmt.Fprintf(os.Stderr, "[%s] %-7s [%s] %s\n",
				ts, eventLabel(event.Type), src, event.Message)
		default:
			// EventActivity etc — typically logged via TuiLogger's own emit().
			// Silent skip here to avoid double-logging.
		}
		return
	}
	event.Timestamp = time.Now()
	switch event.Type {
	case EventActivity, EventJobOutput, EventSessionOutput, EventMetrics, EventImagePullProgress:
		if len(events) > cap(events)/2 && !event.Done {
			return // the rest is for the events the tables depend on
		}
	}
	switch event.Type {
	case EventJobCompleted, EventConnected, EventDisconnected, EventError:
		select {
		case events <- event:
		default:
			// Critical event dropped — channel full. This should not happen
			// in normal operation; log to stderr for diagnostics.
			fmt.Fprintf(os.Stderr, "warning: critical TUI event dropped (type=%d)\n", event.Type)
		}
	default:
		select {
		case events <- event:
		default:
		}
	}
}

type TuiLogger struct {
	events chan<- TuiEvent
	source string
}

func NewTuiLogger(events chan<- TuiEvent, source string) *TuiLogger {
	return &TuiLogger{events: events, source: source}
}

func (l *TuiLogger) Info(msg string, args ...any) {
	l.emit("info", msg, args...)
}

func (l *TuiLogger) Success(msg string, args ...any) {
	l.emit("success", msg, args...)
}

func (l *TuiLogger) Warning(msg string, args ...any) {
	l.emit("warning", msg, args...)
}

func (l *TuiLogger) Error(msg string, args ...any) {
	l.emit("error", msg, args...)
}

func (l *TuiLogger) ErrorE(msg string, err error) {
	l.emit("error", "%s: %v", msg, err)
}

func (l *TuiLogger) Verbose(msg string, args ...any) {
	l.emit("info", msg, args...)
}

func (l *TuiLogger) Debug(msg string, args ...any) {
	l.emit("info", msg, args...)
}

func (l *TuiLogger) emit(level, msg string, args ...any) {
	formatted := msg
	if len(args) > 0 {
		formatted = fmt.Sprintf(msg, args...)
	}

	// Headless mode: no TUI channel — write directly to stderr.
	// library stderr output is still redirected to /dev/null by the caller.
	if l.events == nil {
		ts := time.Now().Format(time.RFC3339)
		fmt.Fprintf(os.Stderr, "[%s] %-7s [%s] %s\n", ts, level, l.source, formatted)
		return
	}

	Emit(l.events, TuiEvent{
		Type:          EventActivity,
		Source:        l.source,
		ActivityLevel: level,
		Message:       formatted,
	})
}

// ImagePullProgress reports container-image pull progress. `pulled` is the
// fraction of bytes downloaded across layers (negative = indeterminate, e.g.
// the layer list is not known yet); done=true marks the terminal update.
//
// This is deliberately NOT an activity log line: a pull emits tens of updates
// per second, and one event per update would flood the activity feed an
// operator reads for job outcomes. The TUI renders it as a dedicated progress
// bar; headless mode overwrites a single stderr line.
func (l *TuiLogger) ImagePullProgress(jobID, image string, pulled float64, done bool) {
	if l.events == nil {
		Emit(nil, TuiEvent{
			Type:   EventImagePullProgress,
			Source: l.source,
			JobID:  jobID,
			Image:  image,
			Pulled: pulled,
			Done:   done,
		})
		return
	}
	select {
	case l.events <- TuiEvent{
		Type:      EventImagePullProgress,
		Timestamp: time.Now(),
		Source:    l.source,
		JobID:     jobID,
		Image:     image,
		Pulled:    pulled,
		Done:      done,
	}:
	default:
		// A dropped tick is invisible: the next one carries the running total.
	}
}
