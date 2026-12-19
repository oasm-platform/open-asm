package worker

import "oasm-worker/internal/connector"

// resultMode is how handleConnectorResult turns a category's connector
// results into the submission Core receives.
type resultMode int

const (
	// resultTyped: the category's own path. vulnerabilities, url_discovery
	// and ports_scanner aggregate typed findings and submit once at Done;
	// any other category forwards each chunk's Result.data as it arrives.
	resultTyped resultMode = iota
	// resultDataArray: Finding.data items (one JSON object each), submitted
	// once at Done as a JSON array.
	resultDataArray
	// resultSingleData: one Result.data payload, of which only the last
	// non-empty one counts, submitted once at Done.
	resultSingleData
)

func resultModeFor(category string) resultMode {
	switch category {
	case "subdomains", "http_probe":
		return resultDataArray
	case "screenshot":
		return resultSingleData
	default:
		return resultTyped
	}
}

// maxDataRawBytes caps the JSON array of a data category's items. core-api
// refuses gRPC messages over 64 MiB (maxReceiveMessageLength, core-api
// src/main.ts); 1 MiB is left for the rest of the message. A var so tests can
// shrink it.
var maxDataRawBytes = 63 << 20

// maxSingleDataBytes caps a single-data result: the connector gateway refuses
// larger messages, so a larger payload cannot be whole. A var so tests can
// shrink it.
var maxSingleDataBytes = connector.MaxMessageBytes
