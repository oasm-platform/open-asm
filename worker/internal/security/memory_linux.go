package security

import "golang.org/x/sys/unix"

// ProtectProcessMemory makes the process non-dumpable: /proc/<pid>/mem and
// environ become root-owned, and same-user ptrace and core dumps are refused.
// Agent host commands run as the worker's user, and without this they could
// read the in-memory interception CA key wherever kernel.yama.ptrace_scope is
// 0. Children are unaffected: execve makes them dumpable again.
func ProtectProcessMemory() error {
	return unix.Prctl(unix.PR_SET_DUMPABLE, 0, 0, 0, 0)
}
