package worker

import "testing"

func TestResultModeFor(t *testing.T) {
	cases := map[string]resultMode{
		"subdomains":      resultDataArray,
		"http_probe":      resultDataArray,
		"screenshot":      resultSingleData,
		"vulnerabilities": resultTyped,
		"url_discovery":   resultTyped,
		"ports_scanner":   resultTyped,
		"custom_category": resultTyped,
		"":                resultTyped,
	}
	for category, want := range cases {
		if got := resultModeFor(category); got != want {
			t.Errorf("resultModeFor(%q) = %v, want %v", category, got, want)
		}
	}
}
