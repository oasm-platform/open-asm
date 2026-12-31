package config

import "testing"

func TestLoadConfigReadsTheTLSSettings(t *testing.T) {
	want := TLSConfig{Enabled: true, CAFile: "/ca", CertFile: "/cert", KeyFile: "/key", ServerName: "core"}
	t.Setenv("WORKER_TLS_ENABLED", "true")
	t.Setenv("WORKER_TLS_CA_FILE", want.CAFile)
	t.Setenv("WORKER_TLS_CERT_FILE", want.CertFile)
	t.Setenv("WORKER_TLS_KEY_FILE", want.KeyFile)
	t.Setenv("WORKER_TLS_SERVER_NAME", want.ServerName)
	cfg, err := LoadConfig()
	if err != nil {
		t.Fatal(err)
	}
	if cfg.TLS != want {
		t.Fatalf("TLS = %+v, want %+v", cfg.TLS, want)
	}
}
