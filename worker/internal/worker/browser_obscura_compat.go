package worker

// What agent browser commands do differently on the Obscura backend. Every
// workaround answers a gap measured on connector-obscura 0.2.9 (design spec,
// "Spike results"); a Chromium session never takes these paths.

import (
	"context"
	"errors"
	"fmt"
	"math"
	"strings"

	"github.com/go-rod/rod"
	"github.com/go-rod/rod/lib/input"
	"github.com/go-rod/rod/lib/proto"

	"oasm-worker/internal/config"
)

const obscuraUnsupportedPrefix = "unsupported on the obscura browser backend: "

func (s *browserSession) onObscura() bool { return s.backend == config.BrowserBackendObscura }

func (s *browserSession) inFrame() bool {
	s.stateMu.Lock()
	defer s.stateMu.Unlock()
	return s.frame != nil
}

// obscuraUnsupported returns the whole output of a command Obscura cannot
// run, or "" when it can.
func obscuraUnsupported(s *browserSession, name string, args []string) string {
	if !s.onObscura() {
		return ""
	}
	switch {
	case name == "dialog":
		// Obscura answers JS dialogs itself and reports none over CDP.
		if len(args) > 0 {
			name += " " + args[0]
		}
		return obscuraUnsupportedPrefix + name
	case !s.inFrame():
	case name == "snapshot":
		// Accessibility.getFullAXTree ignores frameId and returns the tab's tree.
		return obscuraUnsupportedPrefix + "snapshot inside a frame"
	case name == "find" && len(args) > 0 && args[0] == "role":
		return obscuraUnsupportedPrefix + "find role inside a frame"
	}
	return ""
}

// evalFunction is what "eval" runs: js as an expression, or as a function
// body.
func evalFunction(js string, expression bool) string {
	if expression {
		return "async () => (" + js + "\n)"
	}
	return "async () => {" + js + "\n}"
}

// isExpression reports whether js parses as an expression, by compiling only:
// retrying after a failed run would repeat its side effects (a runtime
// SyntaxError, e.g. JSON.parse).
func (s *browserSession) isExpression(p *rod.Page, js string) (bool, error) {
	if s.onObscura() {
		// No Runtime.compileScript: compile the same code in the page.
		res, err := p.Eval(obscuraSyntaxCheckJS, obscuraAsyncBody(js))
		if err != nil {
			return false, err
		}
		return res.Value.Bool(), nil
	}
	compiled, err := proto.RuntimeCompileScript{Expression: evalFunction(js, true)}.Call(p)
	if err != nil {
		return false, err
	}
	return compiled.ExceptionDetails == nil, nil
}

// obscuraAsyncBody is the AsyncFunction body equivalent to
// evalFunction(js, true).
func obscuraAsyncBody(js string) string { return "return (" + js + "\n)" }

const obscuraSyntaxCheckJS = `(body) => {
	try {
		new (Object.getPrototypeOf(async function () {}).constructor)(body);
		return true;
	} catch (e) {
		if (e instanceof SyntaxError) return false;
		throw e;
	}
}`

// findByRole finds elements by AX role and exact accessible name.
func (s *browserSession) findByRole(p *rod.Page, role, name string) (rod.Elements, error) {
	if !s.onObscura() {
		return findByRole(p, role, name)
	}
	// Accessibility.queryAXTree returns nothing on Obscura; the full tree is
	// right.
	tree, err := proto.AccessibilityGetFullAXTree{}.Call(p)
	if err != nil {
		return nil, err
	}
	var els rod.Elements
	for _, id := range axNodesByRole(tree.Nodes, role, name) {
		obj, err := proto.DOMResolveNode{BackendNodeID: id}.Call(p)
		if err != nil {
			continue
		}
		if el, err := p.ElementFromObject(obj.Object); err == nil {
			els = append(els, el)
		}
	}
	return els, nil
}

