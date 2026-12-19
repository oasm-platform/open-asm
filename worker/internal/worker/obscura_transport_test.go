package worker

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"image"
	_ "image/jpeg"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/go-rod/rod"
	"github.com/go-rod/rod/lib/cdp"
	"github.com/go-rod/rod/lib/proto"
	"github.com/ysmood/gson"
)

// fakeObscura is a CDP server that answers rod's connect handshake and hands
// every other request to reply. reply returns the raw frame to send back, or
// "" to send nothing.
type fakeObscura struct {
	*httptest.Server
	auth chan string
	host chan string
}

type fakeReq struct {
	ID     int    `json:"id"`
	Method string `json:"method"`
}

func newFakeObscura(t *testing.T, reply func(ctx context.Context, c *websocket.Conn, req fakeReq) string) *fakeObscura {
	t.Helper()
	f := &fakeObscura{auth: make(chan string, 1), host: make(chan string, 1)}
	f.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		f.auth <- r.Header.Get("Authorization")
		f.host <- r.Host
		c, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		defer c.CloseNow()
		ctx := context.Background()
		for {
			_, data, err := c.Read(ctx)
			if err != nil {
				return
			}
			var req fakeReq
			if err := json.Unmarshal(data, &req); err != nil {
				return
			}
			out := `{"id":` + itoa(req.ID) + `,"result":{}}`
			if req.Method != "Target.setDiscoverTargets" {
				out = reply(ctx, c, req)
			}
			if out == "" {
				continue
			}
			if err := c.Write(ctx, websocket.MessageText, []byte(out)); err != nil {
				return
			}
		}
	}))
	t.Cleanup(f.Close)
	return f
}

func (f *fakeObscura) wsURL() string {
	return "ws" + strings.TrimPrefix(f.URL, "http") + "/devtools/browser"
}

func itoa(i int) string {
	b, _ := json.Marshal(i)
	return string(b)
}

func dialFake(t *testing.T, f *fakeObscura) *rod.Browser {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	b, _, err := dialObscura(ctx, f.wsURL(), "tok-123", nil)
	if err != nil {
		t.Fatalf("dialObscura: %v", err)
	}
	return b
}

func callCtx(t *testing.T) context.Context {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	t.Cleanup(cancel)
	return ctx
}

// A close frame from Obscura (crash, `browser close`, OOM) used to reach rod's
// JSON parser and panic in rod's goroutine, killing the worker. Reaching the
// end of this test means the process survived.
func TestObscuraTransport_CloseFrameIsEOF(t *testing.T) {
	f := newFakeObscura(t, func(_ context.Context, c *websocket.Conn, _ fakeReq) string {
		_ = c.Close(websocket.StatusGoingAway, "bye")
		return ""
	})
	b := dialFake(t, f)

	_, err := b.Call(callCtx(t), "", "Browser.getVersion", nil)
	if !errors.Is(err, io.EOF) {
		t.Fatalf("call after close frame: err = %v, want io.EOF", err)
	}
	// The socket is gone, so later calls must fail at once instead of waiting
	// for a reply that never comes.
	_, err = proto.BrowserGetVersion{}.Call(b.Context(callCtx(t)))
	if err == nil || errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("call after EOF: err = %v, want an immediate error", err)
	}
}

func TestObscuraTransport_NonJSONIsEOF(t *testing.T) {
	for name, frame := range map[string]struct {
		typ  websocket.MessageType
		data string
	}{
		"text":              {websocket.MessageText, "not json"},
		"binary":            {websocket.MessageBinary, `{"id":2,"result":{}}`},
		"number":            {websocket.MessageText, `123`},
		"string":            {websocket.MessageText, `"x"`},
		"array":             {websocket.MessageText, `[1]`},
		"bool":              {websocket.MessageText, `true`},
		"null":              {websocket.MessageText, `null`},
		"string id":         {websocket.MessageText, `{"id":"7"}`},
		"float id":          {websocket.MessageText, `{"id":1.5,"result":{}}`},
		"string error":      {websocket.MessageText, `{"id":1,"error":"boom"}`},
		"error code string": {websocket.MessageText, `{"id":1,"error":{"code":"x","message":"m"}}`},
		"error data object": {websocket.MessageText, `{"id":1,"error":{"code":1,"message":"m","data":{}}}`},
		"number method":     {websocket.MessageText, `{"method":5}`},
		"number session":    {websocket.MessageText, `{"method":"Page.loadEventFired","sessionId":5}`},
	} {
		t.Run(name, func(t *testing.T) {
			f := newFakeObscura(t, func(ctx context.Context, c *websocket.Conn, _ fakeReq) string {
				_ = c.Write(ctx, frame.typ, []byte(frame.data))
				return ""
			})
			b := dialFake(t, f)
			_, err := b.Call(callCtx(t), "", "Browser.getVersion", nil)
			if !errors.Is(err, io.EOF) {
				t.Fatalf("err = %v, want io.EOF", err)
			}
		})
	}
}

