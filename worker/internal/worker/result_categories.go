package worker

import (
	"encoding/json"

	"oasm-worker/internal/connector"
)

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
	// resultSingleData: one JSON payload (singleDataPayload), of which only
	// the last non-empty one counts, submitted once at Done.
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

// singleDataPayload is a single-data chunk's payload and how many of its
// findings go unused. Result.data wins when set; else the payload is the last
// finding whose Data is JSON, which is how the connector SDK sends results
// (it never sets Result.data).
func singleDataPayload(msg connector.ResultMsg) (payload string, dropped int) {
	if len(msg.Data) > 0 {
		return string(msg.Data), len(msg.Findings)
	}
	for i := len(msg.Findings) - 1; i >= 0; i-- {
		if d := msg.Findings[i].GetData(); d != "" && json.Valid([]byte(d)) {
			return d, len(msg.Findings) - 1
		}
	}
	return "", len(msg.Findings)
}
