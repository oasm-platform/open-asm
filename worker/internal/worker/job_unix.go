//go:build !windows

package worker

import (
	"errors"
	"os"
	"syscall"
)

func newSysProcAttr() *syscall.SysProcAttr {
	return &syscall.SysProcAttr{Setpgid: true}
}

// killCommand kills a command started with newSysProcAttr and everything it
// left running in its process group. Call it before Wait returns: after that
// the group id may belong to someone else.
func killCommand(p *os.Process) error {
	err := syscall.Kill(-p.Pid, syscall.SIGKILL)
	if errors.Is(err, syscall.ESRCH) {
		return os.ErrProcessDone
	}
	return err
}
