package egress

import (
	"io"
	"net/http"
)

// reqCapture is the capture state of one recorded request; it lives on the
// eventRec so plain forwarding and intercepted HTTPS share the same rules.
type reqCapture struct {
	reqBody, respBody *bodyCapture
	respType          string
}

// captureRequest records r's path and headers and tees its body. The proxy
// credential never reaches the log.
func (ev *eventRec) captureRequest(r *http.Request) {
	if ev == nil {
		return
	}
	ev.Path = MaskQuery(r.URL.RequestURI())
	h := r.Header.Clone()
	h.Del("Proxy-Authorization")
	ev.RequestHeaders = MaskHeaders(h)
	ev.reqBody, ev.respBody = &bodyCapture{}, &bodyCapture{}
	if r.Body != nil && r.Body != http.NoBody {
		r.Body = captureReader{ReadCloser: r.Body, c: ev.reqBody}
	}
}

// captureResponse records resp's status and headers and returns its body,
// teed into the capture when the request is recorded.
func (ev *eventRec) captureResponse(resp *http.Response) io.Reader {
	if ev == nil {
		return resp.Body
	}
	ev.StatusCode = uint32(resp.StatusCode)
	h := resp.Header.Clone()
	// OAuth redirects carry ?code= in Location.
	if loc := h.Get("Location"); loc != "" {
		h.Set("Location", MaskQuery(loc))
	}
	ev.ResponseHeaders = MaskHeaders(h)
	ev.respType = resp.Header.Get("Content-Type")
	return io.TeeReader(resp.Body, ev.respBody)
}

// finishCapture stores the bodies seen so far; it must run after the bodies
// were forwarded and before done.
func (ev *eventRec) finishCapture(r *http.Request) {
	if ev == nil || ev.reqBody == nil {
		return
	}
	ev.RequestBody, ev.RequestBytes, ev.RequestBodyTruncated = MaskBody(r.Header.Get("Content-Type"), ev.reqBody.buf), ev.reqBody.total, ev.reqBody.truncated()
	ev.ResponseBody, ev.ResponseBodyTruncated = MaskBody(ev.respType, ev.respBody.buf), ev.respBody.truncated()
}
