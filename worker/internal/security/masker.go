package security

import (
	"encoding/json"
	"regexp"
	"slices"
	"sort"
	"strings"
)

// sensitiveName matches the config keys core-api encrypts and masks as
// secrets (SENSITIVE_NAME_RE in tool-config-profiles.crypto.ts).
var sensitiveName = regexp.MustCompile(`(?i)(password|passwd|secret|token|api_?key|access_?key)`)

// minSecretLength keeps very short values from shredding ordinary output.
const minSecretLength = 4

const secretMask = "***"

// SecretMasker hides a job's credentials in text the worker logs or sends
// back to core-api (container logs, raw results, error messages): a tool
// that echoes its command line or config must not leak them further.
type SecretMasker struct {
	replacer *strings.Replacer
	secrets  []string
}

// NewSecretMasker collects the secrets of one job: the string config values
// under a secret-looking key, the repository token input, and extra (values
// that live outside config and inputs, such as upstream proxy credentials).
func NewSecretMasker(config, inputs map[string]any, extra ...string) *SecretMasker {
	secrets := slices.Clone(extra)
	for key, value := range config {
		if s, ok := value.(string); ok && sensitiveName.MatchString(key) {
			secrets = append(secrets, s)
		}
	}
	if s, ok := inputs["token"].(string); ok {
		secrets = append(secrets, s)
	}

	secrets = slices.DeleteFunc(secrets, func(s string) bool { return len(s) < minSecretLength })
	for _, s := range slices.Clone(secrets) {
		for _, form := range jsonForms(s) {
			// Again for a JSON document inside a JSON string: a finding's data.
			secrets = append(append(secrets, form), jsonForms(form)...)
		}
	}

	// Longest first, so a secret that contains another is hidden whole.
	sort.Slice(secrets, func(i, j int) bool { return len(secrets[i]) > len(secrets[j]) })
	var pairs []string
	for _, s := range secrets {
		pairs = append(pairs, s, secretMask)
	}
	if len(pairs) == 0 {
		return nil
	}
	return &SecretMasker{replacer: strings.NewReplacer(pairs...), secrets: secrets}
}

// jsonForms returns how s reads inside a JSON string where that differs from s:
// with and without the escapes encoding/json adds for HTML.
func jsonForms(s string) []string {
	var forms []string
	for _, html := range []bool{true, false} {
		var b strings.Builder
		enc := json.NewEncoder(&b)
		enc.SetEscapeHTML(html)
		if enc.Encode(s) != nil {
			continue // a string always encodes
		}
		form := strings.TrimSuffix(strings.TrimPrefix(strings.TrimSuffix(b.String(), "\n"), `"`), `"`)
		if form != s && !slices.Contains(forms, form) {
			forms = append(forms, form)
		}
	}
	return forms
}

// Mask returns text with every secret replaced. A nil masker (a job without
// secrets) returns text unchanged.
func (m *SecretMasker) Mask(text string) string {
	if m == nil {
		return text
	}
	// The replacer copies the text twice, also when there is nothing to hide:
	// that is nearly always, and a result can be many MiB.
	if !slices.ContainsFunc(m.secrets, func(s string) bool { return strings.Contains(text, s) }) {
		return text
	}
	return m.replacer.Replace(text)
}
