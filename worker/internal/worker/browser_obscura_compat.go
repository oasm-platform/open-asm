package worker

// What agent browser commands do differently on the Obscura backend. Every
// workaround answers a gap measured on connector-obscura 0.2.9 (design spec,
// "Spike results"); a Chromium session never takes these paths.

import (
	"context"
	"errors"
	"fmt"
	"math"
	"slices"
	"strings"
	"time"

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
		// Anything else (a CSP that forbids compiling) decides nothing:
		// run it as an expression and let that run report errors.
		return !(e instanceof SyntaxError);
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
	return resolveBackendNodes(p, axNodesByRole(tree.Nodes, role, name)), nil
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
	if errors.Is(err, errNoLayout) && button == proto.InputMouseButtonLeft && count == 1 {
		return jsClick(ctx, el)
	}
	if err != nil {
		return err
	}
	if disabled, err := el.Context(ctx).Disabled(); err == nil && disabled {
		return errors.New("element is disabled")
	}
	// rod's mouse ignores ctx: a page that stops answering is ended by the
	// wedge backstop (runHandler), not the command's deadline.
	m := el.Page().Mouse
	if err := m.MoveTo(pt); err != nil {
		return err
	}
	return m.Click(button, count)
}

// jsClick clicks el from JS. Inside an iframe Obscura lays out no box for
// inline elements (links), so a mouse cannot reach them; an element that is
// disabled, detached or not visible is refused as it would be with a box.
func jsClick(ctx context.Context, el *rod.Element) error {
	el = el.Context(ctx)
	if disabled, err := el.Disabled(); err == nil && disabled {
		return errors.New("element is disabled")
	}
	res, err := el.Eval(jsClickJS)
	if err != nil {
		return err
	}
	if !res.Value.Bool() {
		return errNoBox
	}
	return nil
}

// jsClickJS uses checkVisibility (Obscura 0.2.9 has it); without it, a walk
// of display and opacity up the ancestors plus the element's visibility.
// getClientRects cannot tell: it is empty for every inline element in an
// Obscura iframe.
const jsClickJS = `function () {
	if (!this.isConnected) return false;
	let visible;
	if (typeof this.checkVisibility === 'function') {
		visible = this.checkVisibility({visibilityProperty: true, opacityProperty: true});
	} else {
		visible = getComputedStyle(this).visibility === 'visible';
		for (let e = this; e && visible; e = e.parentElement) {
			const cs = getComputedStyle(e);
			visible = cs.display !== 'none' && cs.opacity !== '0';
		}
	}
	if (!visible) return false;
	this.click();
	return true;
}`

