package grpcclient

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"

	workers "oasm-worker/internal/gen/workers"
)

// mapRunMode converts a string mode to the proto WorkerRunMode enum.
// Unknown non-empty values default to UNKNOWN.
func mapRunMode(mode string) workers.WorkerRunMode {
	switch strings.ToLower(mode) {
	case "cli":
		return workers.WorkerRunMode_WORKER_RUN_MODE_CLI
	case "node":
		return workers.WorkerRunMode_WORKER_RUN_MODE_NODE
	default:
		return workers.WorkerRunMode_WORKER_RUN_MODE_UNKNOWN
	}
}

// Join registers this worker with the core-api server using the client's API
// key, stores the assigned worker ID, and sets the worker token used to
// authenticate subsequent RPCs. A persisted token (from a previous run) is
// sent along so the server re-uses the same worker identity; the (possibly
// rotated) returned token is persisted for the next restart.
func (c *Client) Join(ctx context.Context) error {
	name, err := c.workerName()
	var metadata *workers.WorkerMetadata
	if err == nil {
		osName := runtime.GOOS
		mode := mapRunMode(c.runMode)
		metadata = &workers.WorkerMetadata{
			Name: &name,
			Os:   &osName,
			Mode: &mode,
		}
	}

	req := &workers.JoinRequest{
		ApiKey:   c.apiKey,
		Metadata: metadata,
	}
	if tok := c.auth.currentToken(); tok != "" {
		req.Token = &tok
	}
	if c.encKey != nil {
		req.EncryptionPublicKey = c.encKey.PublicKey()
	}
	// Always sent: core overwrites the stored capability on every Join.
	upstreamProxy := c.upstreamProxy.Load()
	req.UpstreamProxy = &upstreamProxy
	// This build reports subdomains/http_probe connector items as structured
	// data; without it core keeps those jobs away from this worker.
	structured := true
	req.StructuredConnectorData = &structured
	// This build takes a screenshot connector's image from its finding Data
	// (result_categories.go); without it core keeps those jobs away.
	singleDataFromFindings := true
	req.SingleDataFromFindings = &singleDataFromFindings
	// Agent browser calls run in Obscura session containers, which only a
	// worker with Docker, the egress proxy and an internal connector network
	// can hold; without it core sends this worker no BROWSER_CALL.
	obscuraBrowser := c.obscuraBrowser.Load()
	req.ObscuraBrowser = &obscuraBrowser

	// Core requeues this worker's IN_PROGRESS jobs that the list leaves out.
	// No claim may land between the snapshot and core applying it: see claimMu.
	c.claimMu.Lock()
	defer c.claimMu.Unlock()
	req.RunningJobIds = c.runningJobIDs()

	resp, err := c.workers.Join(ctx, req)
	if err != nil {
		return fmt.Errorf("failed to join: %w", err)
	}

	c.mu.Lock()
	c.workerID = resp.WorkerId
	c.preinstalledImages = resp.GetPreinstalledImages()
	c.mu.Unlock()
	c.auth.setToken(resp.WorkerToken)

	// Persist the token so a restart can rejoin with the same identity.
	// Non-fatal: losing persistence only means the next start registers fresh.
	if err := c.persistToken(resp.WorkerToken); err != nil {
		c.logger.Warning("failed to persist worker token to %s: %v", c.tokenFile, err)
	}
	return nil
}

// persistToken writes the worker token to the token file with owner-only
// permissions so a later restart can resume the same worker identity.
func (c *Client) persistToken(tok string) error {
	if c.tokenFile == "" || tok == "" {
		return nil
	}
	if err := os.MkdirAll(filepath.Dir(c.tokenFile), 0o700); err != nil {
		return err
	}
	return os.WriteFile(c.tokenFile, []byte(tok+"\n"), 0o600)
}

// SetJoinedHandler registers fn to run after every successful join (first
// join and each rejoin) with the preinstalled connector images core listed.
// Set it once, before Connect. fn runs on the join loop: it must not block.
func (c *Client) SetJoinedHandler(fn func(images []string)) {
	c.mu.Lock()
	c.onJoined = fn
	c.mu.Unlock()
}

// joined runs the joined handler, if any, with the images of the last join.
func (c *Client) joined() {
	c.mu.RLock()
	fn, images := c.onJoined, slices.Clone(c.preinstalledImages)
	c.mu.RUnlock()
	if fn != nil {
		fn(images)
	}
}

// SetUpstreamProxy records whether this worker can hold connector egress to
// workspace upstream proxies. Set it once, before Connect: core routes proxy
// workspaces' jobs here on the strength of it.
func (c *Client) SetUpstreamProxy(capable bool) { c.upstreamProxy.Store(capable) }

// SetObscuraBrowser records whether this worker can run agent browser
// session containers. Set it once, before Connect.
func (c *Client) SetObscuraBrowser(capable bool) { c.obscuraBrowser.Store(capable) }
