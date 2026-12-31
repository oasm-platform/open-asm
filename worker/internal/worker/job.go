package worker

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	connectorpb "oasm-worker/internal/gen/connector"
	pb "oasm-worker/internal/gen/jobs_registry"

	"oasm-worker/internal/connector"
	"oasm-worker/internal/execution"
	"oasm-worker/internal/grpcclient"
	"oasm-worker/internal/runtime"
	"oasm-worker/internal/security"
)

// bridgeEntry links a Docker execution back to the originating job.
// Stored in bridge map; accessed by processConnectorJob (Submit time) and
// handleConnectorResult (completion time).
type bridgeEntry struct {
	jobID string
	// claimGen is the run_generation of the claim, echoed on every result.
	claimGen *int32
	category string
	release  func() // semaphore release callback — called only by completion handler
	image    string // image the execution ran (backoff bookkeeping)
	// mask hides the job's secrets in what reaches the logs and Core; nil
	// for a job without secrets.
	mask *security.SecretMasker
	// cancelling is set once a core cancel took this execution to stop it.
	cancelling bool
	// gen is the run of the job this execution runs; set by registerBridge.
	gen runGeneration
}

// claim is what a result of this execution is reported under.
func (e *bridgeEntry) claim() grpcclient.JobRef {
	return grpcclient.JobRef{ID: e.jobID, RunGeneration: e.claimGen}
}

// claimOf is what a result of a claimed job is reported under.
func claimOf(job *pb.Job) grpcclient.JobRef {
	return grpcclient.JobRef{ID: job.GetId(), RunGeneration: job.RunGeneration}
}

var (
	bridgeMu sync.Mutex
	bridge   = make(map[string]*bridgeEntry) // executionID → entry
)

// imageBackoff gates container starts per image. Failures (submit error,
// early exit, connect timeout) push the next allowed start out exponentially
// (min(30s*2^fails, 10m)); success resets the counter. In-memory only — a
// worker restart resets all counters (documented trade-off).
var imageBackoff = execution.NewImageBackoff()

// canRouteUpstream reports whether this worker can route a connector's egress
// through upstream proxies (upstreamCapable). Set once by the startup wiring
// before Connect starts the job poller, never changed afterwards; false
// refuses every job that needs a route.
var canRouteUpstream bool

// upstreamRefusal is the error for a job that needs an upstream route its
// execution path cannot give it.
func upstreamRefusal(job *pb.Job) string {
	tool := job.GetTool()
	if tool == "" {
		if fields := strings.Fields(job.GetCommand()); len(fields) > 0 {
			tool = fields[0]
		} else {
			tool = "this job"
		}
	}
	return tool + " cannot run through upstream proxies"
}

// Timeout constants live in internal/execution/timeouts.go (single source of
// truth): ConnectorConnectTimeout bounds how long a connector job may stay up
// before its container connects back. If the connector never connects (bad
// image, wrong WORKER_GRPC_ADDR/WORKER_TOKEN), the execution is cancelled and
// the job is failed so Core can finalize it.
// ponytail: make this configurable when tuning is needed.
//
// ConnectorCleanupTimeout bounds best-effort post-execution container cleanup.
// The cleanup context MUST be detached from the session context: a worker
// reconnect cancelling the session would abort the docker Stop/Cleanup calls
// immediately and orphan the container.

// wireTimeouts makes an execution stopped at its time limit fail with that
// reason instead of a broken connection.
func wireTimeouts(mgr *execution.Manager, proxy *connector.Proxy) {
	mgr.SetTimeoutHandler(func(execID string, limit time.Duration) {
		// A connector that is done stays done, also when its end is still being
		// handled at the limit.
		if !proxy.HasDone(execID) {
			proxy.SetError(execID, fmt.Sprintf(timeLimitReason+"%s reached", limit))
		}
	})
}

// timeLimitReason starts the error of a job stopped at its time limit.
const timeLimitReason = "job time limit of "

// connectorConnectTimeout is execution.ConnectorConnectTimeout, a variable so
// tests can shorten it. Its timer starts once Submit returns, and Submit
// creates the container, image pull included: a first-time pull, however
// slow, never counts against it.
var connectorConnectTimeout = execution.ConnectorConnectTimeout

// newDetachedCleanupContext returns a context rooted at context.Background
// with a bounded deadline for best-effort container cleanup. Never pass the
// session ctx here — see connectorCleanupTimeout.
func newDetachedCleanupContext() (context.Context, context.CancelFunc) {
	return context.WithTimeout(context.Background(), execution.ConnectorCleanupTimeout)
}

// healthPollInterval is how often the connector-job drain polls container
// health. A var (not const) so tests can shrink it.
var healthPollInterval = 5 * time.Second

// poolWaitBudget is how long a job queued on a full container pool may wait
// without the pool freeing a single slot before it is reported back to Core. It
// does not run while the slots are in use for good reason (Manager.SlotsInUse).
var poolWaitBudget = 10 * time.Minute

// overtakenWaits is after how many pool wait budgets a job that only waits
// because later ones keep taking its room stops the worker from claiming more.
const overtakenWaits = 3

// poolWaitDeadline bounds a job's wait for a container slot by pool progress,
// not total time: a fixed total budget equal to a connector's own timeout
// (nuclei: 600s) failed every job queued behind one full-length scan (#717).
// Each freed slot restarts the budget, so a draining queue of any depth keeps
// waiting while a pool wedged for the whole budget still fails the job.
type poolWaitDeadline struct {
	budget time.Duration
	until  time.Time
	freed  uint64
}

func newPoolWaitDeadline(now time.Time, budget time.Duration) *poolWaitDeadline {
	return &poolWaitDeadline{budget: budget, until: now.Add(budget)}
}

// expired reports whether the budget ran out, given the pool's current
// freed-slot count. A changed count restarts the budget, and so do slots in use.
func (d *poolWaitDeadline) expired(now time.Time, freed uint64, inUse bool) bool {
	if freed != d.freed || inUse {
		d.freed = freed
		d.until = now.Add(d.budget)
	}
	return now.After(d.until)
}

// imageBackoffWaitBudget caps how long a single job waits out an image's
// backoff window before failing once. A var (not const) so tests can shrink it.
var imageBackoffWaitBudget = 5 * time.Minute

// Container log tail budget attached to failure payloads sent to Core.
const (
	tailMaxLines = 100
	tailMaxBytes = 32 * 1024
)

// tailGrace bounds the final log drain after the result stream closes. The
// connector's terminal lines ("execution done", the adapter error) are written
// to stderr just before Done, and Docker delivers them slightly after the
// result stream ends; without this grace the failure payload would miss exactly
// the lines that explain the failure. A var so tests can shrink it.
var tailGrace = 150 * time.Millisecond

// tailBuffer is a bounded ring buffer of container log lines. append drops the
// oldest lines once the budget (100 lines / 32KB) is exceeded.
type tailBuffer struct {
	lines []string
	bytes int
}

func (t *tailBuffer) append(line string) {
	if line == "" {
		return
	}
	if len(line) > tailMaxBytes {
		line = line[:tailMaxBytes]
	}
	t.lines = append(t.lines, line)
	t.bytes += len(line)
	for (t.bytes > tailMaxBytes || len(t.lines) > tailMaxLines) && len(t.lines) > 1 {
		t.bytes -= len(t.lines[0])
		t.lines = t.lines[1:]
	}
}