func (s *browserSession) hover(ctx context.Context, el *rod.Element) error {
	if !s.onObscura() {
		return el.Hover()
	}
	pt, err := s.obscuraPoint(ctx, el, true)
	if err != nil {
		return err
	}
	return el.Page().Mouse.MoveTo(pt) // bounded by the wedge backstop, as in click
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
	m := src.Page().Mouse // bounded by the wedge backstop, as in click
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

// obscuraPoint returns the tab viewport point a click on el lands on, after
// scrolling it (and every iframe it is in) into view if scroll is set. rod's
// Interactable adds the scroll offset to the hit test's coordinates, which on
// Obscura misses a scrolled element. Inside (nested) iframes the point is the
// element's centre moved by each iframe's content-box origin, and must lie in
// the visible part of every iframe; at each level the hit test must find the
// iframe holding the next one, so an overlay over any of them is caught.
func (s *browserSession) obscuraPoint(ctx context.Context, el *rod.Element, scroll bool) (proto.Point, error) {
	el = el.Context(ctx)
	owners := s.obscuraFrameOwners()
	for i := range owners {
		owners[i] = owners[i].Context(ctx)
	}
	if scroll {
		for _, o := range append(owners, el) {
			if _, err := o.Eval(scrollIntoViewJS); err != nil {
				return proto.Point{}, err
			}
		}
	}
	boxes := make([]box, 0, len(owners))
	for _, o := range owners {
		res, err := o.Eval(`function () {
			const r = this.getBoundingClientRect(), cs = getComputedStyle(this);
			const pl = parseFloat(cs.paddingLeft) || 0, pt = parseFloat(cs.paddingTop) || 0;
			const pr = parseFloat(cs.paddingRight) || 0, pb = parseFloat(cs.paddingBottom) || 0;
			const transformed = Math.abs(r.width - this.offsetWidth) > 1 || Math.abs(r.height - this.offsetHeight) > 1 || (` + obscuraTransformedJS + `)(this);
			return [r.left + this.clientLeft + pl, r.top + this.clientTop + pt, this.clientWidth - pl - pr, this.clientHeight - pt - pb, transformed];
		}`)
		if err != nil {
			return proto.Point{}, err
		}
		v := res.Value
		if v.Get("4").Bool() {
			// A scaled, rotated or flipped iframe maps its content to the
			// tab in a way the offsets here do not model.
			return proto.Point{}, errObscuraUnsupported("inside a transformed iframe")
		}
		boxes = append(boxes, box{X: v.Get("0").Num(), Y: v.Get("1").Num(), W: v.Get("2").Num(), H: v.Get("3").Num()})
	}
	var quads []proto.DOMQuad
	if len(owners) == 0 {
		shape, err := el.Shape()
		if err != nil {
			return proto.Point{}, err
		}
		quads = shape.Quads
	} else {
		// Inside an iframe Obscura's content quads do not match its layout;
		// the element's own client rects do. An inline element (a link) has
		// none there, so its bounding rect stands in.
		res, err := el.Eval(`function () {
			const rs = [...this.getClientRects()], b = this.getBoundingClientRect();
			if (!rs.length && !b.width && !b.height) return null;
			if (!rs.length) rs.push(b);
			return rs.map(r => [r.left, r.top, r.right, r.top, r.right, r.bottom, r.left, r.bottom]);
		}`)
		if err != nil {
			return proto.Point{}, err
		}
		if res.Value.Nil() {
			return proto.Point{}, errNoLayout
		}
		for _, q := range res.Value.Arr() {
			var quad proto.DOMQuad
			for _, v := range q.Arr() {
				quad = append(quad, v.Num())
			}
			quads = append(quads, quad)
		}
	}
	// The viewport is the tab's: ask an element of the tab's document.
	inTab := el
	if len(owners) > 0 {
		inTab = owners[0]
	}
	vp, err := inTab.Eval(`function () { return [innerWidth, innerHeight] }`)
	if err != nil {
		return proto.Point{}, err
	}
	offset, clip := frameChain(boxes, vp.Value.Get("0").Num(), vp.Value.Get("1").Num())
	pt, ok := clickPoint(quads, offset, clip)
	if !ok {
		return proto.Point{}, errNoBox
	}
	// Each document's hit test, at the point in that document's coordinates:
	// owners[i] lives in the document whose origin is boxes[:i] summed.
	var docOrigin proto.Point
	for i, target := range append(owners, el) {
		if i > 0 {
			docOrigin.X += boxes[i-1].X
			docOrigin.Y += boxes[i-1].Y
		}
		hit, err := target.Eval(obscuraHitJS, pt.X-docOrigin.X, pt.Y-docOrigin.Y)
		if err != nil {
			return proto.Point{}, err
		}
		if covered := hit.Value.Str(); covered != "" {
			return proto.Point{}, fmt.Errorf("element is covered by <%s>", covered)
		}
	}
	return pt, nil
}

// obscuraTransformedJS reports whether iframe f, or an ancestor in its
// document, is transformed beyond a translation; each document's own owner
// covers that document. Obscura 0.2.9 reports transform (as matrix()),
// rotate, scale and perspective, but not zoom or offset-path (""), and its
// DOMMatrix ignores its argument, so the matrix string is parsed here. A
// matrix3d also needs identity projective terms (m14, m24, m34, m44). 0.2.9
// computes a transform holding perspective() as none and ignores it in
// layout, so such an iframe passes, and clicks in it map.
const obscuraTransformedJS = `(f) => {
	const set = (v) => v !== undefined && v !== '' && v !== 'none';
	for (let e = f; e; e = e.parentElement) {
		const cs = getComputedStyle(e);
		if (set(cs.transform)) {
			const m = /^matrix(3d)?\((.*)\)$/.exec(cs.transform);
			if (!m) return true;
			const v = m[2].split(',').map(Number);
			const [a, b, c, d] = m[1] ? [v[0], v[1], v[4], v[5]] : v;
			const off = (x, want) => !(Math.abs(x - want) < 1e-6);
			if (off(a, 1) || off(b, 0) || off(c, 0) || off(d, 1)) return true;
			// perspective() in the transform itself scales by depth.
			if (m[1] && (off(v[3], 0) || off(v[7], 0) || off(v[11], 0) || off(v[15], 1))) return true;
		}
		if (set(cs.rotate) || set(cs.scale) || set(cs.offsetPath)) return true;
		if (cs.zoom !== undefined && cs.zoom !== '' && cs.zoom !== '1' && cs.zoom !== 'normal') return true;
		if (e !== f && set(cs.perspective)) return true;
	}
	return false;
}`

var (
	errNoBox = errors.New("element has no visible box in the viewport (hidden or scrolled away?)")
	// errNoLayout: Obscura laid out no box at all (inside an iframe).
	errNoLayout = fmt.Errorf("%w", errNoBox)
)

// errObscuraUnsupported is a command Obscura cannot run in this state; the
// output names the command (runWithScreenshot).
type errObscuraUnsupported string

func (e errObscuraUnsupported) Error() string { return string(e) }

// obscuraHitJS names the element at (x, y) of el's document when it is
// neither el nor inside it.
const obscuraHitJS = `function (x, y) {
	const hit = document.elementFromPoint(x, y);
	if (!hit || hit === this || this.contains(hit)) return '';
	return hit.tagName.toLowerCase() + (hit.id ? '#' + hit.id : '');
}`

// box is a rectangle in viewport coordinates.
type box struct{ X, Y, W, H float64 }

func (b box) intersect(o box) box {
	x, y := math.Max(b.X, o.X), math.Max(b.Y, o.Y)
	return box{X: x, Y: y, W: math.Max(0, math.Min(b.X+b.W, o.X+o.W)-x), H: math.Max(0, math.Min(b.Y+b.H, o.Y+o.H)-y)}
}

// frameChain turns the content boxes of nested iframes, outermost first and
// each in its parent document's viewport, into the offset of the innermost
// document in a vw×vh tab and the part of the tab it is visible in.
func frameChain(frames []box, vw, vh float64) (proto.Point, box) {
	var off proto.Point
	clip := box{W: vw, H: vh}
	for _, f := range frames {
		clip = clip.intersect(box{X: off.X + f.X, Y: off.Y + f.Y, W: f.W, H: f.H})
		off.X += f.X
		off.Y += f.Y
	}
	return off, clip
}

// clickPoint is the centre of the first quad with an area whose centre,
// moved by offset, lies inside clip.
func clickPoint(quads []proto.DOMQuad, offset proto.Point, clip box) (proto.Point, bool) {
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
		if maxX-minX <= 0 || maxY-minY <= 0 || c.X < clip.X || c.Y < clip.Y || c.X >= clip.X+clip.W || c.Y >= clip.Y+clip.H {
			continue
		}
		return c, true
	}
	return proto.Point{}, false
}

