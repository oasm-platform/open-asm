package cli

import (
	"os"
	"os/exec"
	"strings"
	"testing"

	"golang.org/x/sys/unix"
)

// What the worker holds in memory and in its environment is not for the
// commands it runs, whatever is configured and even when starting fails.
func TestEntryPointsProtectTheProcess(t *testing.T) {
	if os.Getuid() == 0 {
		t.Skip("root reads every process")
	}
	entries := map[string]func() error{"App": App, "AppHeadless": AppHeadless}
	if name := os.Getenv("CLI_TEST_ENTRY"); name != "" {
		if err := unix.Prctl(unix.PR_SET_DUMPABLE, 1, 0, 0, 0); err != nil {
			t.Fatal(err)
		}
		if err := entries[name](); err == nil {
			t.Fatal("the entry point started without an API key")
		}
		out, _ := exec.Command("sh", "-c", `cat "/proc/$PPID/environ" >/dev/null 2>&1 && echo readable || echo denied`).Output()
		if got := strings.TrimSpace(string(out)); got != "denied" {
			t.Fatalf("a child process reading the worker's environment: %q, want denied", got)
		}
		return
	}
	for name := range entries {
		t.Run(name, func(t *testing.T) {
			// Its own process: the protection cannot be taken back
			cmd := exec.Command(os.Args[0], "-test.run=^TestEntryPointsProtectTheProcess$")
			cmd.Dir = t.TempDir()
			cmd.Env = append(os.Environ(), "CLI_TEST_ENTRY="+name, "WORKER_API_KEY=", "WORKER_EGRESS_TLS_INTERCEPT=off")
			if out, err := cmd.CombinedOutput(); err != nil {
				t.Fatalf("%v\n%s", err, out)
			}
		})
	}
}