func (t *tailBuffer) String() string {
	if len(t.lines) == 0 {
		return ""
	}
	return strings.Join(t.lines, "\n")
}

// splitLogChunk splits a log chunk into non-empty lines, trimming \r.
func splitLogChunk(chunk []byte) []string {
	var out []string
	for _, line := range strings.Split(string(chunk), "\n") {
		line = strings.TrimSuffix(line, "\r")
		if line == "" {
			continue
		}
		out = append(out, line)
	}
	return out
}

// processJob runs one already-claimed job.
//
// The caller owns the claim: the poll loop claims a batch up front so it can
// fill every free concurrency slot with a single round-trip, and passing the
// job in keeps this function free of any transport concern.
func processJob(ctx context.Context, job *pb.Job, grpcClient *grpcclient.Client, events chan<- TuiEvent, mgr *execution.Manager, proxy *connector.Proxy, releaseSem func()) (bool, bool) {
	if job == nil || job.GetId() == "" {
		return false, false
	}

	startTime := time.Now()
	cmdStr := job.GetCommand()

	Emit(events, TuiEvent{
		Type:       EventJobStarted,
		JobID:      job.Id,
		Command:    cmdStr,
		AssetID:    job.GetAsset().GetId(),
		AssetValue: job.GetAsset().GetValue(),
	})

	category := job.GetCategory()

	// Connector path: image-based execution via Docker runtime.
	// processJob returns immediately after Submit; cleanup runs asynchronously
	// in handleConnectorResult when the container exits or connector signals Done.
	if img := job.GetImage(); img != "" {
		if mgr != nil {
			return processConnectorJob(ctx, job, grpcClient, events, mgr, proxy, releaseSem, startTime, category)
		}
		// The Docker runtime failed at startup (logged there): report that
		// cause, not the generic no-image refusal below.
		msg := fmt.Sprintf("container engine unavailable on this worker, cannot run %s: check the worker startup log for the Docker error (on native Linux, usually a docker.sock group mismatch)", img)
		Emit(events, TuiEvent{
			Type:     EventJobCompleted,
			JobID:    job.Id,
			Success:  false,
			ErrorMsg: msg,
			Duration: time.Since(startTime),
		})
		submitCategoryError(ctx, grpcClient, events, claimOf(job), category, msg)
		return true, false
	}

	// Every tool, screenshot included, runs as a connector (job.Image): a job
	// without one comes from a core-api older than this worker.
	msg := "job has no connector image: every tool runs as a connector now; upgrade core-api"
	if tool := firstWord(cmdStr); tool != "" {
		msg = fmt.Sprintf("unsupported built-in tool %q: every tool runs as a connector now; upgrade core-api", tool)
	}
	Emit(events, TuiEvent{
		Type:     EventJobCompleted,
		JobID:    job.Id,
		Success:  false,
		ErrorMsg: msg,
		Duration: time.Since(startTime),
	})
	submitCategoryError(ctx, grpcClient, events, claimOf(job), category, msg)
	return true, false
}

// dataItemsRaw joins the items into one JSON array, masking job secrets like
// every other raw result. The items are already valid JSON, so they are
// concatenated, not re-marshalled. Masking works on text, so a secret holding
// quotes or backslashes can break the array: then each item is masked on its
// own and the ones that stop being valid JSON are dropped (counted in dropped).
func dataItemsRaw(items []string, mask *security.SecretMasker) (raw string, dropped int) {
	joined := joinArray(items)
	masked := mask.Mask(joined)
	if masked == joined || json.Valid([]byte(masked)) {
		return masked, 0
	}
	var kept []string
	for _, it := range items {
		if m := mask.Mask(it); json.Valid([]byte(m)) {
			kept = append(kept, m)
		} else {
			dropped++
		}
	}
	return joinArray(kept), dropped
}

// joinArray builds the JSON array in one allocation: it can be many MiB.
func joinArray(items []string) string {
	size := len("[]") + len(items)
	for _, it := range items {
		size += len(it)
	}
	var b strings.Builder
	b.Grow(size)
	b.WriteByte('[')
	for i, it := range items {
		if i > 0 {
			b.WriteByte(',')
		}
		b.WriteString(it)
	}
	b.WriteByte(']')
	return b.String()
}

// dataRaw is dataItemsRaw plus the drop warning.
func dataRaw(log *TuiLogger, jobID string, items []string, mask *security.SecretMasker) string {
	raw, dropped := dataItemsRaw(items, mask)
	if dropped > 0 {
		log.Warning("[%s] dropped %d item(s) that were not valid JSON after masking", jobID, dropped)
	}
	return raw
}

// submitCategoryResult submits the command output to the appropriate category-specific endpoint.
// Falls back to the deprecated generic endpoint for unknown categories.
func submitCategoryResult(ctx context.Context, grpcClient *grpcclient.Client, job grpcclient.JobRef, category string, isError bool, raw string) error {
	// Tool output and cut log lines can hold bytes gRPC refuses to send.
	raw = strings.ToValidUTF8(raw, "\uFFFD")
	switch category {
	case "subdomains":
		return grpcClient.SubmitSubdomainsResult(ctx, job, isError, raw, nil)
	case "http_probe":
		return grpcClient.SubmitHttpProbeResult(ctx, job, isError, raw, nil)
	case "ports_scanner":
		return grpcClient.SubmitPortsResult(ctx, job, isError, raw, nil)
	case "vulnerabilities":
		return grpcClient.SubmitVulnerabilitiesResult(ctx, job, isError, raw, nil)
	case "screenshot":
		return grpcClient.SubmitScreenshotResult(ctx, job, isError, raw)
	case "url_discovery":
		// Per-chunk path (used for errors / partial drains): the connector's
		// URLs travel in the structured payload at finalization, so the raw
		// string is the only thing to forward here.
		return grpcClient.SubmitUrlDiscoveryResult(ctx, job, isError, raw, nil)
	default:
		// Unknown category — use the deprecated generic endpoint
		payload := &pb.DataPayloadResult{
			Error: isError,
			Raw:   &raw,
		}
		return grpcClient.SubmitResult(ctx, job, payload)
	}
}

// cutOffMessage is the outcome of a job the worker's own stop cut off. It is
// not reported: core gives an unfinished job of a stopped worker out again,
// while a failure would use up one of its attempts.
const cutOffMessage = "the worker stopped before the job ended, core starts it again"

// submitCategoryError reports a failed job to the category-specific endpoint
// and returns once core has it (see deliverResult).
func submitCategoryError(ctx context.Context, grpcClient *grpcclient.Client, events chan<- TuiEvent, job grpcclient.JobRef, category, errMsg string) {
	log := NewTuiLogger(events, "Jobs")
	if ctx.Err() != nil {
		log.Info("[%s] %s", job.ID, cutOffMessage)
		return
	}
	if err := deliverResult(ctx, log, job.ID, func(ctx context.Context) error {
		return submitCategoryResult(ctx, grpcClient, job, category, true, errMsg)
	}); err != nil {
		log.ErrorE(fmt.Sprintf("[%s] Failed to submit error", job.ID), err)
	}
}

