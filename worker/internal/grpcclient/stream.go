package grpcclient

import (
	"context"
	"fmt"
	"runtime"
	"time"

	"oasm-worker/internal/buildinfo"
	workers "oasm-worker/internal/gen/workers"
)

// StreamCancelFunc is invoked when core-api asks the worker to stop a job.
// jobID is the correlation core owns — the worker resolves it to its execution
// id internally. runGeneration names the run of the job the cancel stops; nil
// from an older core. It runs on the stream's receive loop, which also carries
// heartbeats, so it must return promptly: anything that blocks (a container
// stop waits out a 10s grace period) belongs behind a goroutine.
type StreamCancelFunc func(jobID, reason string, runGeneration *int32)

const (
	// streamHeartbeatInterval is the default liveness cadence; the server may
	// request a different one in its register response.
	streamHeartbeatInterval = 10 * time.Second
	// streamRegisterTimeout bounds the handshake, so a half-open stream (TCP up,
	// server never answers) is retried instead of held open forever.
	streamRegisterTimeout = 15 * time.Second
	// streamFrameBuffer decouples a burst of downstream frames from the send
	// path; a full buffer blocks the receive goroutine, which applies natural
	// backpressure to the server.
	streamFrameBuffer = 16
)

// RunWorkerStream opens the bidirectional worker↔core stream and blocks until it
// ends or ctx is done.
//
// It is purely additive: identity (Join), liveness (Alive), job pull (Next) and
// results keep their existing RPCs. The stream adds the missing push channel —
// core-api telling this worker to stop a job.
func (c *Client) RunWorkerStream(ctx context.Context, onCancel StreamCancelFunc) error {
	svc := workers.NewWorkersServiceClient(c.conn)
	streamCtx, cancelStream := context.WithCancel(ctx)
	defer cancelStream()

	session, err := svc.Connect(streamCtx)
	if err != nil {
		return fmt.Errorf("open worker stream: %w", err)
	}

	// grpc-go allows one goroutine sending and one receiving; this function owns
	// every Send, the helper goroutine below owns every Recv.
	frames := make(chan *workers.CoreToWorker, streamFrameBuffer)
	recvDone := make(chan error, 1)
	go func() {
		for {
			frame, err := session.Recv()
			if err != nil {
				recvDone <- err
				return
			}
			select {
			case frames <- frame:
			case <-streamCtx.Done():
				return
			}
		}
	}()

	name, _ := c.workerName()
	osName := runtime.GOOS
	// Same enum as Join, so the same mapping applies.
	mode := mapRunMode(c.runMode)
	version := buildinfo.Current()
	token := c.auth.currentToken()
	runGeneration := true

	if err := session.Send(&workers.WorkerToCore{
		Payload: &workers.WorkerToCore_Register{
			Register: &workers.RegisterRequest{
				ApiKey:   c.apiKey,
				Token:    &token,
				Metadata: &workers.WorkerMetadata{Name: &name, Os: &osName, Mode: &mode},
				Version:  &version,
				// Core always sends run_generation; this flag only has it also
				// replay the cancels of superseded runs, which this worker tells
				// apart from the current one.
				RunGeneration: &runGeneration,
			},
		},
	}); err != nil {
		return fmt.Errorf("send register: %w", err)
	}

	heartbeat := time.NewTicker(streamHeartbeatInterval)
	defer heartbeat.Stop()
	registerDeadline := time.NewTimer(streamRegisterTimeout)
	defer registerDeadline.Stop()
	var sequence uint64

	for {
		select {
		case <-streamCtx.Done():
			return streamCtx.Err()

		case err := <-recvDone:
			return fmt.Errorf("worker stream recv: %w", err)

		case <-registerDeadline.C:
			return fmt.Errorf("worker stream: register handshake timed out after %s", streamRegisterTimeout)

		case <-heartbeat.C:
			sequence++
			if err := session.Send(&workers.WorkerToCore{
				Payload: &workers.WorkerToCore_Heartbeat{
					Heartbeat: &workers.Heartbeat{
						WorkerId: c.WorkerID(),
						Sequence: sequence,
						AtMs:     time.Now().UnixMilli(),
					},
				},
			}); err != nil {
				return fmt.Errorf("send heartbeat: %w", err)
			}

		case frame := <-frames:
			switch payload := frame.GetPayload().(type) {
			case *workers.CoreToWorker_RegisterResp:
				resp := payload.RegisterResp
				if !resp.GetAccepted() {
					return fmt.Errorf("worker stream rejected: %s", resp.GetReason())
				}
				// Handshake done: the deadline only guards the open, never the
				// long-lived workers.
				if !registerDeadline.Stop() {
					select {
					case <-registerDeadline.C:
					default:
					}
				}
				if ms := resp.GetHeartbeatIntervalMs(); ms > 0 {
					heartbeat.Reset(time.Duration(ms) * time.Millisecond)
				}
				c.logger.Success(
					"worker stream registered (worker_id=%s)", resp.GetWorkerId(),
				)

			case *workers.CoreToWorker_HeartbeatAck:
				// Liveness acknowledgement; nothing to do.

			case *workers.CoreToWorker_JobsAvailable:
				// Never block the receive loop: a hint already pending covers it.
				select {
				case c.jobsAvailable <- struct{}{}:
				default:
				}

			case *workers.CoreToWorker_Cancel:
				cancel := payload.Cancel
				if cancel.GetJobId() == "" {
					continue
				}
				c.logger.Info(
					"cancel received for job %s (reason=%s)",
					cancel.GetJobId(), cancel.GetReason(),
				)
				if onCancel != nil {
					onCancel(cancel.GetJobId(), cancel.GetReason(), cancel.RunGeneration)
				}
			}
		}
	}
}

// runWorkerStream keeps the bidirectional stream up for the life of ctx.
//
// It is deliberately independent of the Join/Alive loop: the stream is an
// additive push channel, so a core-api that does not serve it (or a stream that
// breaks) must never tear the worker down. A failed attempt is logged and
// retried with the same backoff the reconnect loop uses.
func (c *Client) runWorkerStream(ctx context.Context) {
	for ctx.Err() == nil {
		if err := c.RunWorkerStream(ctx, c.streamCancelHandler()); err != nil && ctx.Err() == nil {
			c.logger.Warning("worker stream ended: %v", err)
		}
		if !c.waitWithContext(ctx, c.reconnectDelay) {
			return
		}
	}
}
