package grpcclient

import (
	"context"
	"fmt"

	jobsRegistry "oasm-worker/internal/gen/jobs_registry"
)

// NextJob pulls the next job from the registry.
// Returns (nil, nil) when no job is available.
func (c *Client) NextJob(ctx context.Context) (*jobsRegistry.Job, error) {
	c.claimMu.RLock()
	defer c.claimMu.RUnlock()
	ctx, cancel := context.WithTimeout(ctx, c.claimTimeout)
	defer cancel()

	job, err := c.jobs.Next(ctx, &jobsRegistry.Worker{Id: c.WorkerID()})
	if err != nil {
		return nil, fmt.Errorf("failed to fetch next job: %w", err)
	}
	if job == nil || job.Id == "" {
		return nil, nil
	}
	c.trackRunning(job.Id)
	return job, nil
}

// ReleaseJob forgets one claim of a job once its concurrency slot is released.
// Join stops reporting the job when no claim of it is left. Unknown ids are
// ignored.
func (c *Client) ReleaseJob(jobID string) {
	c.runningMu.Lock()
	defer c.runningMu.Unlock()
	if c.running[jobID] > 1 {
		c.running[jobID]--
		return
	}
	delete(c.running, jobID)
}

func (c *Client) trackRunning(ids ...string) {
	c.runningMu.Lock()
	for _, id := range ids {
		c.running[id]++
	}
	c.runningMu.Unlock()
}

// runningJobIDs is what Join reports: the claimed jobs not released yet.
func (c *Client) runningJobIDs() []string {
	c.runningMu.Lock()
	defer c.runningMu.Unlock()
	ids := make([]string, 0, len(c.running))
	for id := range c.running {
		ids = append(ids, id)
	}
	return ids
}

// NextJobs claims up to `limit` jobs in a single request.
//
// The batched claim exists so a worker filling N free concurrency slots makes
// one round-trip and costs Core one claim transaction, instead of paying both N
// times. Returns an empty slice (never nil-with-error) when nothing is
// claimable, so callers can treat "empty" as "no work" exactly like NextJob
// returns nil. Jobs of skipTools are left to others.
func (c *Client) NextJobs(ctx context.Context, limit int, skipTools ...string) ([]*jobsRegistry.Job, error) {
	if limit < 1 {
		return nil, nil
	}

	// Held until the claimed jobs are recorded: see claimMu.
	c.claimMu.RLock()
	defer c.claimMu.RUnlock()
	ctx, cancel := context.WithTimeout(ctx, c.claimTimeout)
	defer cancel()

	resp, err := c.jobs.NextBatch(ctx, &jobsRegistry.NextBatchRequest{
		Id:        c.WorkerID(),
		Limit:     int32(limit),
		SkipTools: skipTools,
	})
	if err != nil {
		return nil, fmt.Errorf("failed to fetch next jobs: %w", err)
	}
	if resp == nil {
		return nil, nil
	}

	// A zero-id entry is not a runnable job; drop it rather than hand the
	// caller something it cannot start or report a result for.
	jobs := make([]*jobsRegistry.Job, 0, len(resp.Values))
	for _, job := range resp.Values {
		if job == nil || job.GetId() == "" {
			continue
		}
		jobs = append(jobs, job)
		c.trackRunning(job.GetId())
	}
	return jobs, nil
}

// JobRef names the claim a result belongs to: the job and the run_generation
// its claim carried (Job.run_generation; nil from an older core). Core drops a
// result of an earlier run, and a re-run keeps the job id, so the generation
// is taken from the claim, never looked up by id when the result is sent.
type JobRef struct {
	ID            string
	RunGeneration *int32
	// PartialReason, set on a success, says why the run stopped before it was
	// done: the result then covers only part of it.
	PartialReason string
}

// partialReason is PartialReason as the requests carry it: nil when complete.
func (j JobRef) partialReason() *string {
	if j.PartialReason == "" {
		return nil
	}
	return &j.PartialReason
}

// SubmitSubdomainsResult submits subdomain discovery results for a job.
func (c *Client) SubmitSubdomainsResult(ctx context.Context, job JobRef, isError bool, raw string, assets []*jobsRegistry.Asset) error {
	req := &jobsRegistry.SubdomainResultRequest{
		WorkerId:      c.WorkerID(),
		JobId:         job.ID,
		RunGeneration: job.RunGeneration,
		PartialReason: job.partialReason(),
		Error:         isError,
		Assets:        &jobsRegistry.AssetList{Values: assets},
	}
	if raw != "" {
		req.Raw = &raw
	}

	resp, err := c.jobs.ResultSubdomains(ctx, req)
	if err != nil {
		return fmt.Errorf("failed to submit subdomains result: %w", err)
	}
	if !resp.Success {
		return fmt.Errorf("server rejected the subdomains result submission")
	}
	return nil
}

