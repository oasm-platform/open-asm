package execution

import (
	"testing"
	"time"
)

func TestSlotsInUse(t *testing.T) {
	a, b, c := JobSpec{Image: "a"}, JobSpec{Image: "b"}, JobSpec{Image: "c"}
	m := NewManager(nil, 0)
	m.SetPool(NewPoolManager(time.Minute, 1, 1))
	check := func(what string, spec JobSpec, node, want bool) {
		t.Helper()
		if got := m.SlotsInUse(spec, node); got != want {
			t.Errorf("%s: %v, want %v", what, got, want)
		}
	}
	m.execs["1"] = &Execution{Spec: a, deadline: time.Now().Add(-time.Second)}
	m.execs["2"] = &Execution{Spec: a} // no limit
	check("past its limit", a, true, false)
	m.execs["3"] = &Execution{Spec: b, deadline: time.Now().Add(time.Hour)}
	check("within its limit", b, false, true)
	check("other image", a, false, false)
	check("other image, node full", a, true, true)
	delete(m.execs, "3")
	m.pool.pendingReplicas["4"] = replicaRequest{poolKey: poolKeyFor(c)}
	check("being created", c, false, true)
	check("other image being created", a, false, false)
	check("other image being created, node full", a, true, true)
}
