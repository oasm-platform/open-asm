package worker

import (
	"context"
	"slices"
	"strings"
	"testing"

	"github.com/go-rod/rod"
	"github.com/go-rod/rod/lib/proto"
	"github.com/ysmood/gson"

	"oasm-worker/internal/config"
)

func TestObscuraUnsupported(t *testing.T) {
	obscura := &browserSession{backend: config.BrowserBackendObscura}
	inFrame := &browserSession{backend: config.BrowserBackendObscura, frame: &rod.Page{}}
	chromium := &browserSession{backend: config.BrowserBackendChromium, frame: &rod.Page{}}
	for _, tc := range []struct {
		s    *browserSession
		cmd  string
		args []string
		want string
	}{
		{obscura, "dialog", []string{"accept", "x"}, "unsupported on the obscura browser backend: dialog accept"},
		{obscura, "dialog", []string{"dismiss"}, "unsupported on the obscura browser backend: dialog dismiss"},
		{obscura, "dialog", []string{"status"}, "unsupported on the obscura browser backend: dialog status"},
		{obscura, "dialog", nil, "unsupported on the obscura browser backend: dialog"},
		{inFrame, "snapshot", []string{"-i"}, "unsupported on the obscura browser backend: snapshot inside a frame"},
		{inFrame, "find", []string{"role", "button"}, "unsupported on the obscura browser backend: find role inside a frame"},
		{obscura, "snapshot", nil, ""},
		{obscura, "find", []string{"role", "button"}, ""},
		{inFrame, "find", []string{"text", "x"}, ""},
		{inFrame, "click", []string{"#b"}, ""},
		{chromium, "dialog", []string{"accept"}, ""},
		{chromium, "snapshot", nil, ""},
	} {
		if got := obscuraUnsupported(tc.s, tc.cmd, tc.args); got != tc.want {
			t.Errorf("%s %s %v: got %q, want %q", tc.s.backend, tc.cmd, tc.args, got, tc.want)
		}
	}
}

// The unsupported message is the whole output, with exit code 1.
func TestObscuraUnsupportedIsTheExactOutput(t *testing.T) {
	a := newAgentBrowsers(nil, nil)
	id := newBrowserSessionID()
	s := &browserSession{id: id, backend: config.BrowserBackendObscura, cancel: func() {}}
	a.sessions[id] = s
	a.life.begin(id)
	a.life.end(id)
	t.Cleanup(a.shutdown)
	out, failed, err := a.run(context.Background(), "-s "+id+" dialog accept yes")
	if err != nil || !failed || out != "unsupported on the obscura browser backend: dialog accept" {
		t.Fatalf("out=%q failed=%t err=%v", out, failed, err)
	}
}

func TestEvalFunction(t *testing.T) {
	if got := evalFunction("1 + 1", true); got != "async () => (1 + 1\n)" {
		t.Errorf("expression: %q", got)
	}
	if got := evalFunction("const x = 1; return x", false); got != "async () => {const x = 1; return x\n}" {
		t.Errorf("body: %q", got)
	}
	// The in-page check compiles exactly what the expression form runs.
	if want := "return (document.title\n)"; obscuraAsyncBody("document.title") != want {
		t.Errorf("check body: %q", obscuraAsyncBody("document.title"))
	}
}

func axNode(id string, role, name string, backend int, ignored bool) *proto.AccessibilityAXNode {
	n := &proto.AccessibilityAXNode{NodeID: proto.AccessibilityAXNodeID(id), Ignored: ignored, BackendDOMNodeID: proto.DOMBackendNodeID(backend)}
	if role != "" {
		n.Role = &proto.AccessibilityAXValue{Type: proto.AccessibilityAXValueTypeRole, Value: gson.New(role)}
	}
	if name != "" {
		n.Name = &proto.AccessibilityAXValue{Type: proto.AccessibilityAXValueTypeComputedString, Value: gson.New(name)}
	}
	return n
}

func TestAXNodesByRole(t *testing.T) {
	nodes := []*proto.AccessibilityAXNode{
		axNode("1", "RootWebArea", "Home", 1, false),
		axNode("2", "button", "Click me", 10, false),
		axNode("3", "button", "Submit", 11, false),
		axNode("4", "button", "Click me", 12, true), // ignored
		axNode("5", "button", "Click me", 0, false), // no DOM node
		axNode("6", "link", "Click me", 13, false),
		axNode("7", "", "", 14, false),
	}
	for _, tc := range []struct {
		role, name string
		want       []proto.DOMBackendNodeID
	}{
		{"button", "", []proto.DOMBackendNodeID{10, 11}},
		{"button", "Click me", []proto.DOMBackendNodeID{10}},
		{"button", "click me", nil}, // exact, as Accessibility.queryAXTree
		{"link", "", []proto.DOMBackendNodeID{13}},
		{"heading", "", nil},
	} {
		if got := axNodesByRole(nodes, tc.role, tc.name); !slices.Equal(got, tc.want) {
			t.Errorf("role %q name %q: got %v, want %v", tc.role, tc.name, got, tc.want)
		}
	}
}

