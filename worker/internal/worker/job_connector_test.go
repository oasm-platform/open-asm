package worker

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"slices"
	"strings"
	"testing"
	"time"

	"oasm-worker/internal/connector"
	"oasm-worker/internal/execution"
	connectorpb "oasm-worker/internal/gen/connector"
	pb "oasm-worker/internal/gen/jobs_registry"
	"oasm-worker/internal/runtime"
	"oasm-worker/internal/security"
)

// TestHandleConnectorResultAggregatesVulnerabilityChunks: N result chunks
// carrying findings must produce EXACTLY ONE SubmitVulnerabilitiesResult (at
// drain end, on a clean Done) with all N findings accumulated — never a
// per-chunk submission.
func TestHandleConnectorResultAggregatesVulnerabilityChunks(t *testing.T) {
	resetWorkerGlobals()

	client, jobsSrv, _ := newWorkerTestSetup(t)
	proxy := connector.NewProxy()
	events := make(chan TuiEvent, 64)

	execID := "exec-vuln-1"
	bridgeMu.Lock()
	bridge[execID] = &bridgeEntry{jobID: "job-vuln-1", category: "vulnerabilities", release: func() {}}
	bridgeMu.Unlock()
	resultCh := make(chan connector.ResultMsg, 8)
	proxy.Register(execID, resultCh)

	done := make(chan struct{})
	go func() {
		handleConnectorResult(context.Background(), execID, client, events, proxy, resultCh, time.Now(), time.Minute, nil, nil)
		close(done)
	}()

	// Three chunks: 2 + 1 + 1 findings = 4 accumulated.
	proxy.ForwardResult(execID, []byte(`{"template":"a"}`), []*connectorpb.Finding{
		{Name: "CVE-2024-0001", Severity: "high", Tags: []string{"cve"}, References: []string{"https://nvd.nist.gov/vuln/detail/CVE-2024-0001"}, CveId: []string{"CVE-2024-0001"}, Host: "a.example.com", Ip: "10.0.0.1", CvssScore: 9.1, EpssScore: 0.5, Description: "long detail", Synopsis: "short summary", MatchedAt: "https://a.example.com/x", Ports: []string{"443"}, Authors: []string{"alice"}, VprScore: 7.2, BidId: []string{"12345"}, CeaId: []string{"CAE-1"}, Iava: []string{"2024-A-0001"}},
		{Name: "CVE-2024-0002", Severity: "low", Host: "a.example.com", Ip: "10.0.0.1"},
	})
	proxy.ForwardResult(execID, []byte(`{"template":"b"}`), []*connectorpb.Finding{
		{Name: "CVE-2024-0003", Severity: "critical", CweId: []string{"CWE-79"}, Solution: "upgrade", Host: "b.example.com"},
	})
	// Unknown severity must NOT invent an enum — Core default (INFO) applies.
	proxy.ForwardResult(execID, []byte(`{"template":"c"}`), []*connectorpb.Finding{
		{Name: "odd-severity-finding", Severity: "extreme", Host: "c.example.com"},
	})

	proxy.MarkDone(execID)
	proxy.OnConnectorDown(execID)

	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("timeout waiting for handleConnectorResult")
	}

	results := jobsSrv.getResults()
	if len(results) != 1 {
		t.Fatalf("expected exactly 1 vulnerabilities submission, got %d", len(results))
	}
	got := results[0]
	if got.jobID != "job-vuln-1" {
		t.Fatalf("jobID: got %q, want job-vuln-1", got.jobID)
	}
	if got.isError {
		t.Fatal("expected isError=false for a clean done")
	}
	if got.raw != "" {
		t.Fatalf("expected raw \"\" for the aggregated submission, got %q", got.raw)
	}
	if len(got.vulns) != 4 {
		t.Fatalf("expected 4 accumulated findings, got %d: %+v", len(got.vulns), got.vulns)
	}

	// Order preserved: chunk order then finding order.
	if got.vulns[0].GetName() != "CVE-2024-0001" ||
		got.vulns[1].GetName() != "CVE-2024-0002" ||
		got.vulns[2].GetName() != "CVE-2024-0003" ||
		got.vulns[3].GetName() != "odd-severity-finding" {
		t.Fatalf("unexpected finding order: %+v", got.vulns)
	}

	// Severity string → enum mapping (unknown → Core default INFO).
	if got.vulns[0].GetSeverity() != pb.Severity_HIGH {
		t.Fatalf("finding 0 severity: got %v, want HIGH", got.vulns[0].GetSeverity())
	}
	if got.vulns[1].GetSeverity() != pb.Severity_LOW {
		t.Fatalf("finding 1 severity: got %v, want LOW", got.vulns[1].GetSeverity())
	}
	if got.vulns[2].GetSeverity() != pb.Severity_CRITICAL {
		t.Fatalf("finding 2 severity: got %v, want CRITICAL", got.vulns[2].GetSeverity())
	}
	if got.vulns[3].GetSeverity() != pb.Severity_INFO {
		t.Fatalf("finding 3 (unknown severity) must map to Core default INFO, got %v", got.vulns[3].GetSeverity())
	}

	// Field mapping on the richest finding.
	f0 := got.vulns[0]
	if len(f0.GetTags()) != 1 || f0.GetTags()[0] != "cve" {
		t.Fatalf("tags mapping: %v", f0.GetTags())
	}
	if len(f0.GetReferences()) != 1 || f0.GetReferences()[0] != "https://nvd.nist.gov/vuln/detail/CVE-2024-0001" {
		t.Fatalf("references mapping: %v", f0.GetReferences())
	}
	if len(f0.GetCveId()) != 1 || f0.GetCveId()[0] != "CVE-2024-0001" {
		t.Fatalf("cve_id mapping: %v", f0.GetCveId())
	}
	if f0.GetCvssScore() != 9.1 || f0.GetEpssScore() != 0.5 {
		t.Fatalf("score mapping: cvss=%v epss=%v", f0.GetCvssScore(), f0.GetEpssScore())
	}
	if f0.GetHost() != "a.example.com" || f0.GetIpAddress() != "10.0.0.1" {
		t.Fatalf("host/ip mapping: host=%q ip=%q", f0.GetHost(), f0.GetIpAddress())
	}
	if got.vulns[2].GetSolution() != "upgrade" {
		t.Fatalf("solution mapping: %q", got.vulns[2].GetSolution())
	}
	if f0.GetDescription() != "long detail" || f0.GetSynopsis() != "short summary" {
		t.Fatalf("description/synopsis mapping: %q/%q", f0.GetDescription(), f0.GetSynopsis())
	}
	if f0.GetAffectedUrl() != "https://a.example.com/x" {
		t.Fatalf("affected_url must come from matched_at: %q", f0.GetAffectedUrl())
	}
	if f0.GetVprScore() != 7.2 || len(f0.GetPorts()) != 1 || f0.GetPorts()[0] != "443" ||
		len(f0.GetAuthors()) != 1 || f0.GetAuthors()[0] != "alice" ||
		len(f0.GetBidId()) != 1 || f0.GetBidId()[0] != "12345" ||
		len(f0.GetCeaId()) != 1 || f0.GetCeaId()[0] != "CAE-1" ||
		len(f0.GetIava()) != 1 || f0.GetIava()[0] != "2024-A-0001" {
		t.Fatalf("enrichment mapping: vpr=%v ports=%v authors=%v bid=%v cea=%v iava=%v",
			f0.GetVprScore(), f0.GetPorts(), f0.GetAuthors(), f0.GetBidId(), f0.GetCeaId(), f0.GetIava())
	}
}