func TestObscuraTransport_RewritesObjectNotFound(t *testing.T) {
	f := newFakeObscura(t, func(_ context.Context, _ *websocket.Conn, req fakeReq) string {
		return `{"id":` + itoa(req.ID) + `,"error":{"code":-32601,"message":"Could not find object with given id"}}`
	})
	b := dialFake(t, f)

	_, err := b.Call(callCtx(t), "", "Runtime.callFunctionOn", nil)
	var cerr *cdp.Error
	if !errors.As(err, &cerr) {
		t.Fatalf("err = %v, want *cdp.Error", err)
	}
	// rod re-resolves the execution context only on Chrome's error.
	if !errors.Is(err, cdp.ErrCtxNotFound) {
		t.Fatalf("err = %+v, want cdp.ErrCtxNotFound", cerr)
	}
}

// Other -32601 errors (a method Obscura lacks) stay as they are.
func TestObscuraTransport_KeepsOtherMethodNotFound(t *testing.T) {
	f := newFakeObscura(t, func(_ context.Context, _ *websocket.Conn, req fakeReq) string {
		return `{"id":` + itoa(req.ID) + `,"error":{"code":-32601,"message":"'Runtime.compileScript' wasn't found"}}`
	})
	b := dialFake(t, f)

	_, err := b.Call(callCtx(t), "", "Runtime.compileScript", nil)
	var cerr *cdp.Error
	if !errors.As(err, &cerr) || cerr.Code != -32601 {
		t.Fatalf("err = %v, want the original -32601", err)
	}
}

func TestObscuraTransport_NodeListSubtype(t *testing.T) {
	f := newFakeObscura(t, func(_ context.Context, _ *websocket.Conn, req fakeReq) string {
		return `{"id":` + itoa(req.ID) + `,"result":{"result":{"type":"object","className":"NodeList","description":"NodeList(2)","objectId":"7"}}}`
	})
	b := dialFake(t, f)

	res, err := proto.RuntimeEvaluate{Expression: "document.querySelectorAll('a')"}.Call(b.Context(callCtx(t)))
	if err != nil {
		t.Fatal(err)
	}
	if res.Result.Subtype != proto.RuntimeRemoteObjectSubtypeArray {
		t.Fatalf("subtype = %q, want array", res.Result.Subtype)
	}
	if res.Result.ObjectID != "7" || res.Result.ClassName != "NodeList" {
		t.Fatalf("remote object changed: %+v", res.Result)
	}
}

const layoutMetricsReply = `"result":{` +
	`"layoutViewport":{"pageX":0.0,"pageY":12.0,"clientWidth":1920.0,"clientHeight":1080.0},` +
	`"visualViewport":{"offsetX":0.0,"offsetY":0.0,"pageX":0.0,"pageY":12.0,"clientWidth":1920.0,"clientHeight":1080.0,"scale":1.5,"zoom":1.0},` +
	`"contentSize":{"x":0.0,"y":0.0,"width":1920.0,"height":3000.5},` +
	`"cssLayoutViewport":{"pageX":0.0,"pageY":12.0,"clientWidth":1920.0,"clientHeight":1080.0},` +
	`"cssVisualViewport":{"offsetX":0.0,"offsetY":0.0,"pageX":0.0,"pageY":12.0,"clientWidth":1920.0,"clientHeight":1080.0,"scale":1.5,"zoom":1.0},` +
	`"cssContentSize":{"x":0.0,"y":0.0,"width":1920.0,"height":3000.5}}`

