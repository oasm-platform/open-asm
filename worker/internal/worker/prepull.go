package worker

import (
	"context"
	"slices"
	"sync"
)

// prePullConcurrency bounds the background pulls so they leave bandwidth and
// engine capacity to the jobs that run meanwhile.
const prePullConcurrency = 2

// imagePuller pulls an image unless the engine already holds it.
type imagePuller interface {
	EnsureImage(ctx context.Context, ref string) (pulled bool, err error)
}

type prePullLogger interface {
	Info(format string, args ...any)
	Warning(format string, args ...any)
}

// prePuller pulls the preinstalled connector images core lists on Join, in the
// background, so the first discovery job after an install or upgrade does not
// wait on the pull. Jobs never wait on it: one that needs an image still being
// pulled pulls it itself (the engine shares the layers).
type prePuller struct {
	ctx    context.Context
	puller imagePuller
	log    prePullLogger
	slots  chan struct{}

	mu sync.Mutex
	// pulling holds the images with a pull in flight, so a rejoin meanwhile
	// does not start a second one. Nothing is remembered once a pull ends:
	// the image may be pruned before the next join, and EnsureImage's inspect
	// is what decides whether it is present.
	pulling map[string]struct{}
	wg      sync.WaitGroup
}

// newPrePuller returns a pre-puller whose pulls end when ctx (the worker's
// lifetime) does.
func newPrePuller(ctx context.Context, puller imagePuller, log prePullLogger) *prePuller {
	return &prePuller{
		ctx:     ctx,
		puller:  puller,
		log:     log,
		slots:   make(chan struct{}, prePullConcurrency),
		pulling: map[string]struct{}{},
	}
}

// Pull ensures every image not already being pulled (inspect, then pull if
// absent), and returns at once. Called after each join with core's current
// list.
func (p *prePuller) Pull(images []string) {
	for _, ref := range images {
		if ref == "" {
			continue
		}
		p.mu.Lock()
		_, busy := p.pulling[ref]
		if !busy {
			p.pulling[ref] = struct{}{}
		}
		p.mu.Unlock()
		if busy {
			continue
		}
		p.wg.Add(1)
		go p.pull(ref)
	}
}

func (p *prePuller) pull(ref string) {
	defer p.wg.Done()
	defer func() {
		p.mu.Lock()
		delete(p.pulling, ref)
		p.mu.Unlock()
	}()

	select {
	case p.slots <- struct{}{}:
	case <-p.ctx.Done():
		return
	}
	defer func() { <-p.slots }()
	if p.ctx.Err() != nil {
		return
	}

	pulled, err := p.puller.EnsureImage(p.ctx, ref)
	switch {
	case p.ctx.Err() != nil:
		// Shutdown, not a failure.
	case err != nil:
		p.log.Warning("pre-pull of %s failed, the first job that needs it will pull it: %v", ref, err)
	case pulled:
		p.log.Info("pre-pulled connector image %s", ref)
	}
}

// prePullImages is the pre-pull list of a join: core's preinstalled images,
// plus WORKER_BROWSER_IMAGE (dev only) when set, which core does not know.
func prePullImages(core []string, browserImage string) []string {
	if browserImage == "" {
		return core
	}
	return append(slices.Clone(core), browserImage)
}