// TestHandleConnectorResultEmptyVulnerabilitiesSubmitsEmptyOnce: a clean Done
// with zero findings must still produce exactly one submission carrying raw ""
// and no vulnerabilities (the "empty" contract), not zero submissions.
func TestHandleConnectorResultEmptyVulnerabilitiesSubmitsEmptyOnce(t *testing.T) {
	resetWorkerGlobals()

	client, jobsSrv, _ := newWorkerTestSetup(t)
	proxy := connector.NewProxy()
	events := make(chan TuiEvent, 64)

	execID := "exec-vuln-empty"
	bridgeMu.Lock()
	bridge[execID] = &bridgeEntry{jobID: "job-vuln-empty", category: "vulnerabilities", release: func() {}}
	bridgeMu.Unlock()
	resultCh := make(chan connector.ResultMsg, 4)
	proxy.Register(execID, resultCh)

	done := make(chan struct{})
	go func() {
		handleConnectorResult(context.Background(), execID, client, events, proxy, resultCh, time.Now(), time.Minute, nil, nil)
		close(done)
	}()

	proxy.MarkDone(execID)
	proxy.OnConnectorDown(execID)

	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("timeout waiting for handleConnectorResult")
	}

	results := jobsSrv.getResults()
	if len(results) != 1 {
		t.Fatalf("expected exactly 1 submission for an empty clean done, got %d", len(results))
	}
	if results[0].isError || results[0].raw != "" || len(results[0].vulns) != 0 {
		t.Fatalf("expected clean empty submission, got %+v", results[0])
	}
}

// TestHandleConnectorResultNonVulnCategoryKeepsPerChunkRawPath: categories
// other than vulnerabilities must keep the original per-chunk raw submission
// behavior unchanged (one submit per chunk, raw payloads, isError=false).
func TestHandleConnectorResultNonVulnCategoryKeepsPerChunkRawPath(t *testing.T) {
	resetWorkerGlobals()

	client, jobsSrv, _ := newWorkerTestSetup(t)
	proxy := connector.NewProxy()
	events := make(chan TuiEvent, 64)

	execID := "exec-raw-1"
	bridgeMu.Lock()
	bridge[execID] = &bridgeEntry{jobID: "job-raw-1", category: "custom_category", release: func() {}}
	bridgeMu.Unlock()
	resultCh := make(chan connector.ResultMsg, 4)
	proxy.Register(execID, resultCh)

	done := make(chan struct{})
	go func() {
		handleConnectorResult(context.Background(), execID, client, events, proxy, resultCh, time.Now(), time.Minute, nil, nil)
		close(done)
	}()

	proxy.ForwardResult(execID, []byte(`{"subdomains":["a.example.com"]}`), nil)
	proxy.ForwardResult(execID, []byte(`{"subdomains":["b.example.com"]}`), nil)
	proxy.MarkDone(execID)
	proxy.OnConnectorDown(execID)

	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("timeout waiting for handleConnectorResult")
	}

	results := jobsSrv.getResults()
	if len(results) != 2 {
		t.Fatalf("expected 2 per-chunk submissions (raw path intact), got %d", len(results))
	}
	for _, r := range results {
		if r.isError {
			t.Fatal("expected isError=false for chunk submissions")
		}
	}
	if results[0].raw != `{"subdomains":["a.example.com"]}` || results[1].raw != `{"subdomains":["b.example.com"]}` {
		t.Fatalf("chunk raw payloads not preserved: %+v", results)
	}
}

