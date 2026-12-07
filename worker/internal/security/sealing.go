package security

import (
	"crypto/ecdh"
	"crypto/hpke"
	"encoding/json"
	"errors"
	"fmt"
	"os"

	"oasm-worker/internal/egress/upstream"
)

// jobSecretsInfo is the HPKE info core-api seals job secrets with
// (JOB_SECRETS_INFO in job-secret-sealer.ts).
const jobSecretsInfo = "oasm job secrets v1"

var kem = hpke.DHKEM(ecdh.P256())

// EncryptionKey is the worker's HPKE key pair. The public half is sent on
// Join; core-api then seals every job's config and secret inputs to it, so
// they cross the network, proxies and logs only as ciphertext.
type EncryptionKey struct {
	priv hpke.PrivateKey
}

// LoadOrCreateEncryptionKey reads the private key stored at path, or creates
// one there (0600) on the first start. Keep it with the join token: core-api
// keeps the first key a worker identity registered.
func LoadOrCreateEncryptionKey(path string) (*EncryptionKey, error) {
	raw, err := os.ReadFile(path)
	if err == nil {
		priv, err := kem.NewPrivateKey(raw)
		if err != nil {
			return nil, fmt.Errorf("encryption key %s: %w", path, err)
		}
		return &EncryptionKey{priv: priv}, nil
	}
	if !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}

	priv, err := kem.GenerateKey()
	if err != nil {
		return nil, err
	}
	raw, err = priv.Bytes()
	if err != nil {
		return nil, err
	}
	if err := os.WriteFile(path, raw, 0o600); err != nil {
		return nil, err
	}
	return &EncryptionKey{priv: priv}, nil
}

// PublicKey is the uncompressed P-256 point sent to core-api.
func (k *EncryptionKey) PublicKey() []byte {
	return k.priv.PublicKey().Bytes()
}

// JobSecrets is what a Job.sealed bundle carries. Upstream is the
// workspace's ordered upstream proxy list, nil when it has none. Never log a
// JobSecrets: only the exported Upstream field keeps the proxies' redaction.
type JobSecrets struct {
	Config, Inputs map[string]any
	Upstream       []upstream.Proxy
}

// wireProxy is a proxy as core-api seals it. upstream.Proxy has no JSON tags
// and redacts itself on Marshal, so the bundle decodes through this instead.
type wireProxy struct {
	ID       string `json:"id"`
	Name     string `json:"name"`
	Protocol string `json:"protocol"`
	Host     string `json:"host"`
	Port     int    `json:"port"`
	Username string `json:"username"`
	Password string `json:"password"`
}

// OpenJobSecrets opens a Job.sealed bundle. It fails unless the bundle was
// sealed to this key for exactly this job and worker (the AAD), and unless
// every upstream proxy in it is valid: dropping a bad one would run the job
// through fewer proxies than the workspace configured.
func (k *EncryptionKey) OpenJobSecrets(enc, ciphertext []byte, jobID, workerID string) (JobSecrets, error) {
	recipient, err := hpke.NewRecipient(enc, k.priv, hpke.HKDFSHA256(), hpke.AES256GCM(), []byte(jobSecretsInfo))
	if err != nil {
		return JobSecrets{}, err
	}
	plain, err := recipient.Open([]byte(jobID+"|"+workerID), ciphertext)
	if err != nil {
		return JobSecrets{}, fmt.Errorf("open job secrets: %w", err)
	}
	var bundle struct {
		Config   map[string]any `json:"config"`
		Inputs   map[string]any `json:"inputs"`
		Upstream *struct {
			Proxies []wireProxy `json:"proxies"`
		} `json:"upstream"`
	}
	if err := json.Unmarshal(plain, &bundle); err != nil {
		// A json error quotes no input value, only offsets and types.
		return JobSecrets{}, fmt.Errorf("open job secrets: %w", err)
	}
	secrets := JobSecrets{Config: bundle.Config, Inputs: bundle.Inputs}
	if bundle.Upstream == nil {
		return secrets, nil
	}
	for i, w := range bundle.Upstream.Proxies {
		p := upstream.Proxy{ID: w.ID, Name: w.Name, Protocol: upstream.Protocol(w.Protocol), Host: w.Host, Port: w.Port, Username: w.Username, Password: w.Password}
		if err := p.Validate(); err != nil {
			// Validate errors never carry the offending value.
			return JobSecrets{}, fmt.Errorf("open job secrets: upstream proxy %d: %w", i+1, err)
		}
		secrets.Upstream = append(secrets.Upstream, p)
	}
	return secrets, nil
}
