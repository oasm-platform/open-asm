package worker

import "sync"

// jobSlots counts the jobs this worker holds and decides how many more it may
// claim.
type jobSlots struct {
	mu      sync.Mutex
	running int
	// limit is a hard ceiling; 0 = none.
	limit int
	// fits reports how many more jobs the free resources have room for, given
	// the running ones; nil = only limit counts.
	fits func(running int) int
	// stalled reports the held jobs that have waited long for a container. They
	// do not count against limit.
	stalled func() int
}

func (s *jobSlots) availableLocked() int {
	free := s.limit - s.running
	if s.stalled != nil {
		free += s.stalled()
	}
	if s.fits != nil {
		n := s.fits(s.running)
		if s.running == 0 {
			// A node smaller than the estimate for one job must still work.
			n = max(n, 1)
		}
		if s.limit == 0 {
			free = n
		} else {
			free = min(free, n)
		}
	}
	return max(0, free)
}

// Available reports how many more jobs the worker can take now.
func (s *jobSlots) Available() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.availableLocked()
}

// Running reports the jobs held, from the claim until core has the outcome.
func (s *jobSlots) Running() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.running
}

// reserve takes every available slot and returns how many that is.
func (s *jobSlots) reserve() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	n := s.availableLocked()
	s.running += n
	return n
}

func (s *jobSlots) release(n int) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.running -= n
}