// axNodesByRole returns the DOM nodes of the tree's nodes with role and, if
// name is set, exactly that accessible name, as queryAXTree matches them.
func axNodesByRole(nodes []*proto.AccessibilityAXNode, role, name string) []proto.DOMBackendNodeID {
	var ids []proto.DOMBackendNodeID
	for _, n := range nodes {
		if n.Ignored || n.BackendDOMNodeID == 0 || axString(n.Role) != role {
			continue
		}
		if name != "" && axString(n.Name) != name {
			continue
		}
		ids = append(ids, n.BackendDOMNodeID)
	}
	return ids
}

// click presses button count times on el.
func (s *browserSession) click(ctx context.Context, el *rod.Element, button proto.InputMouseButton, count int) error {
	if !s.onObscura() {
		return el.Click(button, count)
	}
	pt, err := s.obscuraPoint(ctx, el, true)
	if err != nil {
		return err
	}
	if disabled, err := el.Context(ctx).Disabled(); err == nil && disabled {
		return errors.New("element is disabled")
	}
	m := el.Page().Mouse
	if err := m.MoveTo(pt); err != nil {
		return err
	}
	return m.Click(button, count)
}

func (s *browserSession) hover(ctx context.Context, el *rod.Element) error {
	if !s.onObscura() {
		return el.Hover()
	}
	pt, err := s.obscuraPoint(ctx, el, true)
	if err != nil {
		return err
	}
	return el.Page().Mouse.MoveTo(pt)
}

const scrollIntoViewJS = `function () { this.scrollIntoView({block: 'center', inline: 'center'}) }`

// DOM.scrollIntoViewIfNeeded fails on Obscura for a node inside an iframe.
func (s *browserSession) scrollIntoView(ctx context.Context, el *rod.Element) error {
	if !s.onObscura() {
		return el.ScrollIntoView()
	}
	_, err := el.Context(ctx).Eval(scrollIntoViewJS)
	return err
}

func (s *browserSession) focus(ctx context.Context, el *rod.Element) error {
	if !s.onObscura() {
		return el.Focus()
	}
	_, err := el.Context(ctx).Eval(`function () { this.scrollIntoView({block: 'center', inline: 'center'}); this.focus() }`)
	return err
}

// Obscura sends keyboard input to the tab's focused element, never into an
// iframe, so inside a frame text is set and key events are fired from JS.

func (s *browserSession) fill(ctx context.Context, el *rod.Element, text string) error {
	if s.onObscura() && s.inFrame() {
		_, err := el.Context(ctx).Eval(obscuraSetValueJS, text, false)
		return err
	}
	if err := el.SelectAllText(); err != nil {
		return err
	}
	return el.Input(text)
}

func (s *browserSession) typeInto(ctx context.Context, el *rod.Element, text string) error {
	if s.onObscura() && s.inFrame() {
		_, err := el.Context(ctx).Eval(obscuraSetValueJS, text, true)
		return err
	}
	if err := s.focus(ctx, el); err != nil {
		return err
	}
	// Caret to the end so typing appends, as after a user's click.
	_, _ = el.Eval(`function () { if (typeof this.setSelectionRange === 'function') { try { const n = this.value.length; this.setSelectionRange(n, n) } catch (e) {} } }`)
	page, err := s.page()
	if err != nil {
		return err
	}
	return typeText(page.Context(ctx), text)
}

const obscuraSetValueJS = `function (text, append) {
	if (!('value' in this)) throw new Error('element is not a text field');
	this.focus();
	const v = append ? String(this.value) + text : text;
	const desc = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(this), 'value');
	if (desc && desc.set) desc.set.call(this, v); else this.value = v;
	this.dispatchEvent(new Event('input', {bubbles: true}));
	this.dispatchEvent(new Event('change', {bubbles: true}));
}`

