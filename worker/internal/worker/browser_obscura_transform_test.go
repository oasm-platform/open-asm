package worker

import (
	"testing"

	"github.com/go-rod/rod/lib/proto"
)

// obscuraTransformedJS runs on Obscura, but its logic is plain JS over
// computed style, so Chromium checks it here. data-zoom stands in for a
// computed zoom, which Obscura 0.2.9 does not report and Chromium never
// reports as "normal".
func TestObscuraTransformedJS(t *testing.T) {
	b, l, err := launchBrowser(NewTuiLogger(nil, "test"))
	if err != nil {
		t.Skipf("chromium unavailable: %v", err)
	}
	t.Cleanup(func() { _ = b.Close(); l.Kill(); l.Cleanup() })
	page, err := b.Page(proto.TargetCreateTarget{URL: "about:blank"})
	if err != nil {
		t.Fatal(err)
	}

	for _, tc := range []struct {
		name, html string
		want       bool
	}{
		{"plain", `<iframe id="f"></iframe>`, false},
		{"translate", `<iframe id="f" style="transform:translate(10px,20px)"></iframe>`, false},
		{"translateZ(0)", `<iframe id="f" style="transform:translateZ(0)"></iframe>`, false},
		{"translate3d", `<iframe id="f" style="transform:translate3d(10px,0,50px)"></iframe>`, false},
		{"own perspective", `<iframe id="f" style="transform:perspective(500px) translateZ(100px)"></iframe>`, true},
		{"rotate", `<iframe id="f" style="transform:rotate(180deg)"></iframe>`, true},
		{"rotateX", `<iframe id="f" style="transform:rotateX(45deg)"></iframe>`, true},
		{"ancestor perspective", `<div style="perspective:500px"><iframe id="f"></iframe></div>`, true},
		{"zoom 1", `<iframe id="f" data-zoom="1"></iframe>`, false},
		{"zoom normal", `<iframe id="f" data-zoom="normal"></iframe>`, false},
		{"zoom 2", `<iframe id="f" data-zoom="2"></iframe>`, true},
		{"ancestor zoom normal", `<div data-zoom="normal"><iframe id="f"></iframe></div>`, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			res, err := page.Eval(`(html) => {
				document.body.innerHTML = html;
				const getComputedStyle = (e) => {
					const cs = window.getComputedStyle(e);
					return {transform: cs.transform, rotate: cs.rotate, scale: cs.scale, offsetPath: cs.offsetPath,
						perspective: cs.perspective, zoom: e.dataset.zoom || cs.zoom};
				};
				return (`+obscuraTransformedJS+`)(document.getElementById('f'));
			}`, tc.html)
			if err != nil {
				t.Fatal(err)
			}
			if got := res.Value.Bool(); got != tc.want {
				t.Fatalf("transformed = %t, want %t", got, tc.want)
			}
		})
	}
}
