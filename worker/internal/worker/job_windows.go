//go:build windows

package worker

import (
	"os"
	"syscall"
)

func newSysProcAttr() *syscall.SysProcAttr {
	return &syscall.SysProcAttr{
		CreationFlags: syscall.CREATE_NEW_PROCESS_GROUP,
	}
}

// killCommand kills the command's shell only: Windows has no process group to
// kill as a whole.
func killCommand(p *os.Process) error { return p.Kill() }