// TestSeverityFromString: the enum mapping is case-insensitive over the
// connector's closed set; anything else falls back to Core's default (INFO) —
// the worker never invents enum values.
// TestHandleConnectorResultAggregatesUrlDiscoveryChunks: a url_discovery
// category job with N result chunks carrying URL findings must produce EXACTLY
// ONE SubmitUrlDiscoveryResult (at drain end, on a clean Done) with all N URLs
// accumulated — never a per-chunk submission — mirroring the vulnerabilities
// aggregation path with raw "".
func TestHandleConnectorResultAggregatesUrlDiscoveryChunks(t *testing.T) {
	resetWorkerGlobals()

	client, jobsSrv, _ := newWorkerTestSetup(t)
	proxy := connector.NewProxy()
	events := make(chan TuiEvent, 64)

	execID := "exec-url-1"
	bridgeMu.Lock()
	bridge[execID] = &bridgeEntry{jobID: "job-url-1", category: "url_discovery", release: func() {}}
	bridgeMu.Unlock()
	resultCh := make(chan connector.ResultMsg, 8)
	proxy.Register(execID, resultCh)

	done := make(chan struct{})
	go func() {
		handleConnectorResult(context.Background(), execID, client, events, proxy, resultCh, time.Now(), time.Minute, nil, nil)
		close(done)
	}()

	// Three chunks: 2 + 1 + 1 URL findings = 4 accumulated.
	proxy.ForwardResult(execID, []byte(`{"url":"a"}`), []*connectorpb.Finding{
		{Name: "https://example.com/a", Severity: "info", MatchedAt: "https://example.com/a", Host: "example.com"},
		{Name: "https://example.com/b", Severity: "info", MatchedAt: "https://example.com/b", Host: "example.com"},
	})
	proxy.ForwardResult(execID, []byte(`{"url":"c"}`), []*connectorpb.Finding{
		{Name: "https://example.com/c", Severity: "info", MatchedAt: "https://example.com/c", Host: "example.com"},
	})
	proxy.ForwardResult(execID, []byte(`{"url":"d"}`), []*connectorpb.Finding{
		{Name: "https://example.com/d", Severity: "info", MatchedAt: "https://example.com/d", Host: "example.com"},
	})

	proxy.MarkDone(execID)
	proxy.OnConnectorDown(execID)

	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("timeout waiting for handleConnectorResult")
	}

	results := jobsSrv.getResults()
	if len(results) != 1 {
		t.Fatalf("expected exactly 1 url_discovery submission, got %d", len(results))
	}
	got := results[0]
	if got.jobID != "job-url-1" {
		t.Fatalf("jobID: got %q, want job-url-1", got.jobID)
	}
	if got.isError {
		t.Fatal("expected isError=false for a clean done")
	}
	if got.raw != "" {
		t.Fatalf("expected raw \"\" for the aggregated submission, got %q", got.raw)
	}
	if len(got.urls) != 4 {
		t.Fatalf("expected 4 accumulated urls, got %d: %+v", len(got.urls), got.urls)
	}

	// Order preserved: chunk order then finding order.
	want := []string{"https://example.com/a", "https://example.com/b", "https://example.com/c", "https://example.com/d"}
	for i, w := range want {
		if got.urls[i].GetUrl() != w {
			t.Fatalf("url[%d]: got %q, want %q (all: %+v)", i, got.urls[i].GetUrl(), w, got.urls)
		}
	}
}

// TestHandleConnectorResultEmptyUrlDiscoverySubmitsEmptyOnce: a clean Done with
// zero chunks must still produce exactly one url_discovery submission carrying
// raw "" and an empty URL list (the "empty" contract), not zero submissions.
func TestHandleConnectorResultEmptyUrlDiscoverySubmitsEmptyOnce(t *testing.T) {
	resetWorkerGlobals()

	client, jobsSrv, _ := newWorkerTestSetup(t)
	proxy := connector.NewProxy()
	events := make(chan TuiEvent, 64)

	execID := "exec-url-empty"
	bridgeMu.Lock()
	bridge[execID] = &bridgeEntry{jobID: "job-url-empty", category: "url_discovery", release: func() {}}
	bridgeMu.Unlock()
	resultCh := make(chan connector.ResultMsg, 4)
	proxy.Register(execID, resultCh)

	done := make(chan struct{})
	go func() {
		handleConnectorResult(context.Background(), execID, client, events, proxy, resultCh, time.Now(), time.Minute, nil, nil)
		close(done)
	}()

	proxy.MarkDone(execID)
	proxy.OnConnectorDown(execID)

	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("timeout waiting for handleConnectorResult")
	}

	results := jobsSrv.getResults()
	if len(results) != 1 {
		t.Fatalf("expected exactly 1 submission for an empty clean done, got %d", len(results))
	}
	if results[0].isError || results[0].raw != "" || len(results[0].urls) != 0 {
		t.Fatalf("expected clean empty submission, got %+v", results[0])
	}
}

// TestHandleConnectorResultErrorWithFindingsDeliversPartialSuccess: the
// platform stopping a scan AFTER findings arrived (worker timeout cancel,
// container kill, stream death with a Done error) must submit those findings
// as a SUCCESS. An error result carries no payload to Core, so the old
// behavior silently discarded every streamed finding and failed the job —
// a long scan the platform ended is not a tool failure.
func TestHandleConnectorResultErrorWithFindingsDeliversPartialSuccess(t *testing.T) {
	resetWorkerGlobals()

	client, jobsSrv, _ := newWorkerTestSetup(t)
	proxy := connector.NewProxy()
	events := make(chan TuiEvent, 64)

	execID := "exec-partial-1"
	bridgeMu.Lock()
	bridge[execID] = &bridgeEntry{jobID: "job-partial-1", category: "vulnerabilities", release: func() {}}
	bridgeMu.Unlock()
	resultCh := make(chan connector.ResultMsg, 4)
	proxy.Register(execID, resultCh)

	done := make(chan struct{})
	go func() {
		handleConnectorResult(context.Background(), execID, client, events, proxy, resultCh, time.Now(), time.Minute, nil, nil)
		close(done)
	}()

	// Findings streamed, THEN the platform stops the execution with an error.
	proxy.ForwardResult(execID, []byte(`{}`), []*connectorpb.Finding{
		{Name: "Partial finding 1", Severity: "high", Host: "slow.example.com"},
		{Name: "Partial finding 2", Severity: "low", Host: "slow.example.com"},
	})
	proxy.SetError(execID, "context canceled")
	proxy.OnConnectorDown(execID)

	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("timeout waiting for handleConnectorResult")
	}

	results := jobsSrv.getResults()
	if len(results) != 1 {
		t.Fatalf("expected exactly 1 submission, got %d", len(results))
	}
	got := results[0]
	if got.isError {
		t.Fatal("isError must be false: results already in hand must be delivered as success")
	}
	if got.raw != "" {
		t.Fatalf("expected raw \"\" for the partial submission, got %q", got.raw)
	}
	if len(got.vulns) != 2 {
		t.Fatalf("expected both streamed findings preserved, got %d: %+v", len(got.vulns), got.vulns)
	}

	// The lifecycle event must agree with the submission: not a failure.
	deadline := time.After(2 * time.Second)
	for {
		select {
		case ev := <-events:
			if ev.Type != EventJobCompleted {
				continue
			}
			if !ev.Success {
				t.Fatalf("EventJobCompleted Success=false with %d findings delivered; error=%q", len(got.vulns), ev.ErrorMsg)
			}
			return
		case <-deadline:
			t.Fatal("expected an EventJobCompleted event")
		}
	}
}

