package config

import (
	"strings"
	"testing"

	"github.com/spf13/viper"
)

// Unset means auto, so an operator who sets nothing gets the sandbox where a
// container engine makes it possible.
func TestLoadConfigAgentSandboxDefaults(t *testing.T) {
	viper.Reset()
	cfg, err := LoadConfig()
	if err != nil {
		t.Fatalf("LoadConfig: %v", err)
	}
	if cfg.AgentSandbox != AgentSandboxAuto || cfg.AgentSandboxImage != "" || cfg.AgentSandboxToolsSource != "" {
		t.Fatalf("defaults = %q/%q/%q, want auto and empty", cfg.AgentSandbox, cfg.AgentSandboxImage, cfg.AgentSandboxToolsSource)
	}
}

func TestLoadConfigAgentSandboxFromEnv(t *testing.T) {
	t.Setenv("WORKER_AGENT_SANDBOX_IMAGE", "oasm/oasm-worker:1.2.3")
	t.Setenv("WORKER_AGENT_SANDBOX_TOOLS_SOURCE", "tools-vol")
	for value, want := range map[string]AgentSandboxMode{
		"":      AgentSandboxAuto,
		"auto":  AgentSandboxAuto,
		" Auto": AgentSandboxAuto,
		"true":  AgentSandboxOn,
		"1":     AgentSandboxOn,
		"false": AgentSandboxOff,
		"0":     AgentSandboxOff,
	} {
		viper.Reset()
		t.Setenv("WORKER_AGENT_SANDBOX", value)
		cfg, err := LoadConfig()
		if err != nil {
			t.Fatalf("WORKER_AGENT_SANDBOX=%q: %v", value, err)
		}
		if cfg.AgentSandbox != want || cfg.AgentSandboxImage != "oasm/oasm-worker:1.2.3" || cfg.AgentSandboxToolsSource != "tools-vol" {
			t.Errorf("WORKER_AGENT_SANDBOX=%q: got %q/%q/%q, want %q", value, cfg.AgentSandbox, cfg.AgentSandboxImage, cfg.AgentSandboxToolsSource, want)
		}
	}
}

// A typo must not quietly decide where agent commands run.
func TestLoadConfigRefusesAnInvalidAgentSandbox(t *testing.T) {
	for _, value := range []string{"off", "flase", "2"} {
		viper.Reset()
		t.Setenv("WORKER_AGENT_SANDBOX", value)
		if _, err := LoadConfig(); err == nil || !strings.Contains(err.Error(), "WORKER_AGENT_SANDBOX") {
			t.Errorf("WORKER_AGENT_SANDBOX=%q: err = %v, want a refusal that names the variable", value, err)
		}
	}
}
