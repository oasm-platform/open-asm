//go:build !linux

package security

// ProtectProcessMemory is a no-op outside Linux, which has no dumpable flag.
func ProtectProcessMemory() error { return nil }
