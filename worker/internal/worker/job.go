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

	"github.com/go-rod/rod"

	"oasm-worker/internal/connector"
	"oasm-worker/internal/execution"
	"oasm-worker/internal/grpcclient"
	"oasm-worker/internal/security"
)

// bridgeEntry links a Docker execution back to the originating job.
// Stored in bridge map; accessed by processConnectorJob (Submit time) and
// handleConnectorResult (completion time).
type bridgeEntry struct {
	jobID    string
	category string
	release  func() // semaphore release callback — called only by completion handler
	image    string // image the execution ran (backoff bookkeeping)
	// mask hides the job's secrets in what reaches the logs and Core; nil
	// for a job without secrets.
	mask *security.SecretMasker
}

var (
	bridgeMu sync.Mutex
	bridge   = make(map[string]*bridgeEntry) // executionID → entry
)

// findExecutionByJob resolves the execution currently running a job.
//
// core-api correlates a cancellation by jobId — it owns no execution id — so the
// mapping lives here, in the bridge map, which every in-flight execution is
// registered in. Connector (container) jobs only: a legacy in-process job has no
// bridge entry, so cancelling one is a no-op and it ends on its own.
func findExecutionByJob(jobID string) (string, bool) {
	bridgeMu.Lock()
	defer bridgeMu.Unlock()
	for execID, entry := range bridge {
		if entry != nil && entry.jobID == jobID {
			return execID, true
		}
	}
	return "", false
}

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
// without the pool freeing a single slot before it is reported back to Core.
const poolWaitBudget = 10 * time.Minute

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
// freed-slot count. A changed count restarts the budget.
func (d *poolWaitDeadline) expired(now time.Time, freed uint64) bool {
	if freed != d.freed {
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
func processJob(ctx context.Context, job *pb.Job, grpcClient *grpcclient.Client, getBrowser func() (*rod.Browser, error), events chan<- TuiEvent, mgr *execution.Manager, proxy *connector.Proxy, releaseSem func()) (bool, bool) {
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
		// The Docker runtime failed at startup (logged there); the legacy path
		// would only report a missing command and hide that cause.
		msg := fmt.Sprintf("container engine unavailable on this worker, cannot run %s: check the worker startup log for the Docker error (on native Linux, usually a docker.sock group mismatch)", img)
		Emit(events, TuiEvent{
			Type:     EventJobCompleted,
			JobID:    job.Id,
			Success:  false,
			ErrorMsg: msg,
			Duration: time.Since(startTime),
		})
		submitCategoryError(ctx, grpcClient, events, job.Id, category, msg)
		return true, false
	}

	// The legacy built-in path (jobs without an image, today only the old
	// "screenshot" command) runs on the worker host, outside the egress
	// proxy, so it can never be routed upstream. The flag alone decides here:
	// core sets upstream_required exactly when it delivers proxies, and these
	// jobs never carry sealed secrets.
	if job.GetUpstreamRequired() {
		msg := upstreamRefusal(job)
		Emit(events, TuiEvent{
			Type:     EventJobCompleted,
			JobID:    job.Id,
			Success:  false,
			ErrorMsg: msg,
			Duration: time.Since(startTime),
		})
		submitCategoryError(ctx, grpcClient, events, job.Id, category, msg)
		return true, false
	}

	// Legacy path: command-based execution (screenshot only).
	activeJobsMu.Lock()
	activeJobs[job.Id] = struct{}{}
	activeJobsMu.Unlock()

	var completed bool
	defer func() {
		activeJobsMu.Lock()
		delete(activeJobs, job.Id)
		activeJobsMu.Unlock()
		if !completed {
			completed = true
			Emit(events, TuiEvent{
				Type:     EventJobCompleted,
				JobID:    job.Id,
				Success:  true,
				Duration: time.Since(startTime),
			})
		}
	}()

	if cmdStr == "" {
		completed = true
		Emit(events, TuiEvent{
			Type:     EventJobCompleted,
			JobID:    job.Id,
			Success:  false,
			ErrorMsg: "No command provided by Core",
			Duration: time.Since(startTime),
		})
		submitCategoryError(ctx, grpcClient, events, job.Id, category, "No command provided by Core")
		return true, false
	}

	NewTuiLogger(events, "Jobs").Info("[%s] Executing: %s (category: %s)", job.Id, cmdStr, category)

	if after, ok := strings.CutPrefix(cmdStr, "screenshot "); ok {
		url := strings.TrimSpace(after)

		browser, err := getBrowser()
		if err != nil {
			completed = true
			Emit(events, TuiEvent{
				Type:          EventActivity,
				Source:        "Jobs",
				ActivityLevel: "warning",
				Message:       fmt.Sprintf("Screenshot failed (browser init): %v", err),
			})
			Emit(events, TuiEvent{
				Type:     EventJobCompleted,
				JobID:    job.Id,
				Success:  false,
				ErrorMsg: fmt.Sprintf("Screenshot error (browser init): %v", err),
				Duration: time.Since(startTime),
			})
			submitCategoryError(ctx, grpcClient, events, job.Id, category, fmt.Sprintf("Screenshot error (browser init): %v", err))
			return true, false
		}
		base64Image, err := TakeScreenshotBase64(ctx, browser, url)
		if err != nil {
			// A page that will not render is the TARGET's condition, not the
			// tool's failure, so this must not fail the job. Report an empty
			// screenshot and let it complete: core's screenshot adapter returns
			// early on an empty image, so nothing is written. The reason stays
			// on the worker's activity log for diagnosis.
			completed = true
			Emit(events, TuiEvent{
				Type:          EventActivity,
				Source:        "Jobs",
				ActivityLevel: "warning",
				Message:       fmt.Sprintf("Screenshot skipped (%s): %s", formatURL(url), trimRodStack(err.Error())),
			})

			emptyPayload, marshalErr := emptyScreenshotPayload(url)
			if marshalErr != nil {
				Emit(events, TuiEvent{
					Type:     EventJobCompleted,
					JobID:    job.Id,
					Success:  false,
					ErrorMsg: fmt.Sprintf("Screenshot error: %v", marshalErr),
					Duration: time.Since(startTime),
				})
				submitCategoryError(ctx, grpcClient, events, job.Id, category, fmt.Sprintf("Screenshot error: %v", marshalErr))
				return true, false
			}

			if submitErr := submitCategoryResult(ctx, grpcClient, job.Id, category, false, emptyPayload); submitErr != nil {
				// Reporting the empty result is an infrastructure concern — if
				// the submission itself fails the job genuinely did not finish.
				NewTuiLogger(events, "Jobs").ErrorE(fmt.Sprintf("[%s] Failed to submit empty screenshot result", job.Id), submitErr)
				Emit(events, TuiEvent{
					Type:     EventJobCompleted,
					JobID:    job.Id,
					Success:  false,
					ErrorMsg: submitErr.Error(),
					Duration: time.Since(startTime),
				})
				return true, false
			}

			Emit(events, TuiEvent{
				Type:     EventJobCompleted,
				JobID:    job.Id,
				Success:  true,
				Duration: time.Since(startTime),
			})
			return true, false
		}

		resultData := struct {
			Screenshot string `json:"screenshot"`
			URL        string `json:"url"`
		}{
			Screenshot: base64Image,
			URL:        formatURL(url),
		}

		jsonBytes, err := json.Marshal(resultData)
		if err != nil {
			completed = true
			Emit(events, TuiEvent{
				Type:          EventActivity,
				Source:        "Jobs",
				ActivityLevel: "error",
				Message:       fmt.Sprintf("JSON marshal failed: %v", err),
			})
			Emit(events, TuiEvent{
				Type:     EventJobCompleted,
				JobID:    job.Id,
				Success:  false,
				ErrorMsg: fmt.Sprintf("JSON error: %v", err),
				Duration: time.Since(startTime),
			})
			submitCategoryError(ctx, grpcClient, events, job.Id, category, fmt.Sprintf("JSON error: %v", err))
			return true, false
		}

		if submitErr := submitCategoryResult(ctx, grpcClient, job.Id, category, false, string(jsonBytes)); submitErr != nil {
			completed = true
			NewTuiLogger(events, "Jobs").ErrorE(fmt.Sprintf("[%s] Failed to submit screenshot result", job.Id), submitErr)
			Emit(events, TuiEvent{
				Type:     EventJobCompleted,
				JobID:    job.Id,
				Success:  false,
				ErrorMsg: submitErr.Error(),
				Duration: time.Since(startTime),
			})
			return true, false
		}
		return true, false
	}

	// subfinder, httpx and naabu run as connectors (job.Image); screenshot is
	// the only built-in left, so any other command is a core/worker mismatch.
	completed = true
	msg := fmt.Sprintf("unsupported built-in tool %q: subfinder, httpx and naabu run as connectors now; upgrade core-api", firstWord(cmdStr))
	Emit(events, TuiEvent{
		Type:     EventJobCompleted,
		JobID:    job.Id,
		Success:  false,
		ErrorMsg: msg,
		Duration: time.Since(startTime),
	})
	submitCategoryError(ctx, grpcClient, events, job.Id, category, msg)
	return true, false
}

// dataItemsRaw joins the items into one JSON array, masking job secrets like
// every other raw result. The items are already valid JSON, so they are
// concatenated, not re-marshalled. Masking works on text, so a secret holding
// quotes or backslashes can break the array: then each item is masked on its
// own and the ones that stop being valid JSON are dropped (counted in dropped).
func dataItemsRaw(items []json.RawMessage, mask *security.SecretMasker) (raw string, dropped int) {
	join := func(parts []string) string { return "[" + strings.Join(parts, ",") + "]" }
	parts := make([]string, len(items))
	for i, it := range items {
		parts[i] = string(it)
	}
	if masked := mask.Mask(join(parts)); json.Valid([]byte(masked)) {
		return masked, 0
	}
	kept := parts[:0]
	for _, p := range parts {
		if m := mask.Mask(p); json.Valid([]byte(m)) {
			kept = append(kept, m)
		} else {
			dropped++
		}
	}
	return join(kept), dropped
}

// dataRaw is dataItemsRaw plus the drop warning.
func dataRaw(log *TuiLogger, jobID string, items []json.RawMessage, mask *security.SecretMasker) string {
	raw, dropped := dataItemsRaw(items, mask)
	if dropped > 0 {
		log.Warning("[%s] dropped %d item(s) that were not valid JSON after masking", jobID, dropped)
	}
	return raw
}

// submitCategoryResult submits the command output to the appropriate category-specific endpoint.
// Falls back to the deprecated generic endpoint for unknown categories.
func submitCategoryResult(ctx context.Context, grpcClient *grpcclient.Client, jobID, category string, isError bool, raw string) error {
	switch category {
	case "subdomains":
		return grpcClient.SubmitSubdomainsResult(ctx, jobID, isError, raw, nil)
	case "http_probe":
		return grpcClient.SubmitHttpProbeResult(ctx, jobID, isError, raw, nil)
	case "ports_scanner":
		return grpcClient.SubmitPortsResult(ctx, jobID, isError, raw, nil)
	case "vulnerabilities":
		return grpcClient.SubmitVulnerabilitiesResult(ctx, jobID, isError, raw, nil)
	case "screenshot":
		return grpcClient.SubmitScreenshotResult(ctx, jobID, isError, raw)
	case "url_discovery":
		// Per-chunk path (used for errors / partial drains): the connector's
		// URLs travel in the structured payload at finalization, so the raw
		// string is the only thing to forward here.
		return grpcClient.SubmitUrlDiscoveryResult(ctx, jobID, isError, raw, nil)
	default:
		// Unknown category — use the deprecated generic endpoint
		payload := &pb.DataPayloadResult{
			Error: isError,
			Raw:   &raw,
		}
		return grpcClient.SubmitResult(ctx, jobID, payload)
	}
}

// submitCategoryError submits an error to the appropriate category-specific endpoint.
func submitCategoryError(ctx context.Context, grpcClient *grpcclient.Client, events chan<- TuiEvent, jobID, category, errMsg string) {
	if submitErr := submitCategoryResult(ctx, grpcClient, jobID, category, true, errMsg); submitErr != nil {
		NewTuiLogger(events, "Jobs").ErrorE(fmt.Sprintf("[%s] Failed to submit error", jobID), submitErr)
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
		cleanupCtx, cleanupCancel := newDetachedCleanupContext()
		submitCategoryError(cleanupCtx, grpcClient, events, job.Id, category, msg)
		cleanupCancel()
		return true, false // hadJob=true (job was pulled), caller releases semaphore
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

	waitUntil := time.Now().Add(imageBackoffWaitBudget)
	for {
		ok, retryIn := imageBackoff.Allow(spec.Image)
		if ok {
			break
		}
		if time.Now().After(waitUntil) {
			return failBackoff(fmt.Sprintf("image still backing off after %s (image=%s)", imageBackoffWaitBudget, spec.Image))
		}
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
		case <-ctx.Done():
			// Session ended while waiting (worker reconnect/cancel). Finalize as
			// failed on a detached context so Core can re-queue the job.
			return failBackoff(fmt.Sprintf("image backing off, session ended before retry (image=%s)", spec.Image))
		case <-time.After(wait):
		}
	}

	// Phase 3 replica quota: when every pooled container of this image is
	// busy at the replica cap, Manager refuses with ErrPoolExhausted instead
	// of creating another replica. Back off and retry — the job is NOT
	// failed to Core, the semaphore slot stays held, and imageBackoff is NOT
	// penalized (quota pressure is not an image failure).
	// poolRetryDelay is how often a queued job re-asks for a container slot.
	const poolRetryDelay = 2 * time.Second

	// The pool wait deadline is armed once per job — re-arming it per submit
	// attempt would double the real bound (attempt 0 could burn the whole
	// budget, then attempt 1 would start a fresh one). It restarts only when the
	// pool frees a slot (see poolWaitDeadline).
	poolWait := newPoolWaitDeadline(time.Now(), poolWaitBudget)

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
		execID, err = mgr.Submit(ctx, spec)
		for err != nil && errors.Is(err, execution.ErrPoolExhausted) {
			// A per-image cap drains only when this image frees a slot; the node
			// budget drains when any image does.
			imageFreed, nodeFreed := mgr.FreedSlots(spec)
			freed := imageFreed
			if errors.Is(err, execution.ErrNodeBudgetExhausted) {
				freed = nodeFreed
			}
			if poolWait.expired(time.Now(), freed) {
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
				// Reported on a DETACHED context, like failBackoff above: this
				// branch is reached after the queue stayed full, which is exactly
				// when a worker reconnect has cancelled the session ctx. Reporting
				// on a cancelled ctx silently fails and leaves the job
				// IN_PROGRESS in Core although the semaphore slot was released.
				cleanupCtx, cleanupCancel := newDetachedCleanupContext()
				submitCategoryError(cleanupCtx, grpcClient, events, job.Id, category, msg)
				cleanupCancel()
				return true, false // hadJob=true (job was pulled), caller releases semaphore
			}
			// Quota pressure is normal queueing, not an incident: the job stays
			// queued in the TUI jobs table and retries silently. Logging it per
			// retry produced one line every 2s per waiting job, which drowned
			// the activity feed for zero added information.
			select {
			case <-ctx.Done():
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
				// Detached: ctx is already cancelled in this branch, so reporting
				// on it can never reach Core and the job would stay
				// IN_PROGRESS after the semaphore was released.
				cleanupCtx, cleanupCancel := newDetachedCleanupContext()
				submitCategoryError(cleanupCtx, grpcClient, events, job.Id, category, msg)
				cleanupCancel()
				return true, false // hadJob=true (job was pulled), caller releases semaphore
			case <-time.After(poolRetryDelay):
			}
			execID, err = mgr.Submit(ctx, spec)
		}
		if err != nil {
			// A routing refusal is this worker's setup, not the image: backing
			// the image off would delay every other job of it.
			if !errors.Is(err, execution.ErrUpstreamUnroutable) {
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
			submitCategoryError(ctx, grpcClient, events, job.Id, category, fmt.Sprintf("Submit failed: %v", err))
			return true, false // hadJob=true (job was pulled), caller releases semaphore
		}

		// Add to activeJobs for metrics tracking.
		activeJobsMu.Lock()
		activeJobs[job.Id] = struct{}{}
		activeJobsMu.Unlock()

		// Register bridge entry: links executionID → job for result routing.
		bridgeMu.Lock()
		bridge[execID] = &bridgeEntry{
			jobID:    job.Id,
			category: category,
			release:  releaseSem,
			image:    spec.Image,
			mask:     jobMasker(mgr, execID, spec, proxySecrets),
		}
		bridgeMu.Unlock()

		// Register proxy channel for streaming results from connector.
		resultCh = make(chan connector.ResultMsg, 16)
		proxy.Register(execID, resultCh)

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
		submitCategoryError(ctx, grpcClient, events, job.Id, category, msg)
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
	if mgr != nil {
		logsCtx, logsCancel := context.WithCancel(ctx)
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
	var dataItems []json.RawMessage
	// dataBytes is the length of dataItems joined as a JSON array ("[" plus
	// each item and its trailing "," or "]").
	dataBytes := 1
	// The last non-empty payload of a single-data category (screenshot; see
	// singleDataPayload), submitted once at drain end.
	var singleData string
	mode := resultModeFor(entry.category)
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
						dataItems = append(dataItems, json.RawMessage(d))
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
			} else if err := submitCategoryResult(ctx, grpcClient, entry.jobID, entry.category, false, entry.mask.Mask(string(msg.Data))); err != nil {
				log.ErrorE(fmt.Sprintf("[%s] Failed to submit connector result", entry.jobID), err)
			} else {
				log.Info("[%s] connector result submitted: exec=%s bytes=%d", entry.jobID, execID, len(msg.Data))
			}
		case chunk, ok := <-logsCh:
			if !ok {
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
			// fail the job with the log tail attached, and drop the pending
			// ExecuteJob. Exit-0 after Done is not a failure (connector
			// finished; the drain will break on channel close).
			if mgr == nil {
				continue
			}
			// Phase 2: a REUSED container between executions is intentionally
			// idle (its prior job finished, the next has not been sent yet) —
			// the container is NOT doing anything, so skip health checks until
			// an execution is in flight.
			if mgr.IsIdle(execID) {
				continue
			}
			res, err := mgr.Inspect(ctx, execID)
			if err != nil {
				continue // transient inspect error — try next tick
			}
			var reason string
			switch {
			case res.Health == "unhealthy":
				reason = fmt.Sprintf("container unhealthy (health=%s)", res.Health)
			case !res.Running && res.ExitCode != 0:
				reason = fmt.Sprintf("container exited early with code %d", res.ExitCode)
			case !res.Running && res.ExitCode == 0 && !proxy.HasDone(execID):
				reason = "container exited before connector completed"
			default:
				continue
			}
			if tail != nil && tail.String() != "" {
				reason += "\n--- container logs (last " + fmt.Sprintf("%d lines) ---", tailMaxLines) + "\n" + tail.String()
			}
			log.Warning("[%s] connector startup failure: %s exec=%s", entry.jobID, reason, execID)
			proxy.SetError(execID, reason)
			cleanupCtx, cancel := newDetachedCleanupContext()
			if err := mgr.Cancel(cleanupCtx, execID); err != nil {
				log.ErrorE(fmt.Sprintf("[%s] Failed to cancel connector execution %s", entry.jobID, execID), err)
			}
			cancel()
			proxy.OnConnectorDown(execID)
			break drain
		case <-regCh:
			// Connector connected: the connect timeout no longer applies. The
			// stopped timer's channel (nil) disables this case permanently.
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
			if tail != nil && tail.String() != "" {
				timeoutMsg += "\n--- container logs (last " + fmt.Sprintf("%d lines) ---", tailMaxLines) + "\n" + tail.String()
			}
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
	delete(bridge, execID)
	bridgeMu.Unlock()

	proxy.Unregister(execID)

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

	// Drain the connector's last log lines before finalizing: the terminal
	// trace (execution identity, progress, the adapter error) is written to
	// stderr immediately before Done and reaches Docker just after the result
	// stream closes. Bounded by tailGrace; a pooled container whose log stream
	// never ends costs that grace once per job.
	if tail != nil && logsCh != nil {
		grace := time.NewTimer(tailGrace)
		graceC := grace.C
	finalTail:
		for {
			select {
			case chunk, ok := <-logsCh:
				if !ok {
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
	partialOK := (hasError || !hadDone) && (len(vulns) > 0 || len(urls) > 0 || len(ports) > 0 || len(dataItems) > 0 || singleData != "")

	// Terminal lifecycle line: execution identity + outcome + duration.
	errDetail := errMsg
	if errDetail == "" {
		errDetail = "-"
	}
	succeeded := !hasError || partialOK
	finishedMsg := fmt.Sprintf("[%s] connector job finished: exec=%s success=%t error=%s duration=%s",
		entry.jobID, execID, succeeded, errDetail, time.Since(startTime))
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

	switch {
	case partialOK:
		// Platform stopped a scan that had already produced results: submit
		// them as a success so Core persists them (its error path would drop
		// the payload) and the job is not marked failed.
		reason := errMsg
		if reason == "" {
			reason = "connector disconnected before Done"
		}
		if entry.category == "url_discovery" {
			if err := grpcClient.SubmitUrlDiscoveryResult(ctx, entry.jobID, false, "", urls); err != nil {
				log.ErrorE(fmt.Sprintf("[%s] Failed to submit partial url discovery", entry.jobID), err)
			} else {
				log.Warning("[%s] Connector stopped early (%s): submitted %d url(s) collected so far", entry.jobID, reason, len(urls))
			}
		} else if entry.category == "ports_scanner" {
			if err := grpcClient.SubmitPortsResult(ctx, entry.jobID, false, "", ports); err != nil {
				log.ErrorE(fmt.Sprintf("[%s] Failed to submit partial ports", entry.jobID), err)
			} else {
				log.Warning("[%s] Connector stopped early (%s): submitted %d port(s) collected so far", entry.jobID, reason, len(ports))
			}
		} else if mode == resultSingleData {
			if err := submitCategoryResult(ctx, grpcClient, entry.jobID, entry.category, false, maskSingleData(entry.mask, singleData)); err != nil {
				log.ErrorE(fmt.Sprintf("[%s] Failed to submit partial %s result", entry.jobID, entry.category), err)
			} else {
				log.Warning("[%s] Connector stopped early (%s): submitted the %s result received so far", entry.jobID, reason, entry.category)
			}
		} else if mode == resultDataArray {
			if err := submitCategoryResult(ctx, grpcClient, entry.jobID, entry.category, false, dataRaw(log, entry.jobID, dataItems, entry.mask)); err != nil {
				log.ErrorE(fmt.Sprintf("[%s] Failed to submit partial %s items", entry.jobID, entry.category), err)
			} else {
				log.Warning("[%s] Connector stopped early (%s): submitted %d item(s) collected so far", entry.jobID, reason, len(dataItems))
			}
		} else {
			if err := grpcClient.SubmitVulnerabilitiesResult(ctx, entry.jobID, false, "", vulns); err != nil {
				log.ErrorE(fmt.Sprintf("[%s] Failed to submit partial vulnerabilities", entry.jobID), err)
			} else {
				log.Warning("[%s] Connector stopped early (%s): submitted %d finding(s) collected so far", entry.jobID, reason, len(vulns))
			}
		}
	case hasError && errMsg != "":
		// Attach the connector's own container log tail to the failure. Those
		// lines are the SDK's tracing output (execution/job identity, inputs,
		// progress, error) and they are the only record of WHY the job failed
		// once the container is gone — without this the platform stores the
		// Done string alone and the evidence never leaves the worker.
		failMsg := errMsg
		if tail != nil && tail.String() != "" {
			failMsg += "\n--- container logs (last " + fmt.Sprintf("%d lines) ---", tailMaxLines) + "\n" + tail.String()
		}
		_ = submitCategoryResult(ctx, grpcClient, entry.jobID, entry.category, true, failMsg)
		log.Warning("[%s] Connector job failed: execID=%s error=%s", entry.jobID, execID, errMsg)
		if tail != nil && tail.String() != "" {
			log.Warning("[%s] container logs for failed job %s (last %d lines):\n%s", entry.jobID, execID, tailMaxLines, tail.String())
		}
	case !hadDone:
		_ = submitCategoryResult(ctx, grpcClient, entry.jobID, entry.category, true, "connector disconnected before Done")
		log.Warning("[%s] Connector disconnected without Done: execID=%s", entry.jobID, execID)
	case entry.category == "vulnerabilities":
		// Clean Done: submit the aggregated findings exactly once (raw is ""
		// per contract — findings travel in the structured payload).
		if err := grpcClient.SubmitVulnerabilitiesResult(ctx, entry.jobID, false, "", vulns); err != nil {
			log.ErrorE(fmt.Sprintf("[%s] Failed to submit connector vulnerabilities", entry.jobID), err)
		} else {
			log.Info("[%s] connector vulnerabilities result submitted: exec=%s findings=%d", entry.jobID, execID, len(vulns))
		}
	case entry.category == "url_discovery":
		// Clean Done: submit the aggregated URLs exactly once (raw is "" per
		// contract — URLs travel in the structured payload). Placed before the
		// !submittedAny branch so a Done with zero URLs still submits an empty
		// list exactly once, mirroring the vulnerabilities contract.
		if err := grpcClient.SubmitUrlDiscoveryResult(ctx, entry.jobID, false, "", urls); err != nil {
			log.ErrorE(fmt.Sprintf("[%s] Failed to submit connector url discovery", entry.jobID), err)
		} else {
			log.Info("[%s] connector url discovery result submitted: exec=%s urls=%d", entry.jobID, execID, len(urls))
		}
	case entry.category == "ports_scanner":
		// Clean Done: submit the aggregated open TCP ports exactly once, even
		// when empty, mirroring url_discovery.
		if err := grpcClient.SubmitPortsResult(ctx, entry.jobID, false, "", ports); err != nil {
			log.ErrorE(fmt.Sprintf("[%s] Failed to submit connector ports", entry.jobID), err)
		} else {
			log.Info("[%s] connector ports result submitted: exec=%s ports=%d", entry.jobID, execID, len(ports))
		}
	case mode == resultSingleData:
		// Clean Done: submit the last non-empty payload exactly once; "" when
		// none, as a connector that sent nothing has always been submitted.
		if err := submitCategoryResult(ctx, grpcClient, entry.jobID, entry.category, false, maskSingleData(entry.mask, singleData)); err != nil {
			log.ErrorE(fmt.Sprintf("[%s] Failed to submit connector %s result", entry.jobID, entry.category), err)
		} else {
			log.Info("[%s] connector %s result submitted: exec=%s bytes=%d", entry.jobID, entry.category, execID, len(singleData))
		}
	case mode == resultDataArray:
		// Clean Done: submit the aggregated items exactly once, "[]" when none.
		if err := submitCategoryResult(ctx, grpcClient, entry.jobID, entry.category, false, dataRaw(log, entry.jobID, dataItems, entry.mask)); err != nil {
			log.ErrorE(fmt.Sprintf("[%s] Failed to submit connector %s items", entry.jobID, entry.category), err)
		} else {
			log.Info("[%s] connector %s result submitted: exec=%s items=%d", entry.jobID, entry.category, execID, len(dataItems))
		}
	case !submittedAny:
		_ = submitCategoryResult(ctx, grpcClient, entry.jobID, entry.category, false, "")
		log.Info("[%s] Connector job completed with no results: execID=%s", entry.jobID, execID)
	default:
		log.Info("[%s] Connector job completed: execID=%s", entry.jobID, execID)
	}

	// Per-image backoff bookkeeping: the image is indicted only when the
	// connector never reached Done AND delivered nothing (crash, stream death
	// before any result) — that is an image/pool problem. A Done carrying an
	// error means the connector ran fine and the failure belongs to the job
	// target (e.g. wpscan "scan aborted: not WordPress"), so the image must
	// not be penalised; likewise a platform-side stop that still delivered
	// findings (partialOK) proved the image works — indicting it after a long
	// legitimate scan would fail every future job for that image.
	// Fail-fast jobs never reach this point (no exec).
	if entry.image != "" {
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