// TestHandleConnectorResultDisconnectWithFindingsDeliversPartialSuccess: a
// clean disconnect (no Done, no error) after findings arrived — worker
// restart mid-scan — keeps the findings instead of failing the job with
// "connector disconnected before Done".
func TestHandleConnectorResultDisconnectWithFindingsDeliversPartialSuccess(t *testing.T) {
	resetWorkerGlobals()

	client, jobsSrv, _ := newWorkerTestSetup(t)
	proxy := connector.NewProxy()
	events := make(chan TuiEvent, 64)

	execID := "exec-partial-2"
	bridgeMu.Lock()
	bridge[execID] = &bridgeEntry{jobID: "job-partial-2", category: "vulnerabilities", release: func() {}}
	bridgeMu.Unlock()
	resultCh := make(chan connector.ResultMsg, 4)
	proxy.Register(execID, resultCh)

	done := make(chan struct{})
	go func() {
		handleConnectorResult(context.Background(), execID, client, events, proxy, resultCh, time.Now(), time.Minute, nil, nil)
		close(done)
	}()

	proxy.ForwardResult(execID, []byte(`{}`), []*connectorpb.Finding{
		{Name: "Before restart", Severity: "medium", Host: "x.example.com"},
	})
	proxy.OnConnectorDown(execID)

	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("timeout waiting for handleConnectorResult")
	}

	results := jobsSrv.getResults()
	if len(results) != 1 {
		t.Fatalf("expected exactly 1 submission, got %d", len(results))
	}
	if results[0].isError {
		t.Fatal("disconnect with findings must deliver them as success, not error")
	}
	if len(results[0].vulns) != 1 {
		t.Fatalf("expected the streamed finding preserved, got %d", len(results[0].vulns))
	}
}

// TestHandleConnectorResultUrlDiscoveryDisconnectKeepsUrls: same contract for
// url_discovery — accumulated URLs survive a platform-side stop.
func TestHandleConnectorResultUrlDiscoveryDisconnectKeepsUrls(t *testing.T) {
	resetWorkerGlobals()

	client, jobsSrv, _ := newWorkerTestSetup(t)
	proxy := connector.NewProxy()
	events := make(chan TuiEvent, 64)

	execID := "exec-partial-3"
	bridgeMu.Lock()
	bridge[execID] = &bridgeEntry{jobID: "job-partial-3", category: "url_discovery", release: func() {}}
	bridgeMu.Unlock()
	resultCh := make(chan connector.ResultMsg, 4)
	proxy.Register(execID, resultCh)

	done := make(chan struct{})
	go func() {
		handleConnectorResult(context.Background(), execID, client, events, proxy, resultCh, time.Now(), time.Minute, nil, nil)
		close(done)
	}()

	proxy.ForwardResult(execID, []byte(`{}`), []*connectorpb.Finding{
		{Name: "https://example.com/kept", Severity: "info", MatchedAt: "https://example.com/kept", Host: "example.com"},
	})
	proxy.SetError(execID, "connector stopped")
	proxy.OnConnectorDown(execID)

	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("timeout waiting for handleConnectorResult")
	}

	results := jobsSrv.getResults()
	if len(results) != 1 {
		t.Fatalf("expected exactly 1 submission, got %d", len(results))
	}
	if results[0].isError {
		t.Fatal("url_discovery partial results must be delivered as success")
	}
	if len(results[0].urls) != 1 {
		t.Fatalf("expected the streamed URL preserved, got %d", len(results[0].urls))
	}
}

// TestFindingToDiscoveredUrl_Nil: a nil finding maps to nil (skipped by the
// caller), matching findingToVulnerability's nil-safety.
// TestHandleConnectorResultFailureCarriesContainerLogs: a failing connector job
// must reach Core with the container's own trace attached. The SDK writes
// execution identity, inputs, progress and the adapter error to stderr, and the
// worker is the only writer of that payload — without this the platform stores
// the Done string alone and the evidence never leaves the container.
func TestHandleConnectorResultFailureCarriesContainerLogs(t *testing.T) {
	resetWorkerGlobals()
	prevGrace := tailGrace
	tailGrace = 20 * time.Millisecond
	t.Cleanup(func() { tailGrace = prevGrace })

	client, jobsSrv, fakeRT := newWorkerTestSetup(t)
	proxy := connector.NewProxy()
	events := make(chan TuiEvent, 64)
	fakeRT.SetLogLines([][]byte{
		[]byte("[runtime] [INFO] execution_id=exec-log job_id=job-log execute start: inputs=target=example.com\n"),
		[]byte("[runtime] [ERROR] execution_id=exec-log adapter error after 0 result(s) in 3s: fatal: nmap: cannot resolve\n"),
		[]byte("[runtime] [INFO] execution_id=exec-log execution done: results=0 elapsed=3s error=fatal\n"),
	})
	fakeRT.SetInspectFn(func() runtime.InspectResult { return runtime.InspectResult{Running: true} })
	mgr := execution.NewManager(fakeRT, 0)

	// Logs is keyed on a Manager execution, so the exec must exist in Manager.
	execID, err := mgr.Submit(context.Background(), execution.JobSpec{Tool: "nmap", Image: "ghcr.io/oasm-platform/connector-nmap:7.97"})
	if err != nil {
		t.Fatalf("mgr.Submit: %v", err)
	}
	bridgeMu.Lock()
	bridge[execID] = &bridgeEntry{jobID: "job-log", category: "ports_scanner", release: func() {}, image: "ghcr.io/oasm-platform/connector-nmap:7.97"}
	bridgeMu.Unlock()
	resultCh := make(chan connector.ResultMsg, 4)
	proxy.Register(execID, resultCh)

	done := make(chan struct{})
	go func() {
		handleConnectorResult(context.Background(), execID, client, events, proxy, resultCh, time.Now(), time.Minute, mgr, &tailBuffer{})
		close(done)
	}()

	proxy.SetError(execID, "fatal: nmap: cannot resolve \"nope.invalid\"")
	proxy.OnConnectorDown(execID)

	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("timeout waiting for handleConnectorResult")
	}

	results := jobsSrv.getResults()
	if len(results) != 1 {
		t.Fatalf("expected exactly 1 error submission, got %d", len(results))
	}
	got := results[0]
	if !got.isError {
		t.Fatal("expected the failure to be submitted as an error")
	}
	for _, want := range []string{
		"fatal: nmap: cannot resolve",
		"--- container logs (last",
		"execution_id=exec-log",
		"execute start: inputs=target=example.com",
		"adapter error after 0 result(s)",
		"execution done: results=0",
	} {
		if !strings.Contains(got.raw, want) {
			t.Errorf("failure payload missing %q\n--- payload ---\n%s", want, got.raw)
		}
	}
}