// obscuraFrameRef is the iframe an Obscura session's commands are scoped to.
type obscuraFrameRef struct {
	page *rod.Page // what browserSession.frame was set to
	// owners are the iframe elements from the tab down to this frame, each
	// in its parent's document.
	owners  []*rod.Element
	targets []string // how each "frame <t>" named them
	world   proto.RuntimeExecutionContextID
}

// obscuraFrameOwners returns a copy of the iframe chain while the session is
// inside the frame it entered, else nil.
func (s *browserSession) obscuraFrameOwners() []*rod.Element {
	owners, _ := s.obscuraFrameChain()
	return owners
}

func (s *browserSession) obscuraFrameChain() ([]*rod.Element, []string) {
	s.stateMu.Lock()
	defer s.stateMu.Unlock()
	if s.frame == nil || s.frame != s.obscuraFrame.page {
		return nil, nil
	}
	return slices.Clone(s.obscuraFrame.owners), slices.Clone(s.obscuraFrame.targets)
}

// enterFrame scopes later commands to the iframe el, named target. The frame
// page outlives this command, so it is bound to the session's context.
func (s *browserSession) enterFrame(ctx context.Context, el *rod.Element, target string) error {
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
	// Entering an iframe from inside a frame nests: keep the chain.
	owners, targets := s.obscuraFrameChain()
	return s.enterObscuraFrame(ctx, append(owners, el.Context(s.sessCtx)), append(targets, target))
}

