// Package ack holds the rule that keeps a message safe: seira-wa confirms a message to WhatsApp only
// after the Seira server says it is in a durable store (or was dropped on purpose). If the server
// stays silent, says "failed", or the pipe breaks, the message stays unconfirmed and WhatsApp sends
// it again.
package ack

import (
	"context"
	"encoding/json"
	"errors"
	"sync"
	"time"
)

// DefaultTimeout is how long the gate waits for the server (AC-30).
const DefaultTimeout = 10 * time.Second

// Outcomes that the server may send in a `stored` command.
const (
	Stored    = "stored"
	Duplicate = "duplicate"
	Discarded = "discarded"
	Failed    = "failed"
)

var (
	ErrTimeout   = errors.New("server did not confirm the message in time")
	ErrNotStored = errors.New("server did not store the message")
	ErrBusy      = errors.New("event is already waiting for an answer")
)

// FrameWriter sends one frame to the server.
type FrameWriter interface {
	WriteFrame(frame json.RawMessage) error
}

type key struct {
	number string
	event  string
}

// Gate pairs each event that needs storage with the server's answer.
type Gate struct {
	out     FrameWriter
	timeout time.Duration

	mu      sync.Mutex
	pending map[key]chan string
}

// New makes a gate. A timeout of zero or less means DefaultTimeout.
func New(out FrameWriter, timeout time.Duration) *Gate {
	if timeout <= 0 {
		timeout = DefaultTimeout
	}
	return &Gate{out: out, timeout: timeout, pending: make(map[key]chan string)}
}

// Deliver sends the frame and waits for the answer. It returns nil only when the server answered
// stored, duplicate or discarded. For every other result the caller must not confirm the message to
// WhatsApp.
func (g *Gate) Deliver(ctx context.Context, number, event string, frame json.RawMessage) error {
	k := key{number: number, event: event}
	answer := make(chan string, 1)

	g.mu.Lock()
	if _, waiting := g.pending[k]; waiting {
		g.mu.Unlock()
		return ErrBusy
	}
	g.pending[k] = answer
	g.mu.Unlock()
	defer g.forget(k, answer)

	if err := g.out.WriteFrame(frame); err != nil {
		return err
	}
	timer := time.NewTimer(g.timeout)
	defer timer.Stop()
	select {
	case outcome := <-answer:
		if confirms(outcome) {
			return nil
		}
		return ErrNotStored
	case <-timer.C:
		return ErrTimeout
	case <-ctx.Done():
		return ctx.Err()
	}
}

// Resolve passes the server's answer to the waiting Deliver. It returns false when no event waits
// for that answer: it was unknown, repeated, or came after the timeout. A late answer never
// changes a result that Deliver already gave.
func (g *Gate) Resolve(number, event, outcome string) bool {
	k := key{number: number, event: event}
	g.mu.Lock()
	answer, waiting := g.pending[k]
	if waiting {
		delete(g.pending, k)
	}
	g.mu.Unlock()
	if !waiting {
		return false
	}
	answer <- outcome // buffered: never blocks
	return true
}

func (g *Gate) forget(k key, answer chan string) {
	g.mu.Lock()
	if g.pending[k] == answer {
		delete(g.pending, k)
	}
	g.mu.Unlock()
}

func confirms(outcome string) bool {
	return outcome == Stored || outcome == Duplicate || outcome == Discarded
}