func TestObscuraTransport_LayoutMetricsInts(t *testing.T) {
	f := newFakeObscura(t, func(_ context.Context, _ *websocket.Conn, req fakeReq) string {
		return `{"id":` + itoa(req.ID) + `,` + layoutMetricsReply + `}`
	})
	b := dialFake(t, f)

	m, err := proto.PageGetLayoutMetrics{}.Call(b.Context(callCtx(t)))
	if err != nil {
		t.Fatalf("getLayoutMetrics: %v", err)
	}
	if m.CSSLayoutViewport.ClientWidth != 1920 || m.CSSLayoutViewport.PageY != 12 {
		t.Fatalf("cssLayoutViewport = %+v", m.CSSLayoutViewport)
	}
	if m.CSSVisualViewport.Scale != 1.5 || m.CSSContentSize.Height != 3000.5 {
		t.Fatalf("fractional values changed: visual %+v content %+v", m.CSSVisualViewport, m.CSSContentSize)
	}

	// Only Page.getLayoutMetrics replies are touched.
	raw, err := b.Call(callCtx(t), "", "Runtime.evaluate", nil)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(raw), `"clientWidth":1920.0`) {
		t.Fatalf("non-layout reply rewritten: %s", raw)
	}
}

func TestObscuraTransport_SendsBearer(t *testing.T) {
	f := newFakeObscura(t, func(_ context.Context, _ *websocket.Conn, req fakeReq) string {
		return `{"id":` + itoa(req.ID) + `,"result":{}}`
	})
	// Go sends "obscura.test" for a port-less URL; Obscura needs the port.
	var dialed string
	dial := func(ctx context.Context, network, addr string) (net.Conn, error) {
		dialed = addr
		return (&net.Dialer{}).DialContext(ctx, network, f.Listener.Addr().String())
	}
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	if _, _, err := dialObscura(ctx, "ws://obscura.test/devtools/browser", "tok-123", dial); err != nil {
		t.Fatalf("dial: %v", err)
	}

	if got := <-f.auth; got != "Bearer tok-123" {
		t.Fatalf("Authorization = %q", got)
	}
	if got := <-f.host; got != "obscura.test:80" {
		t.Fatalf("Host = %q, want obscura.test:80", got)
	}
	if dialed != "obscura.test:80" {
		t.Fatalf("dialed %q, want obscura.test:80", dialed)
	}
}

func TestObscuraTransport_RejectedTokenFailsDial(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusUnauthorized)
	}))
	t.Cleanup(srv.Close)

	_, _, err := dialObscura(callCtx(t), "ws"+strings.TrimPrefix(srv.URL, "http"), "secret-token-value", nil)
	if err == nil {
		t.Fatal("dial with a rejected token succeeded")
	}
	if strings.Contains(err.Error(), "secret-token-value") {
		t.Fatalf("error leaks the token: %v", err)
	}
}

func TestObscuraTransport_CancelClosesSocket(t *testing.T) {
	f := newFakeObscura(t, func(_ context.Context, _ *websocket.Conn, req fakeReq) string {
		return `{"id":` + itoa(req.ID) + `,"result":{}}`
	})
	ctx, cancel := context.WithCancel(context.Background())
	b, _, err := dialObscura(ctx, f.wsURL(), "tok", nil)
	if err != nil {
		t.Fatal(err)
	}
	cancel()

	deadline := time.Now().Add(5 * time.Second)
	for {
		_, err = b.Call(callCtx(t), "", "Browser.getVersion", nil)
		if err != nil {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("calls still succeed after ctx was cancelled")
		}
		time.Sleep(10 * time.Millisecond)
	}
	if errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("call hung after cancel: %v", err)
	}
}

func TestObscuraHostPort(t *testing.T) {
	for in, want := range map[string]string{
		"ws://obscura-1:9222/devtools/browser": "obscura-1:9222",
		"ws://obscura-1/devtools/browser":      "obscura-1:80",
		"wss://obscura-1/devtools/browser":     "obscura-1:443",
		"ws://[::1]:9222/devtools/browser":     "[::1]:9222",
	} {
		got, err := obscuraHostPort(in)
		if err != nil || got != want {
			t.Errorf("obscuraHostPort(%q) = %q, %v; want %q", in, got, err, want)
		}
	}
	if _, err := obscuraHostPort("http://x:1/"); err == nil {
		t.Error("http scheme accepted")
	}
}

const obscuraITImage = "h4ckf0r0day/obscura:0.2.9"

