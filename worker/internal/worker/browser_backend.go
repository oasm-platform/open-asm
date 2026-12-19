package worker

import (
	"context"
	"fmt"
	"sync"

	"github.com/go-rod/rod"
	"github.com/go-rod/rod/lib/proto"

	"oasm-worker/internal/config"
)

// browserBackend gives each agent browser session its own browser.
type browserBackend interface {
	// open returns a browser dedicated to one session and a release func.
	open(ctx context.Context, req browserOpenRequest) (*rod.Browser, func(context.Context) error, error)
	name() string
}

type browserOpenRequest struct {
	SessionID, Image string
	// PublicOnly limits the session to public addresses (sandboxed worker).
	PublicOnly bool
	// OnBlocked receives the requests the chromium backend's per-session
	// proxy refused.
	OnBlocked func(line string)
	// OnGone is called once if the session's browser dies on its own.
	OnGone func()
}

// obscuraUsable decides at startup whether WORKER_BROWSER_BACKEND=obscura can
// run here. A session container must have no way out but the egress proxy,
// which enforces the egress policy and public-only, so it needs Docker and a
// proxy-only connector network (what CanRouteUpstream checks).
func obscuraUsable(backend string, haveRuntime, proxyOnly bool) (bool, string) {
	switch {
	case backend != config.BrowserBackendObscura:
		return false, ""
	case !haveRuntime:
		return false, "needs node mode with Docker"
	case !proxyOnly:
		return false, "needs the egress proxy and an internal WORKER_CONNECTOR_NETWORK"
	}
	return true, ""
}

// chromiumBackend is the worker's own agent Chromium (separate from the
// legacy built-in screenshot path, kept for jobs without an image), one
// incognito context per session.
type chromiumBackend struct {
	launch func() (*rod.Browser, func(), error)
	// onRelaunch drops the sessions of a browser that died.
	onRelaunch func()

	mu      sync.Mutex
	browser *rod.Browser
	stop    func()
	// stopped is set by shutdown: an open already past agentBrowsers'
	// stopped check must not launch a Chromium nobody will stop.
	stopped bool
}

func (c *chromiumBackend) name() string { return config.BrowserBackendChromium }

func (c *chromiumBackend) open(ctx context.Context, req browserOpenRequest) (*rod.Browser, func(context.Context) error, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	// agentBrowsers.open ran ready() just before: only a browser stopped
	// since then needs a launch, not another health check.
	if c.browser == nil {
		if err := c.ensureBrowser(ctx, req.PublicOnly); err != nil {
			return nil, nil, err
		}
	}
	var proxy *publicProxy
	create := proto.TargetCreateBrowserContext{}
	if req.PublicOnly {
		var err error
		if proxy, err = newPublicProxy(req.OnBlocked); err != nil {
			return nil, nil, err
		}
		// "<-loopback>" sends localhost through the proxy too, which refuses it.
		create.ProxyServer, create.ProxyBypassList = "http://"+proxy.addr(), "<-loopback>"
	}
	b := c.browser.Context(ctx)
	res, err := create.Call(b)
	if err == nil {
		// Downloads would land on the worker's disk, and agents read text only.
		err = proto.BrowserSetDownloadBehavior{Behavior: proto.BrowserSetDownloadBehaviorBehaviorDeny, BrowserContextID: res.BrowserContextID}.Call(b)
		if err != nil {
			_ = proto.TargetDisposeBrowserContext{BrowserContextID: res.BrowserContextID}.Call(b)
		}
	}
	if err != nil {
		proxy.close()
		return nil, nil, err
	}
	sb := c.browser.Context(context.Background())
	sb.BrowserContextID = res.BrowserContextID
	return sb, func(ctx context.Context) error {
		// Bounded: a hung Chromium must not stall the close.
		ctx, cancel := context.WithTimeout(ctx, browserCleanupTimeout)
		defer cancel()
		err := sb.Context(ctx).Close() // disposes the context
		proxy.close()
		return err
	}, nil
}

// ready launches or relaunches Chromium if needed.
func (c *chromiumBackend) ready(ctx context.Context, publicOnly bool) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.ensureBrowser(ctx, publicOnly)
}

// ensureBrowser launches Chromium on first use and relaunches it if it died
// or stopped answering. Caller holds c.mu.
func (c *chromiumBackend) ensureBrowser(ctx context.Context, publicOnly bool) error {
	if c.stopped {
		return fmt.Errorf("%w: the worker is shutting down", errBrowserUnavailable)
	}
	if c.browser != nil {
		hctx, cancel := context.WithTimeout(ctx, browserHealthTimeout)
		_, err := proto.BrowserGetVersion{}.Call(c.browser.Context(hctx))
		cancel()
		if err == nil {
			return nil
		}
		if ctx.Err() != nil {
			return ctx.Err() // the command ran out of time, not the browser
		}
		c.stopBrowser()
		// Its sessions died with it: free their slots now, not at the idle TTL.
		if c.onRelaunch != nil {
			c.onRelaunch()
		}
	}
	if c.launch == nil {
		return errBrowserUnavailable
	}
	b, stop, err := c.launch()
	if err != nil {
		return fmt.Errorf("%w: %w", errBrowserUnavailable, err)
	}
	if publicOnly {
		if err := verifyContextProxy(ctx, b); err != nil {
			stop()
			return fmt.Errorf("%w: %w", errBrowserUnavailable, err)
		}
	}
	c.browser, c.stop = b, stop
	return nil
}

func (c *chromiumBackend) stopBrowser() {
	if c.stop != nil {
		c.stop()
	}
	c.browser, c.stop = nil, nil
}

// shutdown stops the agent Chromium (worker exit).
func (c *chromiumBackend) shutdown() {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.stopped = true
	c.stopBrowser()
}