// findingToVulnerability maps one connector Finding onto the jobs_registry
// Vulnerability model consumed by Core. matched_at becomes the vulnerability's
// affected URL; only the finding timestamp has no counterpart and is dropped.
// A nil finding yields nil (skipped by the caller).
func findingToVulnerability(f *connectorpb.Finding) *pb.Vulnerability {
	if f == nil {
		return nil
	}
	return &pb.Vulnerability{
		Name:             f.GetName(),
		Description:      f.GetDescription(),
		Synopsis:         f.GetSynopsis(),
		Severity:         severityFromString(f.GetSeverity()),
		Tags:             f.GetTags(),
		References:       f.GetReferences(),
		Authors:          f.GetAuthors(),
		AffectedUrl:      f.GetMatchedAt(),
		Ports:            f.GetPorts(),
		CvssScore:        float32(f.GetCvssScore()),
		CvssMetric:       f.GetCvssMetrics(),
		EpssScore:        float32(f.GetEpssScore()),
		VprScore:         float32(f.GetVprScore()),
		CveId:            f.GetCveId(),
		BidId:            f.GetBidId(),
		CweId:            f.GetCweId(),
		CeaId:            f.GetCeaId(),
		Iava:             f.GetIava(),
		Solution:         f.GetSolution(),
		Host:             f.GetHost(),
		IpAddress:        f.GetIp(),
		PublicationDate:  f.GetPublicationDate(),
		ModificationDate: f.GetModificationDate(),

		// Code findings (repository scanners); empty for host scanners.
		FilePath:         f.GetFilePath(),
		LineStart:        f.GetLineStart(),
		LineEnd:          f.GetLineEnd(),
		Commit:           f.GetCommit(),
		PackageName:      f.GetPackageName(),
		InstalledVersion: f.GetInstalledVersion(),
		FixedVersion:     f.GetFixedVersion(),
		Fingerprint:      f.GetFingerprint(),
	}
}

// findingToDiscoveredUrl maps one connector Finding onto the jobs_registry
// DiscoveredUrl model. The gau (url_discovery) adapter encodes the discovered
// URL in Finding.Name (one finding per URL, per the SDK's Finding-only
// contract); a nil finding yields nil (skipped by the caller).
func findingToDiscoveredUrl(f *connectorpb.Finding) *pb.DiscoveredUrl {
	if f == nil {
		return nil
	}
	return &pb.DiscoveredUrl{Url: f.GetName()}
}

// findingTCPPorts extracts the TCP port numbers of a ports_scanner finding,
// whose Ports entries are "tcp/443" (or a bare "443"). Non-TCP entries are
// dropped: Core turns each port into an asset service that HTTP probing
// targets, which a UDP port can never serve.
func findingTCPPorts(f *connectorpb.Finding) []int32 {
	var out []int32
	for _, p := range f.GetPorts() {
		proto, num, found := strings.Cut(p, "/")
		if !found {
			proto, num = "tcp", p
		}
		n, err := strconv.ParseInt(num, 10, 32)
		if !strings.EqualFold(proto, "tcp") || err != nil || n < 1 || n > 65535 {
			continue
		}
		out = append(out, int32(n))
	}
	return out
}

// severityFromString maps the connector's lowercase severity string onto the
// jobs_registry.Severity enum. Unknown values keep the zero value (Core's
// default) — the connector's closed set is info/low/medium/high/critical, and
// the worker must never invent enum values for severities it does not know.
func severityFromString(s string) pb.Severity {
	switch strings.ToLower(s) {
	case "info":
		return pb.Severity_INFO
	case "low":
		return pb.Severity_LOW
	case "medium":
		return pb.Severity_MEDIUM
	case "high":
		return pb.Severity_HIGH
	case "critical":
		return pb.Severity_CRITICAL
	default:
		return pb.Severity_INFO
	}
}