// A connector that echoes its credentials (command line, config dump, error)
// must not carry them to Core: raw chunks, container logs and the failure
// message are masked with the job's secrets.
func TestHandleConnectorResultMasksJobSecrets(t *testing.T) {
	resetWorkerGlobals()
	prevGrace := tailGrace
	tailGrace = 20 * time.Millisecond
	t.Cleanup(func() { tailGrace = prevGrace })

	client, jobsSrv, fakeRT := newWorkerTestSetup(t)
	proxy := connector.NewProxy()
	fakeRT.SetLogLines([][]byte{[]byte("[runtime] calling api with key nessus-key-123\n")})
	fakeRT.SetInspectFn(func() runtime.InspectResult { return runtime.InspectResult{Running: true} })
	mgr := execution.NewManager(fakeRT, 0)
	execID, err := mgr.Submit(context.Background(), execution.JobSpec{Tool: "nessus", Image: "img:x"})
	if err != nil {
		t.Fatalf("mgr.Submit: %v", err)
	}
	bridgeMu.Lock()
	bridge[execID] = &bridgeEntry{
		jobID: "job-mask", category: "subdomains", release: func() {},
		mask: security.NewSecretMasker(map[string]any{"apiKey": "nessus-key-123"}, nil),
	}
	bridgeMu.Unlock()
	resultCh := make(chan connector.ResultMsg, 4)
	proxy.Register(execID, resultCh)

	done := make(chan struct{})
	go func() {
		handleConnectorResult(context.Background(), execID, client, make(chan TuiEvent, 64), proxy, resultCh, time.Now(), time.Minute, mgr, &tailBuffer{})
		close(done)
	}()
	proxy.ForwardResult(execID, []byte("debug: apiKey=nessus-key-123"), nil)
	proxy.SetError(execID, "auth failed for nessus-key-123")
	proxy.OnConnectorDown(execID)
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("timeout waiting for handleConnectorResult")
	}

	for _, r := range jobsSrv.getResults() {
		if strings.Contains(r.raw, "nessus-key-123") {
			t.Fatalf("secret reached Core:\n%s", r.raw)
		}
		if !strings.Contains(r.raw, "***") {
			t.Fatalf("expected the secret replaced by ***:\n%s", r.raw)
		}
	}
}

// TestHandleConnectorResultAggregatesPorts: a ports_scanner connector's open
// TCP ports reach Core in the structured port list, once, at drain end; UDP
// and malformed entries are dropped.
func TestHandleConnectorResultAggregatesPorts(t *testing.T) {
	resetWorkerGlobals()

	client, jobsSrv, _ := newWorkerTestSetup(t)
	proxy := connector.NewProxy()
	events := make(chan TuiEvent, 64)

	execID := "exec-ports-1"
	bridgeMu.Lock()
	bridge[execID] = &bridgeEntry{jobID: "job-ports-1", category: "ports_scanner", release: func() {}}
	bridgeMu.Unlock()
	resultCh := make(chan connector.ResultMsg, 8)
	proxy.Register(execID, resultCh)

	done := make(chan struct{})
	go func() {
		handleConnectorResult(context.Background(), execID, client, events, proxy, resultCh, time.Now(), time.Minute, nil, nil)
		close(done)
	}()

	proxy.ForwardResult(execID, nil, []*connectorpb.Finding{
		{Name: "open tcp/22 (ssh)", Severity: "info", Ports: []string{"tcp/22"}},
		{Name: "open udp/53 (domain)", Severity: "info", Ports: []string{"udp/53"}},
	})
	proxy.ForwardResult(execID, nil, []*connectorpb.Finding{
		{Name: "open tcp/443", Severity: "info", Ports: []string{"tcp/443", "tcp/x"}},
	})
	proxy.MarkDone(execID)
	proxy.OnConnectorDown(execID)

	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("timeout waiting for handleConnectorResult")
	}

	results := jobsSrv.getResults()
	if len(results) != 1 {
		t.Fatalf("expected exactly 1 ports submission, got %d", len(results))
	}
	if got := results[0]; got.isError || !slices.Equal(got.ports, []int32{22, 443}) {
		t.Fatalf("got isError=%t ports=%v, want false [22 443]", got.isError, got.ports)
	}
}

func TestFindingToDiscoveredUrl_Nil(t *testing.T) {
	if got := findingToDiscoveredUrl(nil); got != nil {
		t.Fatalf("expected nil for nil finding, got %+v", got)
	}
}

func TestSeverityFromString(t *testing.T) {
	cases := []struct {
		in   string
		want pb.Severity
	}{
		{"info", pb.Severity_INFO},
		{"low", pb.Severity_LOW},
		{"medium", pb.Severity_MEDIUM},
		{"high", pb.Severity_HIGH},
		{"critical", pb.Severity_CRITICAL},
		{"HIGH", pb.Severity_HIGH}, // case-insensitive
		{"", pb.Severity_INFO},     // unknown → Core default
		{"extreme", pb.Severity_INFO},
		{"0", pb.Severity_INFO},
	}
	for _, c := range cases {
		if got := severityFromString(c.in); got != c.want {
			t.Errorf("severityFromString(%q) = %v, want %v", c.in, got, c.want)
		}
	}
}

// runDataCategory drives one connector execution of the given category through
// handleConnectorResult: each chunk is delivered as Findings carrying Data,
// then a clean Done. It returns what Core received.
func runDataCategory(t *testing.T, category string, chunks [][]string, mask *security.SecretMasker) []capturedResult {
	t.Helper()
	resetWorkerGlobals()

	client, jobsSrv, _ := newWorkerTestSetup(t)
	proxy := connector.NewProxy()
	events := make(chan TuiEvent, 64)

	execID := "exec-" + category
	bridgeMu.Lock()
	bridge[execID] = &bridgeEntry{jobID: "job-" + category, category: category, release: func() {}, mask: mask}
	bridgeMu.Unlock()
	resultCh := make(chan connector.ResultMsg, 8)
	proxy.Register(execID, resultCh)

	done := make(chan struct{})
	go func() {
		handleConnectorResult(context.Background(), execID, client, events, proxy, resultCh, time.Now(), time.Minute, nil, nil)
		close(done)
	}()
	for _, chunk := range chunks {
		var findings []*connectorpb.Finding
		for _, d := range chunk {
			findings = append(findings, &connectorpb.Finding{Name: "x", Data: d})
		}
		proxy.ForwardResult(execID, nil, findings)
	}
	proxy.MarkDone(execID)
	proxy.OnConnectorDown(execID)

	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("timeout waiting for handleConnectorResult")
	}
	return jobsSrv.getResults()
}

