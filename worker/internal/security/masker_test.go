package security

import (
	"bytes"
	"encoding/json"
	"strings"
	"testing"
)

func TestSecretMaskerHidesTheJobSecrets(t *testing.T) {
	m := NewSecretMasker(
		map[string]any{"apiKey": "nessus-key-123", "accessKey": "AKIA0000", "rateLimit": "50", "url": "https://scan.example"},
		map[string]any{"token": "glpat-abcdef", "target": "example.com"},
	)

	got := m.Mask("using nessus-key-123 and AKIA0000 to clone with glpat-abcdef against example.com at rate 50 on https://scan.example")

	want := "using *** and *** to clone with *** against example.com at rate 50 on https://scan.example"
	if got != want {
		t.Fatalf("Mask() = %q\nwant      %q", got, want)
	}
}

func TestSecretMaskerHidesTheLongerSecretFirst(t *testing.T) {
	m := NewSecretMasker(map[string]any{"password": "hunter2", "token": "hunter2-extended"}, nil)

	if got := m.Mask("hunter2-extended"); got != "***" {
		t.Fatalf("Mask() = %q, want the whole longer secret hidden", got)
	}
}

func TestSecretMaskerIgnoresTooShortValues(t *testing.T) {
	// Masking "ab" would shred ordinary output.
	m := NewSecretMasker(map[string]any{"token": "ab"}, nil)

	if got := m.Mask("tab table"); got != "tab table" {
		t.Fatalf("Mask() = %q", got)
	}
}

func TestNilSecretMaskerPassesThrough(t *testing.T) {
	var m *SecretMasker

	if got := m.Mask("plain"); got != "plain" {
		t.Fatalf("Mask() = %q", got)
	}
}

// Extra secrets (a job's upstream proxy credentials) are masked like config
// secrets: longest first, too-short ones ignored, and a masker exists even
// when the job has no other secret.
func TestMaskerExtraSecrets(t *testing.T) {
	m := NewSecretMasker(nil, nil, "proxy-user", "proxy-pass-1", "", "ab", "cHJveHktdXNlcjpwcm94eS1wYXNzLTE=")

	got := m.Mask("dial proxy-user:proxy-pass-1 auth cHJveHktdXNlcjpwcm94eS1wYXNzLTE= tab")
	want := "dial ***:*** auth *** tab"
	if got != want {
		t.Fatalf("Mask() = %q\nwant      %q", got, want)
	}
	if NewSecretMasker(nil, nil, "", "ab") != nil {
		t.Fatal("a masker with nothing to hide must stay nil")
	}
}

// Findings and most tool output are JSON, where a secret with a quote, a
// backslash or an HTML character does not look like the configured one.
func TestSecretMaskerHidesSecretsInsideJSON(t *testing.T) {
	const secret = `pa"ss\w<o>rd&1`
	m := NewSecretMasker(map[string]any{"password": secret}, nil)

	html, err := json.Marshal(map[string]string{"cmd": "login " + secret + " ok"})
	if err != nil {
		t.Fatal(err)
	}
	var plain bytes.Buffer
	enc := json.NewEncoder(&plain)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(map[string]string{"cmd": "login " + secret + " ok"}); err != nil {
		t.Fatal(err)
	}
	for _, text := range []string{string(html), strings.TrimSpace(plain.String())} {
		if got, want := m.Mask(text), `{"cmd":"login *** ok"}`; got != want {
			t.Errorf("Mask(%s) = %s, want %s", text, got, want)
		}
	}
	if got := m.Mask("login " + secret); got != "login ***" {
		t.Errorf("Mask() = %q, want the plain form hidden too", got)
	}
}

// A finding's data is a JSON document, which is a string of the JSON that core
// gets: a secret in it is escaped twice.
func TestSecretMaskerHidesSecretsInsideNestedJSON(t *testing.T) {
	const secret = `pa"ss\w<o>rd&1`
	m := NewSecretMasker(map[string]any{"password": secret}, nil)
	for _, escapeHTML := range []bool{true, false} {
		var inner bytes.Buffer
		enc := json.NewEncoder(&inner)
		enc.SetEscapeHTML(escapeHTML)
		if err := enc.Encode(map[string]string{"cmd": secret}); err != nil {
			t.Fatal(err)
		}
		outer, err := json.Marshal(map[string]string{"data": strings.TrimSpace(inner.String())})
		if err != nil {
			t.Fatal(err)
		}
		if got, want := m.Mask(string(outer)), `{"data":"{\"cmd\":\"***\"}"}`; got != want {
			t.Errorf("escapeHTML %v: Mask(%s) = %s, want %s", escapeHTML, outer, got, want)
		}
	}
}

// The escapes make a short value long enough to be masked, in every URL.
func TestSecretMaskerIgnoresShortValuesInJSONToo(t *testing.T) {
	m := NewSecretMasker(map[string]any{"password": "&"}, nil)
	if text := `{"url":"/?a=1\u0026b=2"}`; m.Mask(text) != text {
		t.Errorf("Mask() = %s, want it unchanged", m.Mask(text))
	}
}
