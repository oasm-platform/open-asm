package worker

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"sync"
	"time"

	"github.com/coder/websocket"
	"github.com/go-rod/rod"
	"github.com/go-rod/rod/lib/cdp"
)

const (
	obscuraDialTimeout = 10 * time.Second
	// Each Send is one small CDP request; a write stuck this long means the
	// peer is gone.
	obscuraWriteTimeout = 30 * time.Second
	// Full-page screenshots arrive as one base64 message.
	obscuraReadLimit = 64 << 20
)

// dialObscura connects rod to an Obscura CDP endpoint.
//
// ctx bounds the dial and the session: cancelling it closes the websocket,
// which is how callers end an Obscura session (Browser.close is never sent).
// When Obscura closes the socket or sends anything that is not a JSON text
// message, pending and later rod calls fail with an error wrapping io.EOF; the
// worker process keeps running.
func dialObscura(ctx context.Context, wsURL, token string) (*rod.Browser, error) {
	b, _, err := dialObscuraConn(ctx, wsURL, token, nil)
	return b, err
}

// dialObscuraWatch is dialObscura plus a channel closed once the connection
// has ended, whoever ended it.
func dialObscuraWatch(ctx context.Context, wsURL, token string) (*rod.Browser, <-chan struct{}, error) {
	b, ws, err := dialObscuraConn(ctx, wsURL, token, nil)
	if err != nil {
		return nil, nil, err
	}
	return b, ws.done, nil
}

// dialObscuraVia is dialObscura with the TCP dialer replaceable (nil = default).
func dialObscuraVia(ctx context.Context, wsURL, token string, dial func(ctx context.Context, network, addr string) (net.Conn, error)) (*rod.Browser, error) {
	b, _, err := dialObscuraConn(ctx, wsURL, token, dial)
	return b, err
}

func dialObscuraConn(ctx context.Context, wsURL, token string, dial func(ctx context.Context, network, addr string) (net.Conn, error)) (*rod.Browser, *obscuraWS, error) {
	host, err := obscuraHostPort(wsURL)
	if err != nil {
		return nil, nil, err
	}
	dialCtx, cancel := context.WithTimeout(ctx, obscuraDialTimeout)
	defer cancel()

	conn, resp, err := websocket.Dial(dialCtx, wsURL, &websocket.DialOptions{
		// The endpoint is a container on the connector network; HTTP(S)_PROXY
		// from the worker's environment must not reroute it.
		HTTPClient: &http.Client{Transport: &http.Transport{Proxy: nil, DialContext: dial}},
		HTTPHeader: http.Header{"Authorization": {"Bearer " + token}},
		// Obscura rejects a Host without the port it binds.
		Host: host,
	})
	if resp != nil && resp.Body != nil {
		_ = resp.Body.Close()
	}
	if err != nil {
		return nil, nil, fmt.Errorf("dial obscura cdp %s: %w", host, err)
	}
	conn.SetReadLimit(obscuraReadLimit)

	ws := &obscuraWS{conn: conn, layoutIDs: map[int]struct{}{}, done: make(chan struct{})}
	stopSession := context.AfterFunc(ctx, ws.close)

	b := rod.New().Client(cdp.New().Start(ws))
	// b.Connect uses the browser's background context, so bound it here.
	stopDial := context.AfterFunc(dialCtx, ws.closeNow)
	err = b.Connect()
	if !stopDial() {
		err = errors.Join(err, dialCtx.Err())
	}
	if err != nil {
		stopSession()
		ws.closeNow()
		return nil, nil, fmt.Errorf("connect obscura cdp %s: %w", host, err)
	}
	return b, ws, nil
}

// obscuraHostPort returns the host:port Obscura expects in the Host header.
func obscuraHostPort(wsURL string) (string, error) {
	u, err := url.Parse(wsURL)
	if err != nil {
		return "", fmt.Errorf("obscura cdp url: %w", err)
	}
	port := u.Port()
	switch u.Scheme {
	case "ws":
		if port == "" {
			port = "80"
		}
	case "wss":
		if port == "" {
			port = "443"
		}
	default:
		return "", fmt.Errorf("obscura cdp url: scheme %q, want ws or wss", u.Scheme)
	}
	if u.Hostname() == "" {
		return "", errors.New("obscura cdp url: missing host")
	}
	return net.JoinHostPort(u.Hostname(), port), nil
}

// obscuraWS is rod's transport to Obscura. rod v0.116.2 panics in its own
// goroutine on any frame it cannot parse as JSON (a close frame included),
// which kills the worker, so every such case ends the stream with io.EOF. It
// also rewrites the few replies where Obscura differs from Chrome in a way rod
// depends on.
type obscuraWS struct {
	conn *websocket.Conn

	mu        sync.Mutex
	layoutIDs map[int]struct{} // ids of in-flight Page.getLayoutMetrics calls

	done     chan struct{} // closed when the stream ends
	doneOnce sync.Once
}

func (w *obscuraWS) ended() { w.doneOnce.Do(func() { close(w.done) }) }

var _ cdp.WebSocketable = (*obscuraWS)(nil)

// close ends the session politely; closeNow is for failure paths, where a
// dead peer must not stall the caller for the close handshake.
func (w *obscuraWS) close()    { _ = w.conn.Close(websocket.StatusNormalClosure, "") }
func (w *obscuraWS) closeNow() { _ = w.conn.CloseNow() }