// press types the last key with the others held down.
func (s *browserSession) press(ctx context.Context, p *rod.Page, keys []input.Key) error {
	if s.onObscura() && s.inFrame() {
		mods := map[string]bool{}
		for _, k := range keys[:len(keys)-1] {
			mods[k.Info().Key] = true
		}
		_, err := p.Context(ctx).Eval(obscuraKeyJS, keys[len(keys)-1].Info().Key, mods)
		return err
	}
	// Modifiers stay down while the last key is typed; Do releases them.
	ka := p.Context(ctx).KeyActions()
	if len(keys) > 1 {
		ka = ka.Press(keys[:len(keys)-1]...)
	}
	return ka.Type(keys[len(keys)-1]).Do()
}

const obscuraKeyJS = `(key, mods) => {
	const t = document.activeElement || document.body;
	const init = {key, bubbles: true, cancelable: true, ctrlKey: !!mods.Control, shiftKey: !!mods.Shift, altKey: !!mods.Alt, metaKey: !!mods.Meta};
	t.dispatchEvent(new KeyboardEvent('keydown', init));
	t.dispatchEvent(new KeyboardEvent('keyup', init));
}`

// drag moves the mouse from src to dst with the button down.
func (s *browserSession) drag(ctx context.Context, src, dst *rod.Element) error {
	if !s.onObscura() {
		return chromiumDrag(ctx, s, src, dst)
	}
	// Obscura has no drag interception, so HTML5 drag and drop does not fire;
	// mouse handlers see the whole gesture.
	from, err := s.obscuraPoint(ctx, src, true)
	if err != nil {
		return err
	}
	to, err := s.obscuraPoint(ctx, dst, false)
	if err != nil {
		return fmt.Errorf("drop target: %w", err)
	}
	m := src.Page().Mouse
	if err := m.MoveTo(from); err != nil {
		return err
	}
	if err := m.Down(proto.InputMouseButtonLeft, 1); err != nil {
		return err
	}
	if err := m.MoveLinear(to, 10); err != nil {
		return err
	}
	return m.Up(proto.InputMouseButtonLeft, 1)
}

// obscuraPoint returns the viewport point a click on el lands on, after
// scrolling it into view if scroll is set. rod's Interactable adds the scroll
// offset to the hit test's coordinates, which on Obscura misses a scrolled
// element.
func (s *browserSession) obscuraPoint(ctx context.Context, el *rod.Element, scroll bool) (proto.Point, error) {
	el = el.Context(ctx)
	var offset proto.Point
	owner := s.obscuraFrameOwner()
	if owner != nil {
		owner = owner.Context(ctx)
		if scroll {
			if _, err := owner.Eval(scrollIntoViewJS); err != nil {
				return proto.Point{}, err
			}
		}
		res, err := owner.Eval(`function () { const r = this.getBoundingClientRect(); return [r.left + this.clientLeft, r.top + this.clientTop] }`)
		if err != nil {
			return proto.Point{}, err
		}
		offset = proto.Point{X: res.Value.Get("0").Num(), Y: res.Value.Get("1").Num()}
	}
	if scroll {
		if _, err := el.Eval(scrollIntoViewJS); err != nil {
			return proto.Point{}, err
		}
	}
	var quads []proto.DOMQuad
	if owner == nil {
		shape, err := el.Shape()
		if err != nil {
			return proto.Point{}, err
		}
		quads = shape.Quads
	} else {
		// Inside an iframe Obscura's content quads do not match its layout;
		// the element's own client rects do.
		res, err := el.Eval(`function () { return [...this.getClientRects()].map(r => [r.left, r.top, r.right, r.top, r.right, r.bottom, r.left, r.bottom]) }`)
		if err != nil {
			return proto.Point{}, err
		}
		for _, q := range res.Value.Arr() {
			var quad proto.DOMQuad
			for _, v := range q.Arr() {
				quad = append(quad, v.Num())
			}
			quads = append(quads, quad)
		}
	}
	// The viewport is the tab's, also for an element inside an iframe.
	var vp *proto.RuntimeRemoteObject
	var err error
	if owner != nil {
		vp, err = owner.Eval(`function () { return [innerWidth, innerHeight] }`)
	} else {
		vp, err = el.Eval(`function () { return [innerWidth, innerHeight] }`)
	}
	if err != nil {
		return proto.Point{}, err
	}
	pt, ok := clickPoint(quads, offset, vp.Value.Get("0").Num(), vp.Value.Get("1").Num())
	if !ok {
		return proto.Point{}, errors.New("element has no visible box in the viewport (hidden or scrolled away?)")
	}
	hit, err := el.Eval(obscuraHitJS, pt.X-offset.X, pt.Y-offset.Y)
	if err != nil {
		return proto.Point{}, err
	}
	if covered := hit.Value.Str(); covered != "" {
		return proto.Point{}, fmt.Errorf("element is covered by <%s>", covered)
	}
	return pt, nil
}