func TestClickPoint(t *testing.T) {
	vw, vh := 1920.0, 1080.0
	for _, tc := range []struct {
		name   string
		quads  []proto.DOMQuad
		offset proto.Point
		want   proto.Point
		ok     bool
	}{
		{"centre", []proto.DOMQuad{{8, 1033, 81, 1033, 81, 1071, 8, 1071}}, proto.Point{}, proto.Point{X: 44.5, Y: 1052}, true},
		{"frame offset", []proto.DOMQuad{{8, 50, 91, 50, 91, 88, 8, 88}}, proto.Point{X: 10, Y: 198}, proto.Point{X: 59.5, Y: 267}, true},
		{"below the viewport", []proto.DOMQuad{{8, 2820, 81, 2820, 81, 2858, 8, 2858}}, proto.Point{}, proto.Point{}, false},
		{"zero area", []proto.DOMQuad{{8, 10, 8, 10, 8, 10, 8, 10}}, proto.Point{}, proto.Point{}, false},
		{"first visible quad", []proto.DOMQuad{{0, -50, 10, -50, 10, -40, 0, -40}, {0, 0, 10, 0, 10, 10, 0, 10}}, proto.Point{}, proto.Point{X: 5, Y: 5}, true},
		{"none", nil, proto.Point{}, proto.Point{}, false},
		{"malformed", []proto.DOMQuad{{1, 2, 3}}, proto.Point{}, proto.Point{}, false},
	} {
		got, ok := clickPoint(tc.quads, tc.offset, box{W: vw, H: vh})
		if ok != tc.ok || (ok && got != tc.want) {
			t.Errorf("%s: got %v %t, want %v %t", tc.name, got, ok, tc.want, tc.ok)
		}
	}
}

func TestFindFrame(t *testing.T) {
	tree := &proto.PageFrameTree{
		Frame: &proto.PageFrame{ID: "page-1"},
		ChildFrames: []*proto.PageFrameTree{
			{Frame: &proto.PageFrame{ID: "page-1-frame-1", URL: "http://x/a.html"}},
			{Frame: &proto.PageFrame{ID: "page-1-frame-2"}, ChildFrames: []*proto.PageFrameTree{
				{Frame: &proto.PageFrame{ID: "page-1-frame-3", URL: "http://x/c.html"}},
			}},
		},
	}
	for _, id := range []proto.PageFrameID{"page-1-frame-1", "page-1-frame-3"} {
		if f := findFrame(tree, id); f == nil || f.ID != id {
			t.Errorf("%s: got %v", id, f)
		}
	}
	// The main frame is not an iframe, and unknown ids are not found.
	for _, id := range []proto.PageFrameID{"page-1", "page-9", ""} {
		if f := findFrame(tree, id); f != nil {
			t.Errorf("%q: got %v", id, f)
		}
	}
	if findFrame(nil, "x") != nil {
		t.Error("nil tree")
	}
}

// Obscura cannot snapshot a frame, so "frame" must not send the agent there.
func TestFrameHint(t *testing.T) {
	if got := (&browserSession{backend: config.BrowserBackendChromium}).frameHint(); got != ` (run "snapshot" for its refs)` {
		t.Errorf("chromium: %q", got)
	}
	if got := (&browserSession{backend: config.BrowserBackendObscura}).frameHint(); strings.Contains(got, `run "snapshot"`) {
		t.Errorf("obscura: %q", got)
	}
}

// A closed tab's offline interception stops with it.
func TestForgetStopsOfflineInterception(t *testing.T) {
	stopped := false
	s := &browserSession{backend: config.BrowserBackendObscura, offline: map[proto.TargetTargetID]context.CancelFunc{"t1": func() { stopped = true }}}
	s.forget("t1")
	if !stopped || len(s.offline) != 0 {
		t.Fatalf("stopped=%t offline=%v", stopped, s.offline)
	}
}

func TestLogConsoleErrorsOnlyOnObscura(t *testing.T) {
	chromium := &browserSession{backend: config.BrowserBackendChromium}
	chromium.logConsole(proto.RuntimeConsoleAPICalledTypeError, "boom")
	if got := chromium.errs.list(""); len(got) != 0 {
		t.Errorf("chromium errors: %v", got)
	}
	if got := chromium.console.list(""); !slices.Equal(got, []string{"[error] boom"}) {
		t.Errorf("chromium console: %v", got)
	}
	obscura := &browserSession{backend: config.BrowserBackendObscura}
	obscura.logConsole(proto.RuntimeConsoleAPICalledTypeLog, "hi")
	obscura.logConsole(proto.RuntimeConsoleAPICalledTypeError, "boom")
	if got := obscura.errs.list(""); !slices.Equal(got, []string{"boom"}) {
		t.Errorf("obscura errors: %v", got)
	}
}

