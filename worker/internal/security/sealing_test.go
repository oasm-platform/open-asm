package security

import (
	"bytes"
	"crypto/hpke"
	"encoding/hex"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"oasm-worker/internal/egress/upstream"
)

// Sealed by core-api's sealer (@hpke/core, job-secret-sealer.ts) to the key
// below, with AAD "job-1|worker-1": the interop contract between the two.
const (
	fixturePrivateKey = "7585c485a1a72bc3b66395caaa37a1940848a5acba85dfff49a0a2b446792360"
	fixtureEnc        = "041d1ac1cf51a32e95697e1b49df24a9c17531dc5082e13d19f75613022acd323a325ab9651dcbf376c3d1544a65b5e2a68077c98eb9d8aeaec4e24727653e688e"
	fixtureCiphertext = "7950c5002c44390fbb21f471ad1716712370fd4b03bab686103b30c9345a5123928e68c5d8f99bb560aa655f30bcf42114b67a296f60ebbd0655f3050b3bf4e70814171c3be8262359fc7592f474534742c86d2ffe86"
)

func fixtureKey(t *testing.T) *EncryptionKey {
	t.Helper()
	path := filepath.Join(t.TempDir(), "worker.key")
	raw, _ := hex.DecodeString(fixturePrivateKey)
	if err := os.WriteFile(path, raw, 0o600); err != nil {
		t.Fatal(err)
	}
	key, err := LoadOrCreateEncryptionKey(path)
	if err != nil {
		t.Fatalf("load fixture key: %v", err)
	}
	return key
}

func TestOpenJobSecretsOpensWhatCoreSealed(t *testing.T) {
	enc, _ := hex.DecodeString(fixtureEnc)
	ct, _ := hex.DecodeString(fixtureCiphertext)

	secrets, err := fixtureKey(t).OpenJobSecrets(enc, ct, "job-1", "worker-1")
	if err != nil {
		t.Fatalf("OpenJobSecrets: %v", err)
	}
	if secrets.Config["apiKey"] != "fixture-key" || secrets.Inputs["token"] != "fixture-token" {
		t.Fatalf("got config=%v inputs=%v", secrets.Config, secrets.Inputs)
	}
	if secrets.Upstream != nil {
		t.Fatalf("a bundle without an upstream key must open with no proxies, got %d", len(secrets.Upstream))
	}
}

func TestOpenJobSecretsRefusesAnotherJobOrWorker(t *testing.T) {
	enc, _ := hex.DecodeString(fixtureEnc)
	ct, _ := hex.DecodeString(fixtureCiphertext)
	key := fixtureKey(t)

	if _, err := key.OpenJobSecrets(enc, ct, "job-2", "worker-1"); err == nil {
		t.Fatal("opened secrets sealed for another job")
	}
	if _, err := key.OpenJobSecrets(enc, ct, "job-1", "worker-2"); err == nil {
		t.Fatal("opened secrets sealed for another worker")
	}
}

// Sealed by core-api's sealer to the same key, with AAD "job-2|worker-1", from
// the plaintext
// {"config":{},"inputs":{},"upstream":{"proxies":[{"id":"p1","name":"one","protocol":"socks5","host":"198.51.100.7","port":1080,"username":"u","password":"fixture-pass"}]}}
const (
	upstreamFixtureEnc        = "041f0063e6e54715672783e52c5cd92ed83f1bb6b2c63431e73c4a75d29c76ec28bdc3d3249c4ff9a1b5d959e6e08d5d95f90f9f94946637dfa6c1b61d7afdd603"
	upstreamFixtureCiphertext = "b15354ab80ffc11ce18faf50455450dc2caa481ef111645b6a3b35dead5f1e60c246e50d5dafa00f00d4e6bef4b1260c522912addf8387f9720862bc4c0e588615dede3a7b50130398348fe14190f85bf16b9c4671ae1aa6db9a123a2989568bcb5b9c076d32f63a23f4d0d7b3e4e99510adc86701e53b7cc880a13826bc3a3a8753b1cb8c005503eae900294c52a5ad71176475d5c5caac691f14c10b480a268aa0e7cdb8672ae8722d2a48342330f9ed4af86526be0e5dada5"
)