// TestObscuraTransport_Integration drives the real Obscura image: navigate,
// eval, a getLayoutMetrics screenshot, then a container kill mid-call. Needs
// Docker and the image locally; run with OBSCURA_IT=1.
func TestObscuraTransport_Integration(t *testing.T) {
	if os.Getenv("OBSCURA_IT") != "1" {
		t.Skip("set OBSCURA_IT=1 to run against " + obscuraITImage)
	}
	suffix := randomHex(t, 4)
	network := "oasm-r4-it-" + suffix
	docker(t, "network", "create", network)
	t.Cleanup(func() { _, _ = exec.Command("docker", "network", "rm", network).CombinedOutput() })

	// The page is served by a container on the same network so Obscura
	// reaches it without host firewall rules.
	site := runContainer(t, "oasm-r4-site-"+suffix, network, "nginx:alpine", "sh", "-c",
		`printf '<html><head><title>r4 fixture</title></head><body><a>1</a><a>2</a><p style="height:3000px">tall</p></body></html>' > /usr/share/nginx/html/index.html && exec nginx -g 'daemon off;'`)
	token := randomHex(t, 32)
	// Bare -e reads the token from docker's env, keeping it out of argv.
	t.Setenv("OBSCURA_CDP_TOKEN", token)
	obscura := runContainer(t, "oasm-r4-obscura-"+suffix, network, obscuraITImage,
		"-e", "OBSCURA_CDP_TOKEN", "--",
		"serve", "--port", "9222", "--host", "0.0.0.0", "--allow-private-network")
	wsURL := "ws://" + containerIP(t, obscura) + ":9222/devtools/browser"

	sessCtx, endSession := context.WithCancel(context.Background())
	t.Cleanup(endSession)
	var b *rod.Browser
	start := time.Now()
	for {
		var err error
		if b, _, err = dialObscura(sessCtx, wsURL, token, nil); err == nil {
			break
		}
		if time.Since(start) > 15*time.Second {
			t.Fatalf("obscura not ready: %v", err)
		}
		time.Sleep(100 * time.Millisecond)
	}
	t.Logf("connected after %v", time.Since(start).Round(time.Millisecond))

	page, err := b.Context(callCtx(t)).Page(proto.TargetCreateTarget{URL: "http://" + containerIP(t, site) + "/"})
	if err != nil {
		t.Fatalf("open page: %v", err)
	}
	if err := page.WaitLoad(); err != nil {
		t.Fatalf("wait load: %v", err)
	}
	title, err := page.Eval(`() => document.title`)
	if err != nil || title.Value.Str() != "r4 fixture" {
		t.Fatalf("eval title = %v, %v", title, err)
	}
	links, err := page.Elements("a")
	if err != nil || len(links) != 2 {
		t.Fatalf("elements(a) = %d, %v", len(links), err)
	}
	t.Logf("title=%q links=%d", title.Value.Str(), len(links))

	metrics, err := proto.PageGetLayoutMetrics{}.Call(page)
	if err != nil {
		t.Fatalf("getLayoutMetrics: %v", err)
	}
	t.Logf("layout viewport %+v content %+v", metrics.CSSLayoutViewport, metrics.CSSContentSize)
	shot, err := page.Screenshot(true, &proto.PageCaptureScreenshot{Format: proto.PageCaptureScreenshotFormatJpeg, Quality: gson.Int(80)})
	if err != nil {
		t.Fatalf("screenshot: %v", err)
	}
	cfg, format, err := image.DecodeConfig(bytes.NewReader(shot))
	if err != nil {
		t.Fatalf("screenshot not an image (%d bytes): %v", len(shot), err)
	}
	t.Logf("screenshot %s %dx%d %dB", format, cfg.Width, cfg.Height, len(shot))

	// Kill the container while a call is in flight: the call must fail with
	// EOF and this test process must keep running.
	pending := make(chan error, 1)
	go func() {
		_, err := page.Eval(`() => new Promise(r => setTimeout(r, 60000))`)
		pending <- err
	}()
	time.Sleep(200 * time.Millisecond)
	docker(t, "kill", obscura)
	select {
	case err := <-pending:
		if err == nil {
			t.Fatal("in-flight eval succeeded after kill")
		}
		t.Logf("in-flight call after kill: %v", err)
	case <-time.After(10 * time.Second):
		t.Fatal("in-flight eval still pending 10s after kill")
	}
	_, err = proto.BrowserGetVersion{}.Call(b.Context(callCtx(t)))
	if err == nil || errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("call after kill: err = %v, want an immediate error", err)
	}
	t.Logf("call after kill: %v", err)
}

func randomHex(t *testing.T, n int) string {
	t.Helper()
	b := make([]byte, n)
	if _, err := rand.Read(b); err != nil {
		t.Fatal(err)
	}
	return hex.EncodeToString(b)
}

func docker(t *testing.T, args ...string) string {
	t.Helper()
	out, err := exec.Command("docker", args...).CombinedOutput()
	if err != nil {
		t.Fatalf("docker %s: %v: %s", strings.Join(args, " "), err, out)
	}
	return strings.TrimSpace(string(out))
}

