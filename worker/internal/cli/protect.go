package cli

import (
	"fmt"
	"os"

	"oasm-worker/internal/security"
)

// protectProcess keeps the worker's memory and environment from other
// processes of its user. Called before the configuration is read, so no
// secret is held unprotected. A worker that cannot do it still runs.
func protectProcess() {
	if err := security.ProtectProcessMemory(); err != nil {
		fmt.Fprintf(os.Stderr, "WARNING: cannot protect the worker's memory from other processes of its user: %v\n", err)
	}
}