func TestOpenJobSecretsUpstreamFixture(t *testing.T) {
	enc, _ := hex.DecodeString(upstreamFixtureEnc)
	ct, _ := hex.DecodeString(upstreamFixtureCiphertext)

	secrets, err := fixtureKey(t).OpenJobSecrets(enc, ct, "job-2", "worker-1")
	if err != nil {
		t.Fatalf("OpenJobSecrets: %v", err)
	}
	want := upstream.Proxy{ID: "p1", Name: "one", Protocol: upstream.SOCKS5, Host: "198.51.100.7", Port: 1080, Username: "u", Password: "fixture-pass"}
	if len(secrets.Upstream) != 1 || secrets.Upstream[0] != want {
		t.Fatalf("upstream = %d proxies, first matches: %t", len(secrets.Upstream), len(secrets.Upstream) == 1 && secrets.Upstream[0] == want)
	}
}

// sealTo seals plaintext to key the way core-api does, for bundles the
// fixtures do not cover.
func sealTo(t *testing.T, key *EncryptionKey, aad, plaintext string) (enc, ct []byte) {
	t.Helper()
	pub, err := kem.NewPublicKey(key.PublicKey())
	if err != nil {
		t.Fatal(err)
	}
	enc, sender, err := hpke.NewSender(pub, hpke.HKDFSHA256(), hpke.AES256GCM(), []byte(jobSecretsInfo))
	if err != nil {
		t.Fatal(err)
	}
	ct, err = sender.Seal([]byte(aad), []byte(plaintext))
	if err != nil {
		t.Fatal(err)
	}
	return enc, ct
}

// One proxy core-api should never have saved fails the whole bundle: dropping
// it would leave the job fewer proxies than the workspace configured.
func TestOpenJobSecretsRejectsInvalidProxy(t *testing.T) {
	key := fixtureKey(t)
	cases := map[string]string{
		"bad protocol": `{"id":"p2","name":"two","protocol":"ftp","host":"198.51.100.8","port":21}`,
		"loopback":     `{"id":"p2","name":"two","protocol":"http","host":"127.0.0.1","port":8080}`,
		"port zero":    `{"id":"p2","name":"two","protocol":"http","host":"198.51.100.8","port":0}`,
		"half creds":   `{"id":"p2","name":"two","protocol":"http","host":"198.51.100.8","port":8080,"username":"u"}`,
	}
	for name, bad := range cases {
		t.Run(name, func(t *testing.T) {
			plain := `{"config":{},"inputs":{},"upstream":{"proxies":[{"id":"p1","name":"one","protocol":"socks5","host":"198.51.100.7","port":1080},` + bad + `]}}`
			enc, ct := sealTo(t, key, "job-3|worker-1", plain)
			secrets, err := key.OpenJobSecrets(enc, ct, "job-3", "worker-1")
			if err == nil {
				t.Fatalf("opened a bundle with an invalid proxy (%d proxies)", len(secrets.Upstream))
			}
			if strings.Contains(err.Error(), "198.51.100") {
				t.Fatalf("error leaks a proxy host: %v", err)
			}
		})
	}
}

func TestEncryptionKeyIsCreatedOnceAndKept(t *testing.T) {
	path := filepath.Join(t.TempDir(), "worker.key")

	first, err := LoadOrCreateEncryptionKey(path)
	if err != nil {
		t.Fatalf("create: %v", err)
	}
	second, err := LoadOrCreateEncryptionKey(path)
	if err != nil {
		t.Fatalf("reload: %v", err)
	}

	if !bytes.Equal(first.PublicKey(), second.PublicKey()) || len(first.PublicKey()) != 65 {
		t.Fatalf("public key not kept: %x vs %x", first.PublicKey(), second.PublicKey())
	}
}
