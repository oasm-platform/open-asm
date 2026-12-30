package execution

import (
	"testing"
	"time"
)

func TestBusyUntil(t *testing.T) {
	now := time.Now()
	a, b := JobSpec{Image: "a"}, JobSpec{Image: "b"}
	m := NewManager(nil, 0)
	m.execs["1"] = &Execution{Spec: a, deadline: now.Add(time.Minute)}
	m.execs["2"] = &Execution{Spec: b, deadline: now.Add(time.Hour)}
	m.execs["3"] = &Execution{Spec: a} // no limit
	if got := m.BusyUntil(a, false); !got.Equal(now.Add(time.Minute)) {
		t.Errorf("own image: %v", got.Sub(now))
	}
	if got := m.BusyUntil(a, true); !got.Equal(now.Add(time.Hour)) {
		t.Errorf("node: %v", got.Sub(now))
	}
	if got := m.BusyUntil(JobSpec{Image: "c"}, false); !got.IsZero() {
		t.Errorf("idle image: %v", got)
	}
}