// Commands that never act inside the frame, and Chromium sessions, skip the
// frame check entirely (the stub frame here has no browser behind it).
func TestRefreshFrameSkips(t *testing.T) {
	f := &rod.Page{}
	inFrame := &browserSession{backend: config.BrowserBackendObscura, frame: f, obscuraFrame: obscuraFrameRef{page: f}}
	for name := range frameFreeCommands {
		if err := inFrame.refreshFrame(context.Background(), name, nil); err != nil {
			t.Errorf("%s: %v", name, err)
		}
	}
	if err := inFrame.refreshFrame(context.Background(), "frame", []string{"main"}); err != nil {
		t.Errorf("frame main: %v", err)
	}
	chromium := &browserSession{backend: config.BrowserBackendChromium, frame: f}
	if err := chromium.refreshFrame(context.Background(), "click", nil); err != nil {
		t.Errorf("chromium: %v", err)
	}
	// Entered some other way (not this frame ref): nothing to refresh.
	other := &browserSession{backend: config.BrowserBackendObscura, frame: f}
	if err := other.refreshFrame(context.Background(), "click", nil); err != nil {
		t.Errorf("foreign frame: %v", err)
	}
	for _, c := range [][]string{{"click"}, {"get"}, {"eval"}, {"find"}, {"wait"}, {"fill"}, {"storage"}, {"snapshot"}, {"frame", "#inner"}, {"frame"}} {
		if frameFree(c[0], c[1:]) {
			t.Errorf("%v acts inside the frame", c)
		}
	}
}

func TestFrameChain(t *testing.T) {
	// Values measured on Obscura for testdata/browser_site/nested.html.
	outer := box{X: 61, Y: 143, W: 500, H: 300}
	inner := box{X: 78, Y: 58, W: 300, H: 150}
	off, clip := frameChain([]box{outer, inner}, 1920, 1080)
	if off != (proto.Point{X: 139, Y: 201}) {
		t.Errorf("offset %v", off)
	}
	if clip != (box{X: 139, Y: 201, W: 300, H: 150}) {
		t.Errorf("clip %v", clip)
	}
	// The inner button's centre (102.5, 69) lands at (241.5, 270) in the tab.
	if pt, ok := clickPoint([]proto.DOMQuad{{55, 50, 150, 50, 150, 88, 55, 88}}, off, clip); !ok || pt != (proto.Point{X: 241.5, Y: 270}) {
		t.Errorf("point %v %t", pt, ok)
	}
	// Scrolled out of the inner iframe: outside its visible box.
	if _, ok := clickPoint([]proto.DOMQuad{{0, 200, 10, 200, 10, 210, 0, 210}}, off, clip); ok {
		t.Error("a point below the inner iframe must not be clickable")
	}
	// An outer iframe partly off screen clips the inner one.
	_, clip = frameChain([]box{{X: 1800, Y: 0, W: 500, H: 300}, {X: 50, Y: 0, W: 300, H: 150}}, 1920, 1080)
	if clip != (box{X: 1850, Y: 0, W: 70, H: 150}) {
		t.Errorf("clipped %v", clip)
	}
	// No frames: the tab's viewport.
	if off, clip := frameChain(nil, 1920, 1080); off != (proto.Point{}) || clip != (box{W: 1920, H: 1080}) {
		t.Errorf("tab: %v %v", off, clip)
	}
}

// The advice must work from the main page, so it names the whole chain.
func TestFrameGone(t *testing.T) {
	for _, tc := range []struct {
		targets []string
		want    string
	}{
		{[]string{"#fr"}, `back on the main page — enter it again with "frame #fr"`},
		{[]string{"#outer", "@e3"}, `enter it again with "frame #outer" then "frame @e3"`},
	} {
		if got := frameGone(tc.targets).Error(); !strings.Contains(got, tc.want) {
			t.Errorf("%v: %q", tc.targets, got)
		}
	}
}

// Each step of the advice runs as typed: the tokenizer gives back the target.
func TestFrameGoneQuotesTargets(t *testing.T) {
	targets := []string{"#outer", "text=Foo bar", `text=it's "x"`, `xpath=//a[@x='1']`}
	msg := frameGone(targets).Error()
	_, steps, ok := strings.Cut(msg, "enter it again with ")
	if !ok {
		t.Fatal(msg)
	}
	for i, step := range strings.Split(steps, " then ") {
		step = strings.TrimSuffix(strings.TrimPrefix(step, `"`), `"`)
		toks, err := tokenize(step)
		if err != nil || len(toks) != 2 || toks[0].val != "frame" || toks[1].val != targets[i] {
			t.Errorf("step %q: %v %v", step, toks, err)
		}
	}
}

// The frame check runs inside the handler runHandler guards, and a failed
// check stops the command before its handler.
func TestRefreshingFrameRunsBeforeTheHandler(t *testing.T) {
	f := &rod.Page{}
	s := &browserSession{backend: config.BrowserBackendObscura, frame: f, obscuraFrame: obscuraFrameRef{page: f}}
	ran := false
	h := func(context.Context, *browserSession, []string) (string, error) { ran = true; return "ok", nil }
	_, _, err := runHandler(context.Background(), refreshingFrame("click", h), s, nil)
	if err == nil || ran {
		t.Fatalf("err=%v ran=%t", err, ran)
	}
	out, _, err := runHandler(context.Background(), refreshingFrame("frame", h), s, []string{"main"})
	if err != nil || out != "ok" {
		t.Fatalf("frame main: %q %v", out, err)
	}
}