// obscuraHitJS names the element at (x, y) of el's document when it is
// neither el nor inside it.
const obscuraHitJS = `function (x, y) {
	const hit = document.elementFromPoint(x, y);
	if (!hit || hit === this || this.contains(hit)) return '';
	return hit.tagName.toLowerCase() + (hit.id ? '#' + hit.id : '');
}`

// clickPoint is the centre of the first quad with an area whose centre,
// moved by offset, lies inside a vw×vh viewport.
func clickPoint(quads []proto.DOMQuad, offset proto.Point, vw, vh float64) (proto.Point, bool) {
	for _, q := range quads {
		if len(q) != 8 {
			continue
		}
		minX, maxX, minY, maxY := math.Inf(1), math.Inf(-1), math.Inf(1), math.Inf(-1)
		var c proto.Point
		for i := 0; i < 8; i += 2 {
			minX, maxX = math.Min(minX, q[i]), math.Max(maxX, q[i])
			minY, maxY = math.Min(minY, q[i+1]), math.Max(maxY, q[i+1])
			c.X += q[i] / 4
			c.Y += q[i+1] / 4
		}
		c.X += offset.X
		c.Y += offset.Y
		if maxX-minX <= 0 || maxY-minY <= 0 || c.X < 0 || c.Y < 0 || c.X >= vw || c.Y >= vh {
			continue
		}
		return c, true
	}
	return proto.Point{}, false
}

// obscuraFrameRef is the iframe an Obscura session's commands are scoped to.
type obscuraFrameRef struct {
	page  *rod.Page    // what browserSession.frame was set to
	owner *rod.Element // the iframe element in the tab
}

// obscuraFrameOwner returns the iframe element while the session is inside
// the frame it was entered with, else nil.
func (s *browserSession) obscuraFrameOwner() *rod.Element {
	s.stateMu.Lock()
	defer s.stateMu.Unlock()
	if s.frame == nil || s.frame != s.obscuraFrame.page {
		return nil
	}
	return s.obscuraFrame.owner
}