// Three chunks of subdomain findings: ONE submission, raw = JSON array of every
// Data item verbatim, in order.
func TestHandleConnectorResultAggregatesSubdomainData(t *testing.T) {
	results := runDataCategory(t, "subdomains", [][]string{
		{`{"value":"a.example.com","dnsRecords":{"A":["1.1.1.1"]}}`},
		{`{"value":"b.example.com"}`, ""},
		{`{"value":"c.example.com","dnsRecords":{"CNAME":["x."]}}`},
	}, nil)
	if len(results) != 1 {
		t.Fatalf("expected exactly 1 submission, got %d", len(results))
	}
	want := `[{"value":"a.example.com","dnsRecords":{"A":["1.1.1.1"]}},{"value":"b.example.com"},{"value":"c.example.com","dnsRecords":{"CNAME":["x."]}}]`
	if results[0].isError || results[0].raw != want {
		t.Fatalf("got isError=%t raw=%s, want %s", results[0].isError, results[0].raw, want)
	}
	var parsed []map[string]any
	if err := json.Unmarshal([]byte(results[0].raw), &parsed); err != nil || len(parsed) != 3 {
		t.Fatalf("raw is not a 3-item JSON array: %v %s", err, results[0].raw)
	}
}

func TestHandleConnectorResultAggregatesHttpProbeData(t *testing.T) {
	results := runDataCategory(t, "http_probe", [][]string{
		{`{"url":"https://a.example.com","status_code":200}`},
		{`{"url":"https://b.example.com","status_code":404}`},
	}, nil)
	if len(results) != 1 || results[0].isError {
		t.Fatalf("expected 1 successful submission, got %+v", results)
	}
	want := `[{"url":"https://a.example.com","status_code":200},{"url":"https://b.example.com","status_code":404}]`
	if results[0].raw != want {
		t.Fatalf("raw = %s, want %s", results[0].raw, want)
	}
}

func withMaxDataRawBytes(t *testing.T, n int) {
	t.Helper()
	prev := maxDataRawBytes
	maxDataRawBytes = n
	t.Cleanup(func() { maxDataRawBytes = prev })
}

// A structured result core would refuse fails the job instead of being held
// in memory and sent anyway.
func TestHandleConnectorResultDataOverLimitFailsJob(t *testing.T) {
	withMaxDataRawBytes(t, 1<<20)
	item := `{"value":"` + strings.Repeat("a", 400<<10) + `"}`
	results := runDataCategory(t, "subdomains", [][]string{{item, item}, {item}}, nil)
	if len(results) != 1 || !results[0].isError {
		t.Fatalf("want one error submission, got %d results", len(results))
	}
	if !strings.Contains(results[0].raw, "structured connector result exceeds 1 MiB") {
		t.Fatalf("unexpected error raw: %.200s", results[0].raw)
	}
}

// An array exactly at the limit still goes through.
func TestHandleConnectorResultDataAtLimitIsSubmitted(t *testing.T) {
	want := `[{"value":"a.example.com"},{"value":"b.example.com"}]`
	withMaxDataRawBytes(t, len(want))
	results := runDataCategory(t, "subdomains", [][]string{{`{"value":"a.example.com"}`, `{"value":"b.example.com"}`}}, nil)
	if len(results) != 1 || results[0].isError || results[0].raw != want {
		t.Fatalf("want one submission of %s, got %+v", want, results)
	}
}

// Zero findings on a clean Done: one submission of "[]", not an error.
func TestHandleConnectorResultEmptyDataCategorySubmitsEmptyArray(t *testing.T) {
	for _, category := range []string{"subdomains", "http_probe"} {
		results := runDataCategory(t, category, nil, nil)
		if len(results) != 1 || results[0].isError || results[0].raw != "[]" {
			t.Fatalf("%s: want one non-error submission of [], got %+v", category, results)
		}
	}
}

func TestHandleConnectorResultMasksDataItems(t *testing.T) {
	mask := security.NewSecretMasker(map[string]any{"apiKey": "sekret-key-1"}, nil)
	results := runDataCategory(t, "http_probe", [][]string{{`{"url":"https://a.example.com/?k=sekret-key-1"}`}}, mask)
	if len(results) != 1 || strings.Contains(results[0].raw, "sekret-key-1") || !strings.Contains(results[0].raw, "***") {
		t.Fatalf("secret must be masked in raw, got %+v", results)
	}
}

// A malformed Data item is dropped; the valid ones still arrive.
func TestHandleConnectorResultDropsMalformedDataItem(t *testing.T) {
	results := runDataCategory(t, "subdomains", [][]string{
		{`{"value":"a.example.com"}`, `{"value":`},
		{`not json`, `{"value":"b.example.com"}`},
	}, nil)
	want := `[{"value":"a.example.com"},{"value":"b.example.com"}]`
	if len(results) != 1 || results[0].isError || results[0].raw != want {
		t.Fatalf("want one submission of %s, got %+v", want, results)
	}
}

// Masking can break the array (the secret spans JSON syntax): items that stay
// valid when masked one by one are still delivered, the broken one is dropped.
func TestDataItemsRawFallsBackToPerItemMasking(t *testing.T) {
	mask := security.NewSecretMasker(map[string]any{"apiKey": `secret-value"}`}, nil)
	items := []json.RawMessage{json.RawMessage(`{"k":"secret-value"}`), json.RawMessage(`{"k":"other"}`)}
	raw, dropped := dataItemsRaw(items, mask)
	if raw != `[{"k":"other"}]` || dropped != 1 {
		t.Fatalf("raw=%s dropped=%d, want [{\"k\":\"other\"}] 1", raw, dropped)
	}
}