// processConnectorJob submits an image-based job to the Docker runtime via Manager.
// Returns immediately after Submit (fire-and-forget); cleanup runs asynchronously
// in handleConnectorResult when the container exits or connector signals Done.
func processConnectorJob(ctx context.Context, job *pb.Job, grpcClient *grpcclient.Client, events chan<- TuiEvent, mgr *execution.Manager, proxy *connector.Proxy, releaseSem func(), startTime time.Time, category string) (bool, bool) {
	log := NewTuiLogger(events, "Jobs")

	// Map proto Struct → Go map for inputs and config.
	var inputsMap map[string]any
	if in := job.GetInputs(); in != nil {
		inputsMap = in.AsMap()
	}
	var configMap map[string]any
	if c := job.GetConfig(); c != nil {
		configMap = c.AsMap()
	}

	spec := execution.JobSpec{
		Tool:   job.GetTool(),
		Image:  job.GetImage(),
		Inputs: inputsMap,
		Config: configMap,
		JobID:  job.Id,
		// Ownership fingerprint for the oasm.worker_id label — lets the NEXT
		// boot's ReconcileOrphans recognize this worker's own containers.
		WorkerID:     grpcClient.OwnerID(),
		DirectEgress: job.GetDirectEgress(),
		WorkspaceID:  job.GetWorkspaceId(),
		ConfigInband: job.GetConfigInband(),
	}

	// Attach manifest resource limits (scheduling context from core-api) when
	// the job carries them. Legacy jobs / built-in tools omit the fields →
	// nil Limits → Manager runs the container unlimited (CPU=0/Memory=0 in
	// Docker terms), preserving backward compatibility.
	if cpu := job.GetCpu(); cpu != "" || job.GetMemory() != "" {
		spec.Limits = map[string]any{
			execution.JobCPUKey:            cpu,
			execution.JobMemoryKey:         job.GetMemory(),
			execution.JobTimeoutSecondsKey: int(job.GetTimeoutSeconds()),
		}
	}

	// Per-image backoff gate: a prior job for this image failed to launch or
	// the connector never completed it, so the image is cooling down. WAIT out
	// the remaining window instead of reporting a job failure: reporting made
	// Core treat the rejection as a terminal error and requeue the job, so
	// every retry surfaced another spurious "image backing off" failure and
	// burned the job's retry budget. Waiting keeps the job alive and lets it
	// run the moment the window expires, so the UI only ever sees the real
	// outcome of the scan.
	// The wait is bounded by imageBackoffWaitBudget: a permanently broken image
	// fails once at the end instead of holding the concurrency slot forever.
	failBackoff := func(msg string) (bool, bool) {
		log.Warning("[%s] %s", job.Id, msg)
		Emit(events, TuiEvent{
			Type:     EventJobCompleted,
			JobID:    job.Id,
			Success:  false,
			ErrorMsg: msg,
			Duration: time.Since(startTime),
		})
		submitCategoryError(ctx, grpcClient, events, claimOf(job), category, msg)
		return true, false // hadJob=true (job was pulled), caller releases semaphore
	}

	// Until the job is handed to its drain, a core cancel ends startCtx: the
	// waits below and the container create (image pull included) stop, and
	// no container is left running. Core already holds the job as cancelled,
	// so the failure reported for it is discarded; a re-run the cancel caught
	// by mistake fails visibly and is retried.
	startCtx, start, endStart := beginJobStart(ctx, job)
	defer endStart()
	failCancelled := func(reason string) (bool, bool) {
		return failBackoff((&jobCancelledError{reason}).Error())
	}
	if reason, cancelled := jobCancelReason(startCtx); cancelled {
		return failCancelled(reason)
	}

	// A sealed job carries its config and secret inputs encrypted to this
	// worker's key (Job.sealed); they are added to the clear fields only here.
	secrets, openErr := grpcClient.OpenJobSecrets(job)
	if openErr != nil {
		return failBackoff(fmt.Sprintf("cannot open the job secrets: %v (a worker that lost its key must rejoin with a new join key)", openErr))
	}
	for key, value := range secrets.Config {
		if spec.Config == nil {
			spec.Config = map[string]any{}
		}
		spec.Config[key] = value
	}
	for key, value := range secrets.Inputs {
		if spec.Inputs == nil {
			spec.Inputs = map[string]any{}
		}
		spec.Inputs[key] = value
	}

	// Upstream routing: decided before any image backoff wait, pull or
	// container start, so a job that cannot be routed never runs, least of
	// all direct. Delivered proxies require a route even without the flag.
	required := job.GetUpstreamRequired() || len(secrets.Upstream) > 0
	if required {
		switch {
		case len(secrets.Upstream) == 0:
			return failBackoff("upstream proxies required but not delivered")
		case job.GetDirectEgress():
			return failBackoff(upstreamRefusal(job))
		case !canRouteUpstream:
			return failBackoff("this worker cannot route upstream proxies")
		case job.GetWorkspaceId() == "":
			// Egress denies a route without a workspace: the container
			// would run with every connection refused (a false "nothing found").
			return failBackoff("upstream proxies require a workspace")
		}
		spec.Upstream = secrets.Upstream
	}
	// The proxy credentials and header values never reach the connector, but
	// a tool may still echo them (a proxy error, a dumped header): mask them
	// like secrets.
	var proxySecrets []string
	for _, p := range secrets.Upstream {
		proxySecrets = append(proxySecrets, p.Username, p.Password)
		if p.Username != "" || p.Password != "" {
			proxySecrets = append(proxySecrets, base64.StdEncoding.EncodeToString([]byte(p.Username+":"+p.Password)))
		}
		for _, h := range p.Headers {
			proxySecrets = append(proxySecrets, h.Value)
		}
	}

	// Tells the claim loop that this job waits for its image, not for CPU or RAM.
	imageWait := false
	setImageWait := func(now bool) {
		if now != imageWait {
			imageWait = now
			n := -1
			if now {
				n = 1
			}
			mgr.WaitForImage(n)
		}
	}
	defer setImageWait(false)
	// Tells it that the wait is a long one: a scan ahead may take a day.
	stalled := false
	setStalled := func(now bool) {
		if now != stalled {
			stalled = now
			n := -1
			if now {
				n = 1
			}
			mgr.StallJob(job.Tool, n)
		}
	}
	defer setStalled(false)
	// Tells it that jobs claimed later keep taking the room this one needs.
	overtaken := false
	setOvertaken := func(now bool) {
		if now != overtaken {
			overtaken = now
			n := -1
			if now {
				n = 1
			}
			mgr.HoldClaims(n)
		}
	}
	defer setOvertaken(false)
	waitUntil := time.Now().Add(imageBackoffWaitBudget)
	for {
		ok, retryIn := imageBackoff.Allow(spec.Image)
		if ok {
			break
		}
		if time.Now().After(waitUntil) {
			return failBackoff(fmt.Sprintf("image still backing off after %s (image=%s)", imageBackoffWaitBudget, spec.Image))
		}
		setImageWait(true)
		wait := retryIn
		if remaining := time.Until(waitUntil); remaining < wait {
			wait = remaining
		}
		reason := imageBackoff.LastFailureReason(spec.Image)
		if reason == "" {
			reason = "-"
		}
		log.Info("[%s] image backing off, retrying in %s (image=%s, last failure: %s)",
			job.Id, retryIn.Round(time.Second), spec.Image, reason)
		select {
		case <-startCtx.Done():
			if reason, cancelled := jobCancelReason(startCtx); cancelled {
				return failCancelled(reason)
			}
			// Session ended while waiting (worker reconnect/cancel). Finalize as
			// failed on a detached context so Core can re-queue the job.
			return failBackoff(fmt.Sprintf("image backing off, session ended before retry (image=%s)", spec.Image))
		case <-time.After(wait):
		}
	}
	setImageWait(false)

	// Phase 3 replica quota: when every pooled container of this image is
	// busy at the replica cap, Manager refuses with ErrPoolExhausted instead
	// of creating another replica. Back off and retry — the job is NOT
	// failed to Core, the semaphore slot stays held, and imageBackoff is NOT
	// penalized (quota pressure is not an image failure).
	// A freed slot wakes the job; poolRetryDelay is the fallback.
	const poolRetryDelay = 2 * time.Second

	// The pool wait deadline is armed once per job — re-arming it per submit
	// attempt would double the real bound (attempt 0 could burn the whole
	// budget, then attempt 1 would start a fresh one). It restarts only when the
	// pool frees a slot (see poolWaitDeadline).
	poolWait := newPoolWaitDeadline(time.Now(), poolWaitBudget)
	slotWait := newPoolWaitDeadline(time.Now(), poolWaitBudget)
	queuedAt := time.Now()
	requestCut := false

	// The ExecuteJob payload is identical across retries, so build it once.
	inputs := make(map[string]string, len(spec.Inputs))
	for k, v := range spec.Inputs {
		inputs[k] = fmt.Sprintf("%v", v)
	}
	// Connector config profile rides along the ExecuteJob as JSON under
	// "oasm_config": a REUSED container keeps its first-run env (Phase 2), so
	// per-job config must arrive in-band instead. The SDK overrides its
	// OASM_CONFIG env with this payload.
	configFields := map[string]string{}
	if len(spec.Config) > 0 {
		if b, err := json.Marshal(spec.Config); err == nil {
			configFields["oasm_config"] = string(b)
		}
	}

	// Warm-pool reuse acquires an existing container whose connector stream is
	// already live (adopted in Manager.Submit). A send error here means the
	// stream died between acquire and send — the container is unusable, so the
	// whole acquire-bridge-send cycle retries ONCE on a fresh container
	// instead of hanging the job (edge: container killed right after adopt).
	var execID string
	var err error
	var sendErr error
	var resultCh chan connector.ResultMsg
	for attempt := 0; attempt < 2; attempt++ {
		if reason, cancelled := jobCancelReason(startCtx); cancelled {
			return failCancelled(reason)
		}
		slotFreed := mgr.SlotFreed()
		execID, err = mgr.Submit(startCtx, spec)
		for err != nil && errors.Is(err, execution.ErrPoolExhausted) {
			// A per-image cap drains only when this image frees a slot; the node
			// budget drains when any image does.
			imageFreed, nodeFreed := mgr.FreedSlots(spec)
			freed := imageFreed
			nodeFull := errors.Is(err, execution.ErrNodeBudgetExhausted)
			if nodeFull {
				freed = nodeFreed
			}
			setStalled(slotWait.expired(time.Now(), imageFreed, false))
			// Other jobs may fit where a large one has not for long.
			setImageWait(!nodeFull || stalled)
			setOvertaken(nodeFull && time.Since(queuedAt) > overtakenWaits*poolWaitBudget && mgr.Overtaken(spec, queuedAt))
			if poolWait.expired(time.Now(), freed, mgr.SlotsInUse(spec, nodeFull)) {
				// Local scheduling gave up on this job: report it so Core can
				// requeue it, and leave the image alone (a full pool is not an
				// image defect).
				msg := fmt.Sprintf(
					"Submit failed: no free container slot for %s: none freed in %s (%v)",
					spec.Image,
					poolWaitBudget,
					err,
				)
				log.ErrorE(fmt.Sprintf("[%s] %s", job.Id, msg), err)
				Emit(events, TuiEvent{
					Type:     EventJobCompleted,
					JobID:    job.Id,
					Success:  false,
					ErrorMsg: msg,
					Duration: time.Since(startTime),
				})
				submitCategoryError(ctx, grpcClient, events, claimOf(job), category, msg)
				return true, false // hadJob=true (job was pulled), caller releases semaphore
			}
			// Quota pressure is normal queueing, not an incident: the job stays
			// queued in the TUI jobs table and retries silently. Logging it per
			// retry produced one line every 2s per waiting job, which drowned
			// the activity feed for zero added information.
			select {
			case <-startCtx.Done():
				if reason, cancelled := jobCancelReason(startCtx); cancelled {
					return failCancelled(reason)
				}
				// The wait outlived the job context — finalize as failed so Core
				// can re-queue the job elsewhere. Quota pressure is local
				// scheduling, not an image defect, so the image must NOT be
				// indicted here (that would back off every future job).
				msg := fmt.Sprintf("Submit failed: timed out waiting for a pooled container: %v", err)
				log.ErrorE(fmt.Sprintf("[%s] %s", job.Id, msg), err)
				Emit(events, TuiEvent{
					Type:     EventJobCompleted,
					JobID:    job.Id,
					Success:  false,
					ErrorMsg: msg,
					Duration: time.Since(startTime),
				})
				submitCategoryError(ctx, grpcClient, events, claimOf(job), category, msg)
				return true, false // hadJob=true (job was pulled), caller releases semaphore
			case <-slotFreed:
			case <-time.After(poolRetryDelay):
			}
			slotFreed = mgr.SlotFreed()
			execID, err = mgr.Submit(startCtx, spec)
		}
		setStalled(false)
		setImageWait(false)
		setOvertaken(false)
		if err != nil {
			// The cancel aborted the create: no container, and nothing
			// wrong with the image.
			if reason, cancelled := jobCancelReason(startCtx); cancelled {
				return failCancelled(reason)
			}
			// The engine went away under a queued job, which can still run once
			// it is back.
			down := mgr.EngineDown(startCtx)
			if down {
				log.Info("[%s] container engine does not answer, waiting for it", job.Id)
				for until := time.Now().Add(poolWaitBudget); down && time.Now().Before(until); {
					select {
					case <-startCtx.Done():
					case <-time.After(poolRetryDelay):
					}
					down = mgr.EngineDown(startCtx)
				}
				if !down && startCtx.Err() == nil {
					// No slot could free up meanwhile.
					poolWait = newPoolWaitDeadline(time.Now(), poolWaitBudget)
					attempt--
					continue
				}
			} else if !requestCut && runtime.ConnectionLost(err) {
				// It restarted and is back already.
				requestCut = true
				attempt--
				continue
			}
			// A routing refusal is this worker's setup, not the image: backing
			// the image off would delay every other job of it. The same goes
			// for a missing engine and a start that was called off.
			if !down && startCtx.Err() == nil && !errors.Is(err, execution.ErrUpstreamUnroutable) {
				imageBackoff.RecordFailure(spec.Image, err.Error())
			}
			log.ErrorE(fmt.Sprintf("[%s] Failed to submit connector job", job.Id), err)
			Emit(events, TuiEvent{
				Type:     EventJobCompleted,
				JobID:    job.Id,
				Success:  false,
				ErrorMsg: fmt.Sprintf("Submit failed: %v", err),
				Duration: time.Since(startTime),
			})
			// Report the failure to Core so the job is finalized instead of stuck IN_PROGRESS.
			submitCategoryError(ctx, grpcClient, events, claimOf(job), category, fmt.Sprintf("Submit failed: %v", err))
			return true, false // hadJob=true (job was pulled), caller releases semaphore
		}

		// Register proxy channel for streaming results from connector. It
		// comes before the bridge entry: a cancel that finds the entry closes
		// this channel to end the drain.
		resultCh = make(chan connector.ResultMsg, 16)
		proxy.Register(execID, resultCh)

		// Register bridge entry: links executionID → job for result routing.
		// A cancel that came before it found no container to stop, so the
		// execution is killed here, before the connector gets the job.
		if reason, cancelled := registerBridge(execID, &bridgeEntry{
			jobID:    job.Id,
			claimGen: job.RunGeneration,
			category: category,
			release:  releaseSem,
			image:    spec.Image,
			mask:     jobMasker(mgr, execID, spec, proxySecrets),
		}, start); cancelled {
			cleanupCtx, cleanupCancel := newDetachedCleanupContext()
			if err := mgr.Kill(cleanupCtx, execID); err != nil {
				log.ErrorE(fmt.Sprintf("[%s] Failed to stop cancelled execution %s", job.Id, execID), err)
			}
			cleanupCancel()
			proxy.Unregister(execID)
			return failCancelled(reason)
		}

		// Add to activeJobs for metrics tracking.
		activeJobsMu.Lock()
		activeJobs[job.Id] = struct{}{}
		activeJobsMu.Unlock()

		sendErr = proxy.SendExecute(execID, &connectorpb.ExecuteJob{
			ExecutionId: execID,
			JobId:       spec.JobID,
			Tool:        spec.Tool,
			Image:       spec.Image,
			TraceId:     spec.TraceID,
			Inputs:      inputs,
			Config:      configFields,
			Category:    category,
		})
		if sendErr == nil {
			break // delivered (immediately or queued) — hand off to the drain
		}

		// The connector's stream is broken (died on/after adopt). Tear this
		// execution down — Cancel evicts the container from the pool and the
		// proxy — and retry on a fresh container. Never fail the job to Core
		// while a retry is still possible.
		log.ErrorE(fmt.Sprintf("[%s] Failed to send ExecuteJob for exec %s (retrying on a fresh container)", job.Id, execID), sendErr)
		cleanupCtx, cleanupCancel := newDetachedCleanupContext()
		if err := mgr.Cancel(cleanupCtx, execID); err != nil {
			log.ErrorE(fmt.Sprintf("[%s] Failed to cancel broken execution %s", job.Id, execID), err)
		}
		cleanupCancel()
		proxy.Unregister(execID)
		proxy.OnConnectorDown(execID)
		bridgeMu.Lock()
		delete(bridge, execID)
		bridgeMu.Unlock()
		activeJobsMu.Lock()
		delete(activeJobs, job.Id)
		activeJobsMu.Unlock()
	}
	if sendErr != nil {
		// Both attempts produced a container whose stream died before the
		// send — out of options, fail the job.
		msg := fmt.Sprintf("Failed to send ExecuteJob (stream died on reuse): %v", sendErr)
		imageBackoff.RecordFailure(spec.Image, sendErr.Error())
		log.ErrorE(fmt.Sprintf("[%s] %s", job.Id, msg), sendErr)
		Emit(events, TuiEvent{
			Type:     EventJobCompleted,
			JobID:    job.Id,
			Success:  false,
			ErrorMsg: msg,
			Duration: time.Since(startTime),
		})
		submitCategoryError(ctx, grpcClient, events, claimOf(job), category, msg)
		return true, false // hadJob=true (job was pulled), caller releases semaphore
	}

	log.Info("[%s] Connector job submitted: execID=%s image=%s", job.Id, execID, job.GetImage())

	// Start completion handler goroutine — fire-and-forget. It owns the health
	// monitor (Inspect poll), the log tailer (Logs stream), result draining,
	// container cleanup and Core finalization.
	tail := &tailBuffer{}
	go handleConnectorResult(ctx, execID, grpcClient, events, proxy, resultCh, startTime, connectorConnectTimeout, mgr, tail)

	return true, true // hadJob, usedAsync — completion handler releases semaphore
}