// enterFrame scopes later commands to the iframe el. The frame page outlives
// this command, so it is bound to the session's context.
func (s *browserSession) enterFrame(ctx context.Context, el *rod.Element) error {
	if !s.onObscura() {
		// rod resolves the frame's JS context through the iframe element, so
		// neither may keep this command's ctx.
		f, err := el.Context(s.sessCtx).Frame()
		if err != nil {
			return err
		}
		s.stateMu.Lock()
		s.frame = f.Context(s.sessCtx)
		s.stateMu.Unlock()
		return nil
	}
	// rod's Element.Frame dereferences DOM.describeNode's contentDocument,
	// which Obscura leaves out. The frame is found in the frame tree and
	// reached through an isolated world: the DOM is shared, the page's own
	// JS globals are not.
	tab, err := s.page()
	if err != nil {
		return err
	}
	tab = tab.Context(ctx)
	desc, err := el.Context(ctx).Describe(0, false)
	if err != nil {
		return err
	}
	tree, err := proto.PageGetFrameTree{}.Call(tab)
	if err != nil {
		return err
	}
	if findFrame(tree.FrameTree, desc.FrameID) == nil {
		return errors.New("not an iframe")
	}
	world, err := proto.PageCreateIsolatedWorld{FrameID: desc.FrameID, WorldName: "oasm"}.Call(tab)
	if err != nil {
		return err
	}
	doc, err := proto.RuntimeEvaluate{Expression: "document.documentElement", ContextID: world.ExecutionContextID}.Call(tab)
	if err != nil {
		return err
	}
	if doc.ExceptionDetails != nil || doc.Result.ObjectID == "" {
		return errors.New("iframe has no document")
	}
	root, err := tab.Context(s.sessCtx).ElementFromObject(doc.Result)
	if err != nil {
		return err
	}
	f := root.Page()
	s.stateMu.Lock()
	s.frame = f
	s.obscuraFrame = obscuraFrameRef{page: f, owner: el.Context(s.sessCtx)}
	s.stateMu.Unlock()
	return nil
}

// frameHint follows "in frame <t>": how to target the frame's elements.
func (s *browserSession) frameHint() string {
	if s.onObscura() {
		return " (target its elements with CSS, xpath= or text=; snapshot is unsupported inside a frame here)"
	}
	return ` (run "snapshot" for its refs)`
}

// findFrame returns the iframe with id in tree, never the main frame.
func findFrame(tree *proto.PageFrameTree, id proto.PageFrameID) *proto.PageFrame {
	if tree == nil || id == "" {
		return nil
	}
	for _, c := range tree.ChildFrames {
		if c.Frame != nil && c.Frame.ID == id {
			return c.Frame
		}
		if f := findFrame(c, id); f != nil {
			return f
		}
	}
	return nil
}

// setOffline cuts the tab off the network, or restores it.
func (s *browserSession) setOffline(p *rod.Page, on bool) error {
	if !s.onObscura() {
		return proto.NetworkEmulateNetworkConditions{Offline: on, DownloadThroughput: -1, UploadThroughput: -1}.Call(p)
	}
	// No Network.emulateNetworkConditions: while offline every request of
	// the tab is intercepted and failed as a disconnected network fails it.
	s.stateMu.Lock()
	stop, offline := s.offline[p.TargetID]
	s.stateMu.Unlock()
	if !on {
		if !offline {
			return nil
		}
		stop()
		s.stateMu.Lock()
		delete(s.offline, p.TargetID)
		s.stateMu.Unlock()
		return proto.FetchDisable{}.Call(p)
	}
	if offline {
		return nil
	}
	lctx, cancel := context.WithCancel(s.sessCtx)
	tab := p.Context(lctx)
	// Listen before enabling, or a request paused in between would hang.
	go tab.EachEvent(func(e *proto.FetchRequestPaused) {
		_ = proto.FetchFailRequest{RequestID: e.RequestID, ErrorReason: proto.NetworkErrorReasonInternetDisconnected}.Call(tab)
	})()
	if err := (proto.FetchEnable{Patterns: []*proto.FetchRequestPattern{{URLPattern: "*"}}}).Call(p); err != nil {
		cancel()
		return err
	}
	s.stateMu.Lock()
	if s.offline == nil {
		s.offline = map[proto.TargetTargetID]context.CancelFunc{}
	}
	s.offline[p.TargetID] = cancel
	s.stateMu.Unlock()
	return nil
}

// logConsole records a console call. Obscura reports a page's uncaught
// errors only as console errors, so on Obscura those are errors too.
func (s *browserSession) logConsole(typ proto.RuntimeConsoleAPICalledType, text string) {
	s.console.add(fmt.Sprintf("[%s] %s", typ, text))
	if s.onObscura() && typ == proto.RuntimeConsoleAPICalledTypeError {
		s.errs.add(strings.TrimSpace(text))
	}
}