// enterObscuraFrame scopes the session to the iframe owners ends with. rod's
// Element.Frame dereferences DOM.describeNode's contentDocument, which
// Obscura leaves out. The frame is found in the frame tree and reached
// through Page.createIsolatedWorld, which on Obscura is the frame's own JS
// context (it sees the frame's globals).
func (s *browserSession) enterObscuraFrame(ctx context.Context, owners []*rod.Element, targets []string) error {
	el := owners[len(owners)-1]
	tab, err := s.activeTab()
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
	if world.ExecutionContextID == 0 { // context 0 would be the tab's
		return errors.New("iframe has no JS context")
	}
	doc, err := proto.RuntimeEvaluate{Expression: "document.documentElement", ContextID: world.ExecutionContextID}.Call(tab)
	if err != nil {
		return err
	}
	if doc.ExceptionDetails != nil || doc.Result.ObjectID == "" {
		return errors.New("iframe has no document")
	}
	// Bound to sessCtx, so not to this command's deadline; the wedge
	// backstop (runHandler) still ends a hung call.
	root, err := tab.Context(s.sessCtx).ElementFromObject(doc.Result)
	if err != nil {
		return err
	}
	f := root.Page()
	s.stateMu.Lock()
	s.frame = f
	s.obscuraFrame = obscuraFrameRef{page: f, owners: owners, targets: targets, world: world.ExecutionContextID}
	s.stateMu.Unlock()
	return nil
}

func (s *browserSession) activeTab() (*rod.Page, error) {
	s.stateMu.Lock()
	defer s.stateMu.Unlock()
	if s.active >= len(s.pages) {
		return nil, errors.New("no open tab; use \"tab new <url>\"")
	}
	return s.pages[s.active], nil
}

// frameFreeCommands never act inside the current frame.
var frameFreeCommands = map[string]bool{
	"open": true, "back": true, "forward": true, "reload": true, "close": true, "sessions": true,
	"url": true, "title": true, "tab": true, "dialog": true, "console": true,
	"errors": true, "requests": true, "cookies": true, "set": true, "mouse": true,
}

// frameFree reports whether a command never acts inside the current frame.
// "frame <t>" does: it resolves t in the current frame.
func frameFree(name string, args []string) bool {
	return frameFreeCommands[name] || (name == "frame" && len(args) > 0 && args[0] == "main")
}

