package egress

import (
	"io"
	"net/http"
	"strings"
)

// reqCapture is the capture state of one recorded request; it lives on the
// eventRec so plain forwarding and intercepted HTTPS share the same rules.
type reqCapture struct {
	reqBody, respBody *bodyCapture
	respType          string
	respEncoded       bool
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
	ev.ResponseHeaders = MaskHeaders(resp.Header)
	ev.respType = resp.Header.Get("Content-Type")
	ev.respEncoded = encoded(resp.Header)
	return io.TeeReader(resp.Body, ev.respBody)
}

// finishCapture stores the bodies seen so far; it must run after the bodies
// were forwarded and before done.
func (ev *eventRec) finishCapture(r *http.Request) {
	if ev == nil || ev.reqBody == nil {
		return
	}
	ev.RequestBody, ev.RequestBytes, ev.RequestBodyTruncated = storedBody(r.Header.Get("Content-Type"), encoded(r.Header), ev.reqBody.buf), ev.reqBody.total, ev.reqBody.truncated()
	ev.ResponseBody, ev.ResponseBodyTruncated = storedBody(ev.respType, ev.respEncoded, ev.respBody.buf), ev.respBody.truncated()
}

// encoded reports a Content-Encoding (gzip, br...) the proxy passes through
// undecoded.
func encoded(h http.Header) bool {
	v := strings.TrimSpace(h.Get("Content-Encoding"))
	return v != "" && !strings.EqualFold(v, "identity")
}

// storedBody is the body as logged. A compressed body is dropped: masking
// cannot see inside it, and a stored copy would decompress to the secrets.
func storedBody(contentType string, isEncoded bool, body []byte) []byte {
	if isEncoded {
		return nil
	}
	return MaskBody(contentType, body)
}