// SubmitHttpProbeResult submits HTTP probe scan results for a job.
func (c *Client) SubmitHttpProbeResult(ctx context.Context, job JobRef, isError bool, raw string, httpResponse *jobsRegistry.HttpResponse) error {
	req := &jobsRegistry.HttpProbeResultRequest{
		WorkerId:      c.WorkerID(),
		JobId:         job.ID,
		RunGeneration: job.RunGeneration,
		PartialReason: job.partialReason(),
		Error:         isError,
		HttpResponse:  httpResponse,
	}
	if raw != "" {
		req.Raw = &raw
	}

	resp, err := c.jobs.ResultHttpProbe(ctx, req)
	if err != nil {
		return fmt.Errorf("failed to submit http-probe result: %w", err)
	}
	if !resp.Success {
		return fmt.Errorf("server rejected the http-probe result submission")
	}
	return nil
}

// SubmitPortsResult submits port scanner results for a job.
func (c *Client) SubmitPortsResult(ctx context.Context, job JobRef, isError bool, raw string, ports []int32) error {
	req := &jobsRegistry.PortsResultRequest{
		WorkerId:      c.WorkerID(),
		JobId:         job.ID,
		RunGeneration: job.RunGeneration,
		PartialReason: job.partialReason(),
		Error:         isError,
		Numbers:       &jobsRegistry.NumberList{Values: ports},
	}
	if raw != "" {
		req.Raw = &raw
	}

	resp, err := c.jobs.ResultPorts(ctx, req)
	if err != nil {
		return fmt.Errorf("failed to submit ports result: %w", err)
	}
	if !resp.Success {
		return fmt.Errorf("server rejected the ports result submission")
	}
	return nil
}

// SubmitVulnerabilitiesResult submits vulnerability scan results for a job.
func (c *Client) SubmitVulnerabilitiesResult(ctx context.Context, job JobRef, isError bool, raw string, vulns []*jobsRegistry.Vulnerability) error {
	req := &jobsRegistry.VulnerabilitiesResultRequest{
		WorkerId:        c.WorkerID(),
		JobId:           job.ID,
		RunGeneration:   job.RunGeneration,
		PartialReason:   job.partialReason(),
		Error:           isError,
		Vulnerabilities: &jobsRegistry.VulnerabilityList{Values: vulns},
	}
	if raw != "" {
		req.Raw = &raw
	}

	resp, err := c.jobs.ResultVulnerabilities(ctx, req)
	if err != nil {
		return fmt.Errorf("failed to submit vulnerabilities result: %w", err)
	}
	if !resp.Success {
		return fmt.Errorf("server rejected the vulnerabilities result submission")
	}
	return nil
}

// SubmitUrlDiscoveryResult submits URL discovery results for a job.
//
// Urls is a PLAIN repeated proto field on UrlDiscoveryResultRequest — unlike
// the other category results it is NOT wrapped in a list message, so it is
// passed through directly (never build a UrlDiscoveryList).
func (c *Client) SubmitUrlDiscoveryResult(ctx context.Context, job JobRef, isError bool, raw string, urls []*jobsRegistry.DiscoveredUrl) error {
	req := &jobsRegistry.UrlDiscoveryResultRequest{
		WorkerId:      c.WorkerID(),
		JobId:         job.ID,
		RunGeneration: job.RunGeneration,
		PartialReason: job.partialReason(),
		Error:         isError,
		Urls:          urls,
	}
	if raw != "" {
		req.Raw = &raw
	}

	resp, err := c.jobs.ResultUrlDiscovery(ctx, req)
	if err != nil {
		return fmt.Errorf("failed to submit url-discovery result: %w", err)
	}
	if !resp.Success {
		return fmt.Errorf("server rejected the url-discovery result submission")
	}
	return nil
}

// SubmitScreenshotResult submits screenshot capture results for a job.
func (c *Client) SubmitScreenshotResult(ctx context.Context, job JobRef, isError bool, raw string) error {
	req := &jobsRegistry.ScreenshotResultRequest{
		WorkerId:      c.WorkerID(),
		JobId:         job.ID,
		RunGeneration: job.RunGeneration,
		PartialReason: job.partialReason(),
		Error:         isError,
	}
	if raw != "" {
		req.Raw = &raw
	}

	resp, err := c.jobs.ResultScreenshot(ctx, req)
	if err != nil {
		return fmt.Errorf("failed to submit screenshot result: %w", err)
	}
	if !resp.Success {
		return fmt.Errorf("server rejected the screenshot result submission")
	}
	return nil
}

// SubmitResult submits a job result using the legacy generic endpoint.
//
// Deprecated: Use the category-specific methods instead (SubmitSubdomainsResult,
// SubmitHttpProbeResult, SubmitPortsResult, etc.). The category-specific
// endpoints provide type-safe payloads and are the recommended path forward.
// This method is kept for backward compatibility during worker migration.
func (c *Client) SubmitResult(ctx context.Context, job JobRef, payload *jobsRegistry.DataPayloadResult) error {
	req := &jobsRegistry.JobResultRequest{
		WorkerId: c.WorkerID(),
		Data: &jobsRegistry.UpdateResultDto{
			JobId:         job.ID,
			RunGeneration: job.RunGeneration,
			Data:          payload,
		},
	}

	resp, err := c.jobs.Result(ctx, req)
	if err != nil {
		return fmt.Errorf("failed to submit job result: %w", err)
	}
	if !resp.Success {
		return fmt.Errorf("server rejected the result submission")
	}
	return nil
}
