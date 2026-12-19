package config

import (
	"testing"

	"github.com/spf13/viper"
)

func TestLoadConfigBrowserBackendDefaultsToChromium(t *testing.T) {
	viper.Reset()
	cfg, err := LoadConfig()
	if err != nil {
		t.Fatalf("LoadConfig: %v", err)
	}
	if got, err := BrowserBackend(*cfg); err != nil || got != BrowserBackendChromium {
		t.Fatalf("BrowserBackend = %q, %v; want chromium", got, err)
	}
}

func TestBrowserBackendValidation(t *testing.T) {
	for in, want := range map[string]string{
		"":           BrowserBackendChromium,
		"chromium":   BrowserBackendChromium,
		" Obscura ":  BrowserBackendObscura,
		"OBSCURA":    BrowserBackendObscura,
		"\tchromium": BrowserBackendChromium,
	} {
		got, err := BrowserBackend(Config{BrowserBackend: in})
		if err != nil || got != want {
			t.Errorf("BrowserBackend(%q) = %q, %v; want %q", in, got, err, want)
		}
	}
	for _, bad := range []string{"firefox", "chrome", "obscura,chromium", "off"} {
		if got, err := BrowserBackend(Config{BrowserBackend: bad}); err == nil {
			t.Errorf("BrowserBackend(%q) = %q, want an error", bad, got)
		}
	}
}