// Send writes one CDP request.
func (w *obscuraWS) Send(data []byte) error {
	w.trackLayoutMetrics(data)
	ctx, cancel := context.WithTimeout(context.Background(), obscuraWriteTimeout)
	defer cancel()
	return w.conn.Write(ctx, websocket.MessageText, data)
}

// Read returns the next CDP message. Ping and pong frames are answered by the
// websocket library and never surface here.
func (w *obscuraWS) Read() ([]byte, error) {
	typ, data, err := w.conn.Read(context.Background())
	if err != nil {
		_ = w.conn.CloseNow()
		w.ended()
		return nil, fmt.Errorf("obscura cdp closed (%w): %w", err, io.EOF)
	}
	if typ != websocket.MessageText {
		return nil, w.reject(fmt.Errorf("obscura cdp sent a %s message", typ))
	}
	data = w.rewrite(data)
	if err := decodableByRod(data); err != nil {
		return nil, w.reject(fmt.Errorf("obscura cdp sent a message rod cannot decode: %w", err))
	}
	return data, nil
}

func (w *obscuraWS) reject(cause error) error {
	_ = w.conn.Close(websocket.StatusUnsupportedData, "")
	w.ended()
	return fmt.Errorf("%w: %w", cause, io.EOF)
}

// decodableByRod decodes msg the way rod's consumeMessages does, which panics
// on any decode error: an object with an int id, then a Response (id != 0)
// or an Event.
func decodableByRod(msg []byte) error {
	if b := bytes.TrimLeft(msg, " \t\r\n"); len(b) == 0 || b[0] != '{' {
		return errors.New("not a JSON object")
	}
	var id cdpID
	if err := json.Unmarshal(msg, &id); err != nil {
		return err
	}
	if id.ID != 0 {
		return json.Unmarshal(msg, &cdp.Response{})
	}
	return json.Unmarshal(msg, &cdp.Event{})
}

var (
	// Obscura answers a stale object id (the page navigated without rod) with
	// this; rod re-resolves the execution context only on Chrome's error.
	obscuraStaleObject = []byte(`"code":-32601,"message":"Could not find object with given id"`)
	chromeCtxNotFound  = []byte(`"code":-32000,"message":"Cannot find context with specified id"`)

	// rod's Elements needs subtype "array" on element collections. These
	// patterns cannot match inside a JSON string, where quotes are escaped.
	obscuraCollections = [][2][]byte{
		{[]byte(`"className":"NodeList"`), []byte(`"subtype":"array","className":"NodeList"`)},
		{[]byte(`"className":"HTMLCollection"`), []byte(`"subtype":"array","className":"HTMLCollection"`)},
	}

	layoutMetricsMethod = []byte(`"method":"Page.getLayoutMetrics"`)
)

func (w *obscuraWS) rewrite(data []byte) []byte {
	data = replaceIfPresent(data, obscuraStaleObject, chromeCtxNotFound)
	for _, c := range obscuraCollections {
		data = replaceIfPresent(data, c[0], c[1])
	}
	if w.takeLayoutMetrics(data) {
		data = integralLayoutMetrics(data)
	}
	return data
}

// replaceIfPresent avoids bytes.ReplaceAll's copy of large screenshot replies
// that contain no match.
func replaceIfPresent(data, old, repl []byte) []byte {
	if !bytes.Contains(data, old) {
		return data
	}
	return bytes.ReplaceAll(data, old, repl)
}

type cdpID struct {
	ID int `json:"id"`
}

func (w *obscuraWS) trackLayoutMetrics(req []byte) {
	if !bytes.Contains(req, layoutMetricsMethod) {
		return
	}
	var r cdpID
	if json.Unmarshal(req, &r) != nil || r.ID == 0 {
		return
	}
	w.mu.Lock()
	w.layoutIDs[r.ID] = struct{}{}
	w.mu.Unlock()
}

// takeLayoutMetrics reports whether msg is the reply to a tracked
// Page.getLayoutMetrics call and stops tracking it.
func (w *obscuraWS) takeLayoutMetrics(msg []byte) bool {
	w.mu.Lock()
	defer w.mu.Unlock()
	if len(w.layoutIDs) == 0 {
		return false
	}
	var r cdpID
	if json.Unmarshal(msg, &r) != nil {
		return false
	}
	if _, ok := w.layoutIDs[r.ID]; !ok {
		return false
	}
	delete(w.layoutIDs, r.ID)
	return true
}

// integralLayoutMetrics writes integral floats (Obscura's 1920.0) as ints:
// rod types the layout viewport fields as int and fails to decode a float.
func integralLayoutMetrics(msg []byte) []byte {
	dec := json.NewDecoder(bytes.NewReader(msg))
	dec.UseNumber()
	var v any
	if dec.Decode(&v) != nil {
		return msg
	}
	out, err := json.Marshal(integralNumbers(v))
	if err != nil {
		return msg
	}
	return out
}

func integralNumbers(v any) any {
	switch t := v.(type) {
	case map[string]any:
		for k, e := range t {
			t[k] = integralNumbers(e)
		}
	case []any:
		for i, e := range t {
			t[i] = integralNumbers(e)
		}
	case json.Number:
		if _, err := t.Int64(); err == nil {
			return t
		}
		f, err := t.Float64()
		if err == nil && f == math.Trunc(f) && math.Abs(f) <= 1<<53 {
			return json.Number(strconv.FormatInt(int64(f), 10))
		}
	}
	return v
}