// Items arrive, then the connector goes down without Done: the platform stop
// is delivered as ONE successful submission with the array so far.
func TestHandleConnectorResultDataCategoryPartialDrain(t *testing.T) {
	resetWorkerGlobals()
	client, jobsSrv, _ := newWorkerTestSetup(t)
	proxy := connector.NewProxy()

	execID := "exec-sub-partial"
	bridgeMu.Lock()
	bridge[execID] = &bridgeEntry{jobID: "job-sub-partial", category: "subdomains", release: func() {}}
	bridgeMu.Unlock()
	resultCh := make(chan connector.ResultMsg, 4)
	proxy.Register(execID, resultCh)

	done := make(chan struct{})
	go func() {
		handleConnectorResult(context.Background(), execID, client, make(chan TuiEvent, 64), proxy, resultCh, time.Now(), time.Minute, nil, nil)
		close(done)
	}()
	proxy.ForwardResult(execID, nil, []*connectorpb.Finding{{Name: "x", Data: `{"value":"a.example.com"}`}, {Name: "y", Data: `{"value":"b.example.com"}`}})
	proxy.OnConnectorDown(execID) // no MarkDone

	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("timeout waiting for handleConnectorResult")
	}
	results := jobsSrv.getResults()
	want := `[{"value":"a.example.com"},{"value":"b.example.com"}]`
	if len(results) != 1 || results[0].isError || results[0].raw != want {
		t.Fatalf("want one non-error submission of %s, got %+v", want, results)
	}
}

// The per-execution token is the proxy password in the container's env; a tool
// that echoes it must not carry it back to core.
func TestJobMaskerHidesExecutionToken(t *testing.T) {
	mgr := execution.NewManager(runtime.NewFakeRuntime(), 0)
	spec := execution.JobSpec{Tool: "httpx", Image: "img:x"}
	execID, err := mgr.Submit(context.Background(), spec)
	if err != nil {
		t.Fatalf("mgr.Submit: %v", err)
	}
	token, ok := mgr.ExecToken(execID)
	if !ok || token == "" {
		t.Fatal("no execution token")
	}
	basic := base64.StdEncoding.EncodeToString([]byte("oasm:" + token))

	got := jobMasker(mgr, execID, spec, nil).Mask("dial socks5://oasm:" + token + "@w:26277 auth " + basic)
	if strings.Contains(got, token) || strings.Contains(got, basic) {
		t.Fatalf("token leaked: %q", got)
	}
}

// A reused warm container keeps the proxy env of the execution that created
// it, so its output carries the creator's token, not the adopter's.
func TestJobMaskerHidesReusedContainerCreatorToken(t *testing.T) {
	mgr := execution.NewManager(runtime.NewFakeRuntime(), 0)
	mgr.SetPool(execution.NewPoolManager(time.Minute, 4, 1))
	ctx := context.Background()
	spec := execution.JobSpec{Tool: "httpx", Image: "img:x"}
	creator, err := mgr.Submit(ctx, spec)
	if err != nil {
		t.Fatalf("submit creator: %v", err)
	}
	creatorToken, ok := mgr.ExecToken(creator)
	if !ok || creatorToken == "" {
		t.Fatal("no creator token")
	}
	if err := mgr.Release(ctx, creator); err != nil {
		t.Fatalf("release creator: %v", err)
	}
	reuser, err := mgr.Submit(ctx, spec)
	if err != nil {
		t.Fatalf("submit reuser: %v", err)
	}
	if tok, _ := mgr.ExecToken(reuser); tok == creatorToken {
		t.Fatal("test needs distinct tokens per execution")
	}
	basic := base64.StdEncoding.EncodeToString([]byte("oasm:" + creatorToken))

	got := jobMasker(mgr, reuser, spec, nil).Mask("HTTPS_PROXY=http://oasm:" + creatorToken + "@w:26277 auth " + basic)
	if strings.Contains(got, creatorToken) || strings.Contains(got, basic) {
		t.Fatalf("creator token leaked: %q", got)
	}
}

// runRawChunks drives one connector execution of the given category with each
// chunk delivered as Result.data (no findings), then a clean Done when done is
// true. It returns what Core received.
func runRawChunks(t *testing.T, category string, chunks []string, mask *security.SecretMasker, done bool) []capturedResult {
	t.Helper()
	raw := make([]rawChunk, len(chunks))
	for i, c := range chunks {
		raw[i] = rawChunk{data: c}
	}
	return runChunks(t, category, raw, mask, done, make(chan TuiEvent, 64))
}

type rawChunk struct {
	data     string
	findings []*connectorpb.Finding
}

// runChunks is runRawChunks with findings per chunk and the caller's event
// channel, so a test can read what was logged.
func runChunks(t *testing.T, category string, chunks []rawChunk, mask *security.SecretMasker, done bool, events chan TuiEvent) []capturedResult {
	t.Helper()
	resetWorkerGlobals()

	client, jobsSrv, _ := newWorkerTestSetup(t)
	proxy := connector.NewProxy()

	execID := "exec-raw-" + category
	bridgeMu.Lock()
	bridge[execID] = &bridgeEntry{jobID: "job-raw-" + category, category: category, release: func() {}, mask: mask}
	bridgeMu.Unlock()
	resultCh := make(chan connector.ResultMsg, 8)
	proxy.Register(execID, resultCh)

	finished := make(chan struct{})
	go func() {
		handleConnectorResult(context.Background(), execID, client, events, proxy, resultCh, time.Now(), time.Minute, nil, nil)
		close(finished)
	}()
	for _, c := range chunks {
		proxy.ForwardResult(execID, []byte(c.data), c.findings)
	}
	if done {
		proxy.MarkDone(execID)
	}
	proxy.OnConnectorDown(execID)

	select {
	case <-finished:
	case <-time.After(3 * time.Second):
		t.Fatal("timeout waiting for handleConnectorResult")
	}
	return jobsSrv.getResults()
}

func withMaxSingleDataBytes(t *testing.T, n int) {
	t.Helper()
	prev := maxSingleDataBytes
	maxSingleDataBytes = n
	t.Cleanup(func() { maxSingleDataBytes = prev })
}

// A screenshot connector that streams more than one chunk reaches Core once,
// at Done, with the last non-empty data, masked.
func TestConnectorScreenshotForwardedOnce(t *testing.T) {
	mask := security.NewSecretMasker(map[string]any{"apiKey": "sekret-key-1"}, nil)
	first := `{"screenshot":"AAAA","url":"https://a.example.com"}`
	last := `{"screenshot":"BBBB","url":"https://a.example.com/?k=sekret-key-1"}`
	results := runRawChunks(t, "screenshot", []string{first, last, ""}, mask, true)
	if len(results) != 1 {
		t.Fatalf("want exactly 1 submission, got %d: %+v", len(results), results)
	}
	want := `{"screenshot":"BBBB","url":"https://a.example.com/?k=***"}`
	if results[0].isError || results[0].raw != want {
		t.Fatalf("got isError=%t raw=%s, want %s", results[0].isError, results[0].raw, want)
	}
}