// refreshFrame keeps an Obscura session inside its frame across the
// iframe's navigations. The frame's JS context dies with its document, and
// rod then falls back to the tab's main world for good (a frame page made by
// ElementFromObject has no iframe element to re-resolve through), so later
// commands would silently act on the tab. Before each command that acts in
// the frame, a dead context is re-resolved through the iframe elements; if
// one is gone, the session goes back to the main page and the command fails
// with how to enter the frame again from there.
func (s *browserSession) refreshFrame(ctx context.Context, name string, args []string) error {
	if !s.onObscura() || frameFree(name, args) {
		return nil
	}
	s.stateMu.Lock()
	ref := s.obscuraFrame
	current := s.frame != nil && s.frame == ref.page
	s.stateMu.Unlock()
	if !current {
		return nil
	}
	tab, err := s.activeTab()
	if err != nil {
		return err
	}
	// A plain CDP call: rod's Evaluate would retry in another context.
	if r, err := (proto.RuntimeEvaluate{Expression: "1", ContextID: ref.world, ReturnByValue: true}).Call(tab.Context(ctx)); err == nil && r.ExceptionDetails == nil {
		return nil
	}
	for _, owner := range ref.owners {
		// A plain CDP call again: an inner iframe element dies with its
		// document when an outer frame navigates.
		conn, err := proto.RuntimeCallFunctionOn{ObjectID: owner.Object.ObjectID, FunctionDeclaration: `function () { return this.isConnected }`, ReturnByValue: true}.Call(tab.Context(ctx))
		if err != nil || conn.ExceptionDetails != nil || !conn.Result.Value.Bool() {
			s.leaveObscuraFrame(ref.page)
			return frameGone(ref.targets)
		}
	}
	// The iframe is still there; a navigation it started may not have
	// reached the frame tree yet, so re-entering is retried for a while.
	deadline := time.Now().Add(frameReentryWindow)
	for {
		err := s.enterObscuraFrame(ctx, ref.owners, ref.targets)
		if err == nil {
			return nil
		}
		if time.Now().After(deadline) || ctx.Err() != nil {
			s.leaveObscuraFrame(ref.page)
			return fmt.Errorf("%w (%w)", frameGone(ref.targets), err)
		}
		select {
		case <-ctx.Done():
		case <-time.After(100 * time.Millisecond):
		}
	}
}

const frameReentryWindow = 3 * time.Second

// quoteArg quotes s so tokenize reads it back as one argument, and nothing
// in it as a command separator.
func quoteArg(s string) string {
	if s != "" && !strings.ContainsAny(s, " \t\n'\"\\;&|") {
		return s
	}
	return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'"
}

// leaveObscuraFrame puts the session back on the main page, unless it has
// left frame f already.
func (s *browserSession) leaveObscuraFrame(f *rod.Page) {
	s.stateMu.Lock()
	defer s.stateMu.Unlock()
	if s.frame == f {
		s.frame = nil
	}
	if s.obscuraFrame.page == f {
		s.obscuraFrame = obscuraFrameRef{}
	}
}

// frameGone tells the agent how to get back into the frame it was in, from
// the main page. Inside the "..." each step is quoted for tokenize, so it
// runs as written.
func frameGone(targets []string) error {
	steps := make([]string, len(targets))
	for i, t := range targets {
		steps[i] = `"frame ` + quoteArg(t) + `"`
	}
	return fmt.Errorf("the frame navigated or was removed; back on the main page — enter it again with %s", strings.Join(steps, " then "))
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

// stopOfflineLocked ends tab id's offline interception; the tab closed.
// Caller holds stateMu.
func (s *browserSession) stopOfflineLocked(id proto.TargetTargetID) {
	if stop, ok := s.offline[id]; ok {
		stop()
		delete(s.offline, id)
	}
}

// logConsole records a console call. Obscura reports a page's uncaught
// errors only as console errors, so on Obscura those are errors too.
func (s *browserSession) logConsole(typ proto.RuntimeConsoleAPICalledType, text string) {
	s.console.add(fmt.Sprintf("[%s] %s", typ, text))
	if s.onObscura() && typ == proto.RuntimeConsoleAPICalledTypeError {
		s.errs.add(strings.TrimSpace(text))
	}
}
