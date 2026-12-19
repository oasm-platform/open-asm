package worker

import (
	"fmt"
	"strings"
	"testing"
)

// batteryStep is one browser command and what its output must contain. fail
// marks a step whose exit code 1 is the expected outcome (an unsupported
// command, or a request made while offline).
type batteryStep struct {
	cmd, want string
	fail      bool
}

func unsupportedOnObscura(cmd string) batteryStep {
	return batteryStep{cmd: cmd, want: obscuraUnsupportedPrefix + cmd, fail: true}
}

// obscuraBattery runs every command in browserUsage against the
// testdata/browser_site fixture served at base (ending in "/"), in a session
// already open. host is base's host.
func obscuraBattery(base, host string) []batteryStep {
	return []batteryStep{
		{cmd: "open " + base + "index.html", want: "Fixture Home"},
		{cmd: "sessions", want: "browser session(s) open"},
		{cmd: "title", want: "Fixture Home"},
		{cmd: "url", want: "/index.html"},
		{cmd: "get title", want: "Fixture Home"},
		{cmd: "get url", want: "/index.html"},
		{cmd: "snapshot", want: `button "Click me"`},
		{cmd: "snapshot -d 2", want: "link"},
		{cmd: "snapshot -s form", want: `textbox "Name"`},
		{cmd: "snapshot -i", want: `button "Click me" [ref=e6]`},
		{cmd: "click @e6", want: "clicked @e6"},
		{cmd: "get text #out", want: "clicked:1"},
		{cmd: "click #btn --double", want: "clicked #btn"},
		{cmd: "dblclick #btn", want: "double-clicked #btn"},
		{cmd: "click #btn --right", want: "clicked #btn"},
		{cmd: "get text #rc", want: "1"},
		{cmd: `click "xpath=//button[@id='btn']"`, want: "clicked xpath="},
		{cmd: "click 'text=Click me'", want: "clicked text=Click me"},
		{cmd: "get text #out", want: "clicked:"},
		{cmd: "hover #btn", want: "hovered #btn"},
		{cmd: "focus #name", want: "focused #name"},
		{cmd: "fill #name alice", want: "filled #name"},
		{cmd: "get value #name", want: "alice"},
		{cmd: "type #name ' bob'", want: "typed #name"},
		{cmd: "get value #name", want: "alice bob"},
		{cmd: "press End", want: "pressed End"},
		{cmd: "press Backspace", want: "pressed Backspace"},
		{cmd: "get value #name", want: "alice bo"},
		{cmd: "press Control+a", want: "pressed Control+a"},
		{cmd: "select #sel g", want: "selected g in #sel"},
		{cmd: "get value #sel", want: "g"},
		{cmd: "check #cb", want: "checked #cb"},
		{cmd: "is checked #cb", want: "true"},
		{cmd: "uncheck #cb", want: "unchecked #cb"},
		{cmd: "is checked #cb", want: "false"},
		{cmd: "is visible #btn", want: "true"},
		{cmd: "is enabled #btn", want: "true"},
		{cmd: "get html #out", want: `<div id="out">`},
		{cmd: "get attr #name placeholder", want: "your name"},
		{cmd: "get count button", want: "8"},
		{cmd: "get box #btn", want: "x="},
		{cmd: "get text", want: "Fixture page"},
		{cmd: "get html", want: "<iframe"},
		{cmd: "find role button --name 'Click me' click", want: `clicked role "button"`},
		{cmd: "find role link", want: `"Go to page 2"`},
		{cmd: "find text 'Click me'", want: `button "Click me"`},
		{cmd: "find label Name fill zed", want: `filled label "Name"`},
		{cmd: "get value #name", want: "zed"},
		{cmd: "find placeholder 'your name'", want: "input"},
		{cmd: "find alt 'fixture logo'", want: "img"},
		{cmd: "find title 'the clicker'", want: `button "Click me"`},
		{cmd: "find testid clicker click", want: `clicked testid "clicker"`},
		{cmd: "click #under", want: "covered by <div#cover>", fail: true},
		{cmd: "scroll down 300", want: "scrolled down"},
		{cmd: "scroll up 300", want: "scrolled up"},
		{cmd: "scrollintoview #far", want: "scrolled to #far"},
		{cmd: "click #far", want: "clicked #far"},
		{cmd: "get text #far", want: "far clicked"},
		{cmd: "scroll up 5000", want: "scrolled up"},
		{cmd: "drag #src #dst", want: "dragged #src to #dst"},
		{cmd: "get text #out", want: "dropped"},
		{cmd: "mouse move 10 10", want: "mouse moved"},
		{cmd: "mouse down", want: "mouse down"},
		{cmd: "mouse up", want: "mouse up"},
		{cmd: "mouse down right", want: "mouse down"},
		{cmd: "mouse up right", want: "mouse up"},
		{cmd: "mouse wheel 100", want: "mouse wheel"},
		{cmd: "wait #out", want: "visible #out"},
		{cmd: "wait 100", want: "waited 100ms"},
		{cmd: "wait --text dropped", want: "condition met"},
		{cmd: "wait --url index", want: "condition met"},
		{cmd: "wait --load", want: "loaded"},
		{cmd: "wait --load idle", want: "network idle"},
		{cmd: `wait --fn 'document.readyState === "complete"'`, want: "condition met"},
		{cmd: "wait text=dropped", want: "visible text=dropped"},
		{cmd: `wait "xpath=//div[@id='out']"`, want: "visible xpath="},
		{cmd: "eval document.title", want: "Fixture Home"},
		{cmd: "eval 'const x = 2; return x * 3'", want: "6"},
		{cmd: "eval 'await Promise.resolve(7)'", want: "7"},
		{cmd: "eval '[innerWidth, innerHeight]'", want: "1920"},
		{cmd: "eval 'JSON.parse(\"{\")'", want: "SyntaxError", fail: true},

		{cmd: "frame #fr", want: "in frame #fr"},
		{cmd: "get text #ip", want: "inner text"},
		{cmd: "get text", want: "inner text"},
		{cmd: "click #ib", want: "clicked #ib"},
		{cmd: "get text #ib", want: "inner clicked"},
		{cmd: "hover #ib", want: "hovered #ib"},
		{cmd: "focus #ii", want: "focused #ii"},
		{cmd: "fill #ii hello", want: "filled #ii"},
		{cmd: "type #ii ' world'", want: "typed #ii"},
		{cmd: "get value #ii", want: "hello world"},
		{cmd: "press Enter", want: "pressed Enter"},
		{cmd: "is visible #ib", want: "true"},
		{cmd: "find text 'inner text'", want: `p "inner text"`},
		{cmd: "find label 'inner input' fill x", want: `filled label "inner input"`},
		{cmd: "get value #ii", want: "x"},
		{cmd: "eval document.title", want: "Inner"},
		{cmd: "wait #ip", want: "visible #ip"},
		{cmd: "snapshot", want: obscuraUnsupportedPrefix + "snapshot inside a frame", fail: true},
		{cmd: "find role button", want: obscuraUnsupportedPrefix + "find role inside a frame", fail: true},
		// The iframe navigates: later commands follow it into the new document.
		{cmd: "click #next", want: "clicked #next"},
		{cmd: "wait 1000", want: "waited"},
		{cmd: "get text #ip", want: "second frame"},
		{cmd: "eval document.title", want: "Inner Two"},
		{cmd: "click #ip", want: "clicked #ip"},
		// The tab removes the iframe (#rmfr is fixed at the top right).
		{cmd: "mouse move 1900 15", want: "mouse moved"},
		{cmd: "mouse down", want: "mouse down"},
		{cmd: "mouse up", want: "mouse up"},
		{cmd: "get text #ip", want: `the frame navigated or was removed; back on the main page — enter it again with "frame #fr"`, fail: true},
		// Back on the main page: following the advice works as is.
		{cmd: "get text #out", want: "dropped"},
		{cmd: "frame #fr", want: "in frame #fr"},
		{cmd: "get text #ip", want: "inner text"},
		{cmd: "frame main", want: "in main frame"},

		unsupportedOnObscura("dialog status"),
		unsupportedOnObscura("dialog accept"),
		unsupportedOnObscura("dialog dismiss"),
		// Obscura answers a dialog itself; the page goes on.
		{cmd: "click #dlg", want: "clicked #dlg"},
		{cmd: "get text #out", want: "confirm="},
		// Popups never open on Obscura (window.open returns null).
		{cmd: "click #popup", want: "clicked #popup"},
		{cmd: "get text #out", want: "popup:null"},
		{cmd: "click #err", want: "clicked #err"},
		{cmd: "errors", want: "fixture boom"},
		{cmd: "errors --clear", want: "cleared"},
		{cmd: "console", want: "[log] page loaded"},
		{cmd: "console --filter error", want: "fixture console error"},
		{cmd: "console --clear", want: "cleared"},

		{cmd: "cookies set k v", want: "cookie k set"},
		{cmd: "cookies", want: "k=v"},
		{cmd: "cookies set k2 v2 --domain " + host + " --path /", want: "cookie k2 set"},
		{cmd: "cookies", want: "k2=v2"},
		{cmd: "cookies clear", want: "cookies cleared"},
		{cmd: "cookies", want: "no cookies"},
		{cmd: "storage local set k v", want: "localStorage k set"},
		{cmd: "storage local get k", want: "v"},
		{cmd: "storage local", want: `{"k":"v"}`},
		{cmd: "storage local clear", want: "localStorage cleared"},
		{cmd: "storage session set s1 v2", want: "sessionStorage s1 set"},
		{cmd: "storage session get s1", want: "v2"},
		{cmd: "storage session clear", want: "sessionStorage cleared"},
		{cmd: "requests", want: "GET " + base + "index.html"},
		{cmd: "requests --filter frame", want: "frame.html"},
		{cmd: "requests --clear", want: "cleared"},

		{cmd: `set headers '{"X-A":"1"}'`, want: "extra headers set"},
		{cmd: "set credentials u p", want: "basic auth set"},
		{cmd: "set viewport 800 600", want: "viewport 800x600"},
		{cmd: "eval innerWidth", want: "800"},
		{cmd: "set viewport 1920 1080", want: "viewport 1920x1080"},
		// Obscura sends the agent in requests but keeps navigator.userAgent.
		{cmd: "set useragent fixture-ua", want: "user agent set"},
		{cmd: "set media dark", want: "prefers-color-scheme: dark"},
		{cmd: `eval 'matchMedia("(prefers-color-scheme: dark)").matches'`, want: "true"},
		{cmd: "set geo 1 2", want: "geolocation 1,2"},
		{cmd: "set offline on", want: "offline on"},
		{cmd: "open " + base + "page2.html", want: "ERR_INTERNET_DISCONNECTED", fail: true},
		{cmd: "set offline off", want: "offline off"},
		{cmd: "open " + base + "page2.html", want: "Page Two"},
		{cmd: "back", want: "Fixture Home"},
		{cmd: "forward", want: "Page Two"},
		{cmd: "reload", want: "Page Two"},

		{cmd: "tab new", want: "opened tab 1"},
		{cmd: "tab new " + base + "index.html", want: "Fixture Home"},
		{cmd: "tab list", want: "* 2 Fixture Home"},
		{cmd: "tab 0", want: "tab 0: Page Two"},
		{cmd: "tab close 2", want: "closed tab 2"},
		{cmd: "tab close", want: "closed tab 0"},
		{cmd: "tab list", want: "* 0"},

		// Nested frames: the click lands in the inner document only.
		{cmd: "open " + base + "nested.html", want: "Nested Top"},
		{cmd: "frame #outer", want: "in frame #outer"},
		{cmd: "frame #inner", want: "in frame #inner"},
		{cmd: "click #nb", want: "clicked #nb"},
		{cmd: "get text #ic", want: "1"},
		{cmd: "hover #nb", want: "hovered #nb"},
		{cmd: "click #nl", want: "clicked #nl"},
		{cmd: "get text #ic", want: "link"},
		{cmd: "click #hl", want: "no visible box", fail: true},
		{cmd: "click #vl", want: "no visible box", fail: true},
		{cmd: "click #ol", want: "no visible box", fail: true},
		// Laid out, but left of the iframe: an error, not a JS click.
		{cmd: "click #off", want: "no visible box", fail: true},
		{cmd: "get text #ic", want: "link"},
		{cmd: "frame main", want: "in main frame"},
		{cmd: "frame #outer", want: "in frame #outer"},
		{cmd: "get text #oc", want: "0"},
		{cmd: "frame main", want: "in main frame"},
		{cmd: "get text #tc", want: "0"},
		// The clicks above scrolled the tab down to the outer iframe.
		{cmd: "eval 'scrollY > 1000'", want: "true"},
		// A scaled iframe: offsets in it cannot be mapped to the tab.
		{cmd: "frame #tf", want: "in frame #tf"},
		{cmd: "click #nb", want: obscuraUnsupportedPrefix + "click inside a transformed iframe", fail: true},
		{cmd: "hover #nb", want: obscuraUnsupportedPrefix + "hover inside a transformed iframe", fail: true},
		{cmd: "frame main", want: "in main frame"},
		// An overlay over the outer iframe covers the inner button.
		{cmd: "click #showovl", want: "clicked #showovl"},
		{cmd: "frame #outer", want: "in frame #outer"},
		{cmd: "frame #inner", want: "in frame #inner"},
		{cmd: "click #nb", want: "element is covered by <div#ovl>", fail: true},
		// The tab replaces the outer iframe: the whole chain is re-entered.
		{cmd: "mouse move 1900 15", want: "mouse moved"},
		{cmd: "mouse down", want: "mouse down"},
		{cmd: "mouse up", want: "mouse up"},
		{cmd: "get text #ic", want: `the frame navigated or was removed; back on the main page — enter it again with "frame #outer" then "frame #inner"`, fail: true},
		{cmd: "frame #outer", want: "in frame #outer"},
		{cmd: "frame #inner", want: "in frame #inner"},
		{cmd: "get text #ic", want: "0"},
		{cmd: "frame main", want: "in main frame"},

		// Transforms that keep the iframe's size are caught from computed style.
		{cmd: "open " + base + "transforms.html", want: "Transforms"},
		{cmd: "frame #r180", want: "in frame #r180"},
		{cmd: "click #nb", want: obscuraUnsupportedPrefix + "click inside a transformed iframe", fail: true},
		{cmd: "frame main", want: "in main frame"},
		{cmd: "frame #flip", want: "in frame #flip"},
		{cmd: "click #nb", want: obscuraUnsupportedPrefix + "click inside a transformed iframe", fail: true},
		{cmd: "frame main", want: "in main frame"},
		{cmd: "frame #r90", want: "in frame #r90"},
		{cmd: "click #nb", want: obscuraUnsupportedPrefix + "click inside a transformed iframe", fail: true},
		{cmd: "frame main", want: "in main frame"},
		{cmd: "frame #rprop", want: "in frame #rprop"},
		{cmd: "click #nb", want: obscuraUnsupportedPrefix + "click inside a transformed iframe", fail: true},
		{cmd: "frame main", want: "in main frame"},
		{cmd: "frame #persp", want: "in frame #persp"},
		{cmd: "click #nb", want: obscuraUnsupportedPrefix + "click inside a transformed iframe", fail: true},
		{cmd: "frame main", want: "in main frame"},
		// Obscura 0.2.9 computes a transform holding perspective() as none and
		// lays the iframe out untransformed, so the click maps (the matrix3d
		// check is for a computed matrix3d; see TestObscuraTransformedJS).
		{cmd: "frame #p3d", want: "in frame #p3d"},
		{cmd: "click #nb", want: "clicked #nb"},
		{cmd: "get text #ic", want: "1"},
		{cmd: "frame main", want: "in main frame"},
		// translateZ(0) only promotes a layer: clicks still map.
		{cmd: "frame #tz", want: "in frame #tz"},
		{cmd: "click #nb", want: "clicked #nb"},
		{cmd: "get text #ic", want: "1"},
		{cmd: "frame main", want: "in main frame"},

		// Obscura does not enforce CSP; eval must work on such a page either way.
		{cmd: "open " + base + "csp.html", want: "CSP page"},
		{cmd: "eval document.title", want: "CSP page"},
		{cmd: "eval 'const x = 5; return x'", want: "5"},
	}
}

// runBattery runs the steps in session id and returns one table row per step.
func runBattery(t *testing.T, run func(line string) browserResult, id string, steps []batteryStep) []string {
	t.Helper()
	rows := make([]string, 0, len(steps))
	for _, st := range steps {
		r := run("-s " + id + " " + st.cmd)
		ok := r.failed == st.fail && strings.Contains(r.out, st.want)
		verdict := "pass"
		if !ok {
			verdict = "FAIL"
			t.Errorf("%s: failed=%t (want %t), want %q in:\n%s", st.cmd, r.failed, st.fail, st.want, r.out)
		}
		rows = append(rows, fmt.Sprintf("| `%s` | %s | %s |", strings.ReplaceAll(st.cmd, "|", `\|`), map[bool]string{true: "exit 1", false: "ok"}[r.failed], verdict))
	}
	return rows
}
