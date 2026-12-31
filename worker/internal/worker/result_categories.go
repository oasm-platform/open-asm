package worker

import (
	"bytes"
	"encoding/json"

	"oasm-worker/internal/connector"
	"oasm-worker/internal/security"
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

// aggregated reports whether a resultTyped category is submitted once at Done
// rather than chunk by chunk.
func aggregated(category string) bool {
	switch category {
	case "vulnerabilities", "url_discovery", "ports_scanner":
		return true
	default:
		return false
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

// maskSingleData masks a single-data payload. A JSON object keeps its
// "screenshot" string as is: a short job secret (a 4-character proxy
// username) occurs in base64 by chance, and "***" there corrupts the image
// without any decode error in core. Every other field is masked. Anything
// else is masked whole.
func maskSingleData(mask *security.SecretMasker, data string) string {
	if mask == nil || data == "" {
		return mask.Mask(data)
	}
	var obj map[string]json.RawMessage
	if json.Unmarshal([]byte(data), &obj) != nil || obj == nil {
		return mask.Mask(data)
	}
	for k, v := range obj {
		var str string
		isString := json.Unmarshal(v, &str) == nil && bytes.HasPrefix(bytes.TrimSpace(v), []byte(`"`))
		switch {
		case k == "screenshot" && isString:
		case isString:
			obj[k] = encodeJSON(mask.Mask(str))
		default:
			if m := json.RawMessage(mask.Mask(string(v))); json.Valid(m) {
				obj[k] = m
			} else {
				obj[k] = encodeJSON("***")
			}
		}
	}
	return string(encodeJSON(obj))
}

// encodeJSON is json.Marshal without HTML escaping: the payload is data, not
// markup, and core reads it back with JSON.parse.
func encodeJSON(v any) json.RawMessage {
	var b bytes.Buffer
	enc := json.NewEncoder(&b)
	enc.SetEscapeHTML(false)
	_ = enc.Encode(v)
	return bytes.TrimRight(b.Bytes(), "\n")
}