// A short job secret (a 4-character upstream proxy username) occurs in base64
// by chance: masking the screenshot field would put "***" into the image,
// which core decodes without complaint into a corrupt JPEG. Only the other
// string fields are masked.
func TestConnectorScreenshotMaskSparesBase64(t *testing.T) {
	mask := security.NewSecretMasker(nil, nil, "AAAB")
	data := `{"screenshot":"/9j/AAAB4QAAAAB","url":"https://AAAB.example.com/"}`
	results := runRawChunks(t, "screenshot", []string{data}, mask, true)
	want := `{"screenshot":"/9j/AAAB4QAAAAB","url":"https://***.example.com/"}`
	if len(results) != 1 || results[0].isError || results[0].raw != want {
		t.Fatalf("want one submission of %s, got %+v", want, results)
	}
}

// A payload that is not a JSON object has no field to spare: it is masked
// whole, as before.
func TestConnectorScreenshotMaskNonObjectWhole(t *testing.T) {
	mask := security.NewSecretMasker(nil, nil, "AAAB")
	results := runRawChunks(t, "screenshot", []string{`"xAAABx"`}, mask, true)
	if len(results) != 1 || results[0].raw != `"x***x"` {
		t.Fatalf("got %+v", results)
	}
}

// No data at all on a clean Done keeps today's single empty submission.
func TestConnectorScreenshotNoDataSubmitsEmptyOnce(t *testing.T) {
	results := runRawChunks(t, "screenshot", []string{"", ""}, nil, true)
	if len(results) != 1 || results[0].isError || results[0].raw != "" {
		t.Fatalf("want one non-error empty submission, got %+v", results)
	}
}

// A screenshot the connector delivered before the platform stopped it is
// still forwarded, as a success.
func TestConnectorScreenshotPartialDrainKeepsData(t *testing.T) {
	data := `{"screenshot":"AAAA","url":"https://a.example.com"}`
	results := runRawChunks(t, "screenshot", []string{data}, nil, false)
	if len(results) != 1 || results[0].isError || results[0].raw != data {
		t.Fatalf("want one non-error submission of %s, got %+v", data, results)
	}
}

// The connector SDK sends results as findings only (sdk/runtime Result{Findings})
// and the Obscura screenshot connector puts its {"screenshot","url"} object in
// Finding.Data: with no Result.data the last finding with JSON data is the
// payload. The others are dropped and counted in the log.
func TestConnectorScreenshotFromFindingData(t *testing.T) {
	events := make(chan TuiEvent, 64)
	mask := security.NewSecretMasker(map[string]any{"apiKey": "sekret-key-1"}, nil)
	first := `{"screenshot":"AAAA","url":"https://a.example.com"}`
	last := `{"screenshot":"BBBB","url":"https://a.example.com/?k=sekret-key-1"}`
	results := runChunks(t, "screenshot", []rawChunk{
		{findings: []*connectorpb.Finding{{Data: first}}},
		{findings: []*connectorpb.Finding{{Data: last}, {Data: "not json"}, {Data: ""}}},
		{},
	}, mask, true, events)
	want := `{"screenshot":"BBBB","url":"https://a.example.com/?k=***"}`
	if len(results) != 1 || results[0].isError || results[0].raw != want {
		t.Fatalf("want one non-error submission of %s, got %+v", want, results)
	}
	var warned bool
	for len(events) > 0 {
		if e := <-events; strings.Contains(e.Message, "dropped 2 screenshot finding(s)") {
			warned = true
		}
	}
	if !warned {
		t.Fatal("the two unused findings were not logged as dropped")
	}
}

// A screenshot in Finding.Data has the same size cap as one in Result.data.
func TestConnectorScreenshotFindingTooLargeFails(t *testing.T) {
	withMaxSingleDataBytes(t, 1<<20)
	big := `{"screenshot":"` + strings.Repeat("A", 1<<20) + `","url":"https://a.example.com"}`
	results := runChunks(t, "screenshot", []rawChunk{{findings: []*connectorpb.Finding{{Data: big}}}}, nil, true, make(chan TuiEvent, 64))
	if len(results) != 1 || !results[0].isError {
		t.Fatalf("want one error submission, got %d results", len(results))
	}
	if !strings.Contains(results[0].raw, "screenshot connector result exceeds 1 MiB") {
		t.Fatalf("unexpected error raw: %.200s", results[0].raw)
	}
}

// Result.data, when a connector sends it, wins over findings in the same
// chunk; the findings are dropped and counted (never their content) in the
// log.
func TestConnectorScreenshotDataWinsOverFindings(t *testing.T) {
	events := make(chan TuiEvent, 64)
	data := `{"screenshot":"AAAA","url":"https://a.example.com"}`
	results := runChunks(t, "screenshot", []rawChunk{{
		data:     data,
		findings: []*connectorpb.Finding{{Data: `{"screenshot":"do-not-log","url":"u"}`}, {Data: `{}`}},
	}}, nil, true, events)
	if len(results) != 1 || results[0].isError || results[0].raw != data {
		t.Fatalf("want one non-error submission of %s, got %+v", data, results)
	}
	var warned bool
	for len(events) > 0 {
		e := <-events
		if strings.Contains(e.Message, "do-not-log") {
			t.Fatalf("finding content logged: %q", e.Message)
		}
		if strings.Contains(e.Message, "dropped 2 screenshot finding(s)") {
			warned = true
		}
	}
	if !warned {
		t.Fatal("dropped findings were not logged")
	}
}

func TestConnectorScreenshotTooLargeFails(t *testing.T) {
	withMaxSingleDataBytes(t, 1<<20)
	big := `{"screenshot":"` + strings.Repeat("A", 1<<20) + `","url":"https://a.example.com"}`
	results := runRawChunks(t, "screenshot", []string{big}, nil, true)
	if len(results) != 1 || !results[0].isError {
		t.Fatalf("want one error submission, got %d results", len(results))
	}
	if !strings.Contains(results[0].raw, "screenshot connector result exceeds 1 MiB") {
		t.Fatalf("unexpected error raw: %.200s", results[0].raw)
	}
}