// runContainer starts image on network; args before "--" are docker run
// flags, the rest the container command.
func runContainer(t *testing.T, name, network, image string, args ...string) string {
	t.Helper()
	flags, cmd := []string{}, args
	for i, a := range args {
		if a == "--" {
			flags, cmd = args[:i], args[i+1:]
			break
		}
	}
	run := append([]string{"run", "-d", "--name", name, "--network", network, "--label", "oasm.it=r4"}, flags...)
	run = append(append(run, image), cmd...)
	docker(t, run...)
	t.Cleanup(func() { _, _ = exec.Command("docker", "rm", "-f", name).CombinedOutput() })
	return name
}

func containerIP(t *testing.T, name string) string {
	t.Helper()
	return docker(t, "inspect", "-f", "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}", name)
}

// A frame the transport rejects must end the session at once. A polite
// close waits for the peer's close frame, so a peer that stopped reading
// held every pending call for the whole close-handshake timeout.
func TestObscuraTransport_RejectEndsAtOnceWhenPeerStopsReading(t *testing.T) {
	release := make(chan struct{})
	f := newFakeObscura(t, func(ctx context.Context, c *websocket.Conn, _ fakeReq) string {
		_ = c.Write(ctx, websocket.MessageText, []byte("not json"))
		<-release
		return ""
	})
	t.Cleanup(func() { close(release) })
	b := dialFake(t, f)

	start := time.Now()
	_, err := b.Call(callCtx(t), "", "Browser.getVersion", nil)
	if !errors.Is(err, io.EOF) {
		t.Fatalf("err = %v, want io.EOF", err)
	}
	if d := time.Since(start); d > 2*time.Second {
		t.Fatalf("rejected frame took %v to end the call", d)
	}
}

// rodDecodes runs rod v0.116.2's consumeMessages decoding (cdp/client.go),
// which panics on any error.
func rodDecodes(msg []byte) error {
	var id struct {
		ID int `json:"id"`
	}
	if err := json.Unmarshal(msg, &id); err != nil {
		return err
	}
	if id.ID == 0 {
		return json.Unmarshal(msg, &cdp.Event{})
	}
	return json.Unmarshal(msg, &cdp.Response{})
}

// rodMessageID must accept exactly the objects rod decodes: rejecting more
// ends a working session, accepting more lets rod panic the worker. Anything
// but an object (rod takes a top-level null) is always refused; see
// TestObscuraTransport_NonJSONIsEOF.
func TestRodMessageIDMatchesRod(t *testing.T) {
	for _, msg := range []string{
		`{"id":1,"result":{}}`,
		`{"id":1,"result":5}`,
		`{"id":1,"result":null,"error":null}`,
		`{"id":1,"error":{"code":-32000,"message":"m","data":"d"}}`,
		`{"id":1,"error":{"code":1,"message":"m","data":{}}}`,
		`{"id":1,"error":"boom"}`,
		`{"id":1,"method":5,"sessionId":7,"params":"x"}`,
		`{"method":"Page.loadEventFired","params":{"timestamp":1}}`,
		`{"method":"m","sessionId":"s","params":5}`,
		`{"method":"m","error":"ignored for events"}`,
		`{"method":5}`,
		`{"method":"m","sessionId":5}`,
		`{"method":null,"sessionId":null}`,
		`{"id":null,"method":"m"}`,
		`{"id":"7"}`,
		`{"id":1.5,"result":{}}`,
		`{"id":1,"result":{}`,
		`{"ID":2,"Result":{}}`,
		` {"id":0}`,
		`{}`,
		`[1]`,
		`"x"`,
	} {
		want := rodDecodes([]byte(msg)) == nil
		if _, err := rodMessageID([]byte(msg)); (err == nil) != want {
			t.Errorf("rodMessageID(%s) ok = %t, rod ok = %t", msg, err == nil, want)
		}
	}
}

// A full-page screenshot reply is tens of MiB: checking it must not copy the
// payload (rod copies it once more when it decodes the reply).
func TestRodMessageIDDoesNotCopyLargeResult(t *testing.T) {
	msg := []byte(`{"id":9,"result":{"data":"` + strings.Repeat("A", 8<<20) + `"}}`)
	allocs := testing.Benchmark(func(b *testing.B) {
		b.ReportAllocs()
		for b.Loop() {
			if _, err := rodMessageID(msg); err != nil {
				b.Fatal(err)
			}
		}
	}).AllocedBytesPerOp()
	if allocs > 1<<20 {
		t.Fatalf("rodMessageID allocated %d bytes for an %d-byte reply", allocs, len(msg))
	}
}
