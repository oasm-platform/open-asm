package security

import "golang.org/x/sys/unix"

// ProtectProcessMemory makes the process non-dumpable: /proc/<pid>/mem and
// environ become root-owned, and same-user ptrace and core dumps are refused.
// Agent host commands run as the worker's user, and what the worker holds (its
// API key, tokens, the interception CA key) is not theirs. Both entry points
// call it first; loadInterceptionCA calls it again as the condition for
// creating the CA. Children are unaffected: execve makes them dumpable again.
func ProtectProcessMemory() error {
	return unix.Prctl(unix.PR_SET_DUMPABLE, 0, 0, 0, 0)
}