// jobMasker hides the job's secrets in text sent back to core. The execution
// token is one of them: it is the password of the proxy URLs in the container's
// environment, so a tool echoing its proxy setting would otherwise carry it
// into a stderr tail. A reused warm container's env still holds its creator's
// token, so that one is hidden too.
func jobMasker(mgr *execution.Manager, execID string, spec execution.JobSpec, extra []string) *security.SecretMasker {
	extra = slices.Clone(extra)
	for _, lookup := range []func(string) (string, bool){mgr.ExecToken, mgr.ContainerToken} {
		if token, ok := lookup(execID); ok {
			extra = append(extra, token, base64.StdEncoding.EncodeToString([]byte("oasm:"+token)))
		}
	}
	return security.NewSecretMasker(spec.Config, spec.Inputs, extra...)
}

// handleConnectorResult drains results from the connector proxy channel,
// submits them to the appropriate category endpoint, and performs cleanup
// when the channel closes (Done message or connector disconnect). If the
// connector never connects within connectTimeout, the execution is cancelled
// (best-effort) and the job is failed so Core can finalize it.
//
// Health monitor + log tailer live INSIDE the drain loop (ticker and Logs
// select cases, not separate goroutines): Done/timeout/crash all break the
// same drain, so there is no monitor/tailer lifecycle to coordinate and no
// orphan goroutine after the job ends.
func handleConnectorResult(ctx context.Context, execID string, grpcClient *grpcclient.Client, events chan<- TuiEvent, proxy *connector.Proxy, resultCh <-chan connector.ResultMsg, startTime time.Time, connectTimeout time.Duration, mgr *execution.Manager, tail *tailBuffer) {
	bridgeMu.Lock()
	entry, ok := bridge[execID]
	bridgeMu.Unlock()
	if !ok {
		return
	}
	defer entry.release()

	log := NewTuiLogger(events, "Jobs")

	// Open the container log stream; the logsCtx is cancelled when the drain
	// exits so the docker read goroutine stops promptly. A nil channel
	// disables the logs select case.
	var logsCh <-chan []byte
	// A stopping worker (ctx ended) leaves a job a moment to finish, and its
	// container is watched until then.
	watchCtx := context.WithoutCancel(ctx)
	if mgr != nil {
		logsCtx, logsCancel := context.WithCancel(watchCtx)
		defer logsCancel()
		ch, err := mgr.Logs(logsCtx, execID)
		if err != nil {
			log.ErrorE(fmt.Sprintf("[%s] Failed to open container logs for %s", entry.jobID, execID), err)
		} else {
			logsCh = ch
		}
	}

	// Health poll: nil channel disables the case when no manager (unit tests).
	var healthC <-chan time.Time
	type inspectAnswer struct {
		res runtime.InspectResult
		err error
	}
	inspected := make(chan inspectAnswer, 1)
	inspecting := false // one check at a time
	if mgr != nil {
		h := time.NewTicker(healthPollInterval)
		defer h.Stop()
		healthC = h.C
	}

	// Connect timeout: applies ONLY while the connector has not connected. The
	// registration signal disables it — a long legitimate scan that connected
	// fine must never be failed mid-run because it outlived the timeout.
	regCh := proxy.WaitRegistered(execID)
	timer := time.NewTimer(connectTimeout)
	defer timer.Stop()
	// timerC is nil once the connector registers; a nil channel disables the
	// timeout case for the rest of the drain.
	var timerC <-chan time.Time = timer.C
	submittedAny := false

	// Accumulated structured findings for the vulnerabilities, url_discovery
	// and ports_scanner categories: chunks are aggregated and submitted ONCE at
	// drain end (see finalization below). Other categories keep the per-chunk
	// raw path.
	var vulns []*pb.Vulnerability
	var urls []*pb.DiscoveredUrl
	var ports []int32
	// Structured subdomains / http_probe items (Finding.Data, one JSON object
	// each), submitted once at drain end as a JSON array in raw.
	var dataItems []string
	// dataBytes is the length of dataItems joined as a JSON array ("[" plus
	// each item and its trailing "," or "]").
	dataBytes := 1
	// The last non-empty payload of a single-data category (screenshot; see
	// singleDataPayload), submitted once at drain end.
	var singleData string
	mode := resultModeFor(entry.category)
	// chunkErr is why core did not take a chunk of a category sent as it arrives.
	var chunkErr error
	// resultOversized marks a job failed for its result size: the connector
	// worked, so the image is not backed off.
	resultOversized := false
	// failOversized stops a scan whose result Core would reject: truncating it
	// would pass a partial result off as complete.
	failOversized := func(reason string) {
		resultOversized = true
		log.Warning("[%s] %s exec=%s", entry.jobID, reason, execID)
		proxy.SetError(execID, reason)
		if mgr != nil {
			cleanupCtx, cancel := newDetachedCleanupContext()
			if err := mgr.Cancel(cleanupCtx, execID); err != nil {
				log.ErrorE(fmt.Sprintf("[%s] Failed to cancel connector execution %s", entry.jobID, execID), err)
			}
			cancel()
		}
		proxy.OnConnectorDown(execID)
	}

	// Drain results from connector until channel closes (Done or disconnect)
	// or the connector fails to connect within connectTimeout.
drain:
	for {
		select {
		case msg, ok := <-resultCh:
			if !ok {
				break drain
			}
			submittedAny = true
			if entry.category == "vulnerabilities" {
				for _, f := range msg.Findings {
					if v := findingToVulnerability(f); v != nil {
						vulns = append(vulns, v)
					}
				}
				// Per-chunk log kept (bytes + findings count) even though the
				// submission itself is deferred to the single drain-end call.
				log.Info("[%s] connector result chunk: exec=%s bytes=%d findings=%d", entry.jobID, execID, len(msg.Data), len(msg.Findings))
			} else if entry.category == "url_discovery" {
				for _, f := range msg.Findings {
					if u := findingToDiscoveredUrl(f); u != nil {
						urls = append(urls, u)
					}
				}
				// Same aggregation contract as vulnerabilities: per-chunk log
				// only, the single submission happens at drain end below.
				log.Info("[%s] connector result chunk: exec=%s bytes=%d urls=%d", entry.jobID, execID, len(msg.Data), len(msg.Findings))
			} else if entry.category == "ports_scanner" {
				// Core persists only the structured port list for a connector;
				// the raw chunk alone would leave the asset with no services.
				for _, f := range msg.Findings {
					ports = append(ports, findingTCPPorts(f)...)
				}
				log.Info("[%s] connector result chunk: exec=%s bytes=%d ports=%d", entry.jobID, execID, len(msg.Data), len(msg.Findings))
			} else if mode == resultSingleData {
				payload, dropped := singleDataPayload(msg)
				if len(payload) > maxSingleDataBytes {
					singleData = ""
					failOversized(fmt.Sprintf("%s connector result exceeds %d MiB", entry.category, maxSingleDataBytes>>20))
					break drain
				}
				// Each chunk replaces the previous one; an empty chunk (e.g. a
				// progress message) must not erase a payload already received.
				if payload != "" {
					singleData = payload
				}
				if dropped > 0 {
					log.Warning("[%s] connector result chunk: dropped %d %s finding(s); this category keeps one payload exec=%s", entry.jobID, dropped, entry.category, execID)
				}
				log.Info("[%s] connector result chunk: exec=%s bytes=%d", entry.jobID, execID, len(payload))
			} else if mode == resultDataArray {
				empty, invalid := 0, 0
				for _, f := range msg.Findings {
					switch d := f.GetData(); {
					case d == "":
						empty++
					case !json.Valid([]byte(d)):
						invalid++
					case dataBytes+len(d)+1 > maxDataRawBytes:
						resultOversized = true
					default:
						dataItems = append(dataItems, d)
						dataBytes += len(d) + 1
					}
				}
				if resultOversized {
					dataItems = nil
					failOversized(fmt.Sprintf("structured connector result exceeds %d MiB", maxDataRawBytes>>20))
					break drain
				}
				if empty > 0 {
					log.Debug("[%s] connector result chunk: dropped %d %s finding(s) with empty data", entry.jobID, empty, entry.category)
				}
				if invalid > 0 {
					log.Warning("[%s] connector result chunk: dropped %d %s finding(s) with malformed JSON data", entry.jobID, invalid, entry.category)
				}
				log.Info("[%s] connector result chunk: exec=%s bytes=%d items=%d", entry.jobID, execID, len(msg.Data), len(msg.Findings))
			} else if err := deliverResult(ctx, log, entry.jobID, func(ctx context.Context) error {
				return submitCategoryResult(ctx, grpcClient, entry.claim(), entry.category, false, entry.mask.Mask(string(msg.Data)))
			}); err != nil {
				chunkErr = err
				log.ErrorE(fmt.Sprintf("[%s] Failed to submit connector result", entry.jobID), err)
			} else {
				log.Info("[%s] connector result submitted: exec=%s bytes=%d", entry.jobID, execID, len(msg.Data))
			}
		case chunk, ok := <-logsCh:
			// Checked after the read: what the next job logs in this container
			// must not end up in this job's log or error.
			if !ok || mgr.HandedBack(execID) {
				logsCh = nil
				continue
			}
			if tail != nil {
				// Log line budget: also keep the raw line in the per-exec tail.
				for _, line := range splitLogChunk(chunk) {
					line = entry.mask.Mask(line)
					tail.append(line)
					log.Info("[%s] container: %s", entry.jobID, line)
				}
			}
		case <-healthC:
			// Health monitor: a container that crashed (exit != 0), turned
			// unhealthy, or exited before the connector delivered Done is a
			// startup failure — cancel the container on a detached context,
			// fail the job (the finalization attaches the log tail), and drop the pending
			// ExecuteJob. Exit-0 after Done is not a failure (connector
			// finished; the drain will break on channel close).
			if mgr == nil {
				continue
			}
			// Phase 2: a REUSED container between executions is intentionally
			// idle (its prior job finished, the next has not been sent yet) —
			// the container is NOT doing anything, so skip health checks until
			// an execution is in flight.
			if inspecting || mgr.IsIdle(execID) {
				continue
			}
			inspecting = true
			// The engine can take long, and the results must be read meanwhile.
			go func() {
				res, err := mgr.Inspect(watchCtx, execID)
				inspected <- inspectAnswer{res, err}
			}()
		case a := <-inspected:
			inspecting = false
			res, gone := a.res, runtime.IsNotFound(a.err)
			if a.err != nil && !gone || mgr.IsIdle(execID) {
				continue // transient inspect error, or the job ended: next tick
			}
			var reason string
			switch {
			case gone && proxy.HasDone(execID):
				continue // removed after the job, whose results are still read
			case gone:
				reason = "container is gone"
			case res.Health == "unhealthy":
				reason = fmt.Sprintf("container unhealthy (health=%s)", res.Health)
			case !res.Running && proxy.HasDone(execID):
				continue // the job was over, whatever the process ended with
			case !res.Running && res.ExitCode != 0:
				reason = fmt.Sprintf("container exited early with code %d", res.ExitCode)
			case !res.Running:
				reason = "container exited before connector completed"
			default:
				continue
			}
			log.Warning("[%s] connector startup failure: %s exec=%s", entry.jobID, reason, execID)
			if gone {
				proxy.SetConnectorError(execID, reason) // the time limit may have removed it
			} else {
				proxy.SetError(execID, reason)
			}
			cleanupCtx, cancel := newDetachedCleanupContext()
			if err := mgr.Cancel(cleanupCtx, execID); err != nil {
				log.ErrorE(fmt.Sprintf("[%s] Failed to cancel connector execution %s", entry.jobID, execID), err)
			}
			cancel()
			// Closes resultCh; the drain still reads what came before.
			proxy.OnConnectorDown(execID)
			healthC = nil
		case <-regCh:
			// Connector connected: the connect timeout no longer applies. Nil
			// channels disable both cases; the closed regCh is always ready and
			// would spin this loop until the job ends.
			regCh = nil
			timer.Stop()
			timerC = nil
		case <-timerC:
			// Connector never connected: cancel the container (best-effort,
			// still terminal on failure) and fail the job. OnConnectorDown
			// deletes the result channel before closing it, which breaks the
			// drain. Cleanup runs on a detached context: the session ctx may
			// already be cancelled (worker reconnect) and would abort
			// Stop/Cleanup, orphaning the container.
			timeoutMsg := fmt.Sprintf("connector did not connect within %s (check image, WORKER_GRPC_ADDR, WORKER_TOKEN)", connectTimeout)
			if mgr != nil {
				cleanupCtx, cancel := newDetachedCleanupContext()
				if err := mgr.Cancel(cleanupCtx, execID); err != nil {
					log.ErrorE(fmt.Sprintf("[%s] Failed to cancel connector execution %s", entry.jobID, execID), err)
				}
				cancel()
			}
			proxy.SetError(execID, timeoutMsg)
			proxy.OnConnectorDown(execID)
			break drain
		}
	}

	// Channel closed: connector finished (Done) or disconnected.
	// Cleanup and release resources.
	activeJobsMu.Lock()
	delete(activeJobs, entry.jobID)
	activeJobsMu.Unlock()

	bridgeMu.Lock()
	cancelledByCore := entry.cancelling
	delete(bridge, execID)
	bridgeMu.Unlock()

	proxy.Unregister(execID)

	// Drain the connector's last log lines before finalizing: the terminal
	// trace (execution identity, progress, the adapter error) is written to
	// stderr immediately before Done and reaches Docker just after the result
	// stream closes. Bounded by tailGrace. Before the Release below: from then on
	// the container's log is the next job's.
	if tail != nil && logsCh != nil && !mgr.HandedBack(execID) {
		grace := time.NewTimer(tailGrace)
		graceC := grace.C
	finalTail:
		for {
			select {
			case chunk, ok := <-logsCh:
				if !ok || mgr.HandedBack(execID) {
					break finalTail
				}
				for _, line := range splitLogChunk(chunk) {
					tail.append(entry.mask.Mask(line))
				}
			case <-graceC:
				break finalTail
			}
		}
		grace.Stop()
	}

	// Best-effort container cleanup on a detached context (see
	// newDetachedCleanupContext): the connector already finished or dropped,
	// so the container must be removed even when the session ctx was
	// cancelled by a reconnect. The bridge / activeJobs / proxy cleanup above
	// and the finalization below must not depend on this succeeding.
	// Phase 2: Release routes internally — pooled mode hands the container
	// back to the pool idle (no Cleanup, stays alive for the next execution);
	// legacy 1:1 mode runs the immediate Cleanup below.
	if mgr != nil {
		cleanupCtx, cancel := newDetachedCleanupContext()
		if err := mgr.Release(cleanupCtx, execID); err != nil {
			log.ErrorE(fmt.Sprintf("[%s] Failed to clean up connector execution %s", entry.jobID, execID), err)
		}
		cancel()
	}
	// Drop any ExecuteJob still queued for this execution (connector never
	// registered before finishing/dropping). Idempotent when the server-side
	// OnConnectorDown already ran.
	proxy.OnConnectorDown(execID)

	// Check if connector reported an error via Done message.
	errMsg, hasError := proxy.PopError(execID)
	errMsg = entry.mask.Mask(errMsg)
	hadDone := proxy.PopDone(execID)

	// A stop imposed by the PLATFORM (worker timeout cancel, container kill,
	// stream death, worker restart) after results already arrived is not a
	// tool failure: the findings are real, the platform ended the scan. An
	// error result carries no payload to Core, so reporting one here would
	// discard every finding the connector already streamed — deliver them as
	// a success instead and record the reason in the log. With zero results
	// the same stop stays a failure: nothing to preserve, reason still
	// matters (e.g. "did not connect within 5m0s").
	cutOff := !hadDone && ctx.Err() != nil
	partialOK := !cutOff && (hasError || !hadDone) && (len(vulns) > 0 || len(urls) > 0 || len(ports) > 0 || len(dataItems) > 0 || singleData != "")

	results := len(vulns) + len(urls) + len(ports) + len(dataItems)
	// collectedRaw is built once: it can be large and a delivery may repeat.
	collectedRaw := sync.OnceValue(func() string {
		switch mode {
		case resultSingleData:
			// The last non-empty payload; "" when the connector sent none.
			return maskSingleData(entry.mask, singleData)
		case resultDataArray:
			raw := dataRaw(log, entry.jobID, dataItems, entry.mask)
			dataItems = nil // its text is in raw now: free it before the send
			return raw
		default:
			return ""
		}
	})
	claim := entry.claim()
	// submitCollected sends what the drain gathered as a successful result.
	submitCollected := func(ctx context.Context) error {
		switch entry.category {
		case "vulnerabilities":
			// raw is "" per contract: findings travel in the structured payload.
			return grpcClient.SubmitVulnerabilitiesResult(ctx, claim, false, "", vulns)
		case "url_discovery":
			return grpcClient.SubmitUrlDiscoveryResult(ctx, claim, false, "", urls)
		case "ports_scanner":
			return grpcClient.SubmitPortsResult(ctx, claim, false, "", ports)
		default:
			return submitCategoryResult(ctx, grpcClient, claim, entry.category, false, collectedRaw())
		}
	}

	// The job's outcome is sent exactly once: a success carries everything
	// collected, also when that is nothing.
	succeeded := false
	var submit func(context.Context) error
	switch {
	case cutOff:
		errMsg = cutOffMessage
	case partialOK:
		// Platform stopped a scan that had already produced results: submit
		// them as a success so Core persists them (its error path would drop
		// the payload) and the job is not marked failed.
		reason := errMsg
		if reason == "" {
			reason = "connector disconnected before Done"
		}
		log.Warning("[%s] Connector stopped early (%s): submitting what it collected so far", entry.jobID, reason)
		claim.PartialReason = strings.ToValidUTF8(reason, "\uFFFD")
		succeeded, submit = true, submitCollected
	case hasError && errMsg != "", !hadDone:
		if errMsg == "" {
			errMsg = "connector disconnected before Done"
		}
		// Attach the connector's own container log tail to the failure. Those
		// lines are the SDK's tracing output (execution/job identity, inputs,
		// progress, error) and they are the only record of WHY the job failed
		// once the container is gone — without this the platform stores the
		// Done string alone and the evidence never leaves the worker.
		failMsg := errMsg
		if tail != nil && tail.String() != "" {
			failMsg += "\n--- container logs (last " + fmt.Sprintf("%d lines) ---", tailMaxLines) + "\n" + tail.String()
			log.Warning("[%s] container logs for failed job %s (last %d lines):\n%s", entry.jobID, execID, tailMaxLines, tail.String())
		}
		submit = func(ctx context.Context) error {
			return submitCategoryResult(ctx, grpcClient, entry.claim(), entry.category, true, failMsg)
		}
	case mode == resultTyped && submittedAny && !aggregated(entry.category):
		// Every chunk was already sent as it arrived.
		succeeded = true
	default:
		succeeded, submit = true, submitCollected
	}

	deliveryErr := chunkErr
	if submit != nil {
		deliveryErr = deliverResult(ctx, log, entry.jobID, submit)
	}
	if deliveryErr != nil {
		log.ErrorE(fmt.Sprintf("[%s] Failed to submit the result", entry.jobID), deliveryErr)
		if errMsg == "" {
			errMsg = deliveryFailure(deliveryErr)
		}
		// Core refused the result, not the job: without a failure report the
		// job would stay in progress for as long as this worker is connected.
		if succeeded {
			submitCategoryError(ctx, grpcClient, events, entry.claim(), entry.category, deliveryFailure(deliveryErr))
		}
		succeeded = false
	}

	// Terminal lifecycle line: execution identity + outcome + duration. Only
	// now, as a result core never got is no success.
	errDetail := errMsg
	if errDetail == "" {
		errDetail = "-"
	}
	finishedMsg := fmt.Sprintf("[%s] connector job finished: exec=%s success=%t error=%s duration=%s results=%d",
		entry.jobID, execID, succeeded, errDetail, time.Since(startTime), results)
	if succeeded {
		log.Success("%s", finishedMsg)
	} else {
		log.Warning("%s", finishedMsg)
	}
	Emit(events, TuiEvent{
		Type:     EventJobCompleted,
		JobID:    entry.jobID,
		Success:  succeeded,
		ErrorMsg: errMsg,
		Duration: time.Since(startTime),
	})

	// Per-image backoff bookkeeping: the image is indicted only when the
	// connector never reached Done AND delivered nothing (crash, stream death
	// before any result) — that is an image/pool problem. A Done carrying an
	// error means the connector ran fine and the failure belongs to the job
	// target (e.g. wpscan "scan aborted: not WordPress"), so the image must
	// not be penalised; likewise a platform-side stop that still delivered
	// findings (partialOK) proved the image works — indicting it after a long
	// legitimate scan would fail every future job for that image.
	// Fail-fast jobs never reach this point (no exec). A scan core cancelled
	// was killed before it could send Done: that says nothing about the image,
	// and neither does one that ran until its time limit.
	timedOut := !hadDone && strings.HasPrefix(errMsg, timeLimitReason)
	if entry.image != "" && !cancelledByCore && !cutOff && !timedOut {
		if !hadDone && !partialOK && !resultOversized {
			reason := errMsg
			if reason == "" {
				reason = "connector disconnected before Done"
			}
			imageBackoff.RecordFailure(entry.image, reason)
		} else {
			imageBackoff.RecordSuccess(entry.image)
		}
	}
}

// firstWord is the command name of a shell command line, for error messages.
func firstWord(cmd string) string {
	if f := strings.Fields(cmd); len(f) > 0 {
		return f[0]
	}
	return ""
}
