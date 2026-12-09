// Package engine runs the command loop of seira-wa. It reads commands from the server, hands them
// to a Backend (the WhatsApp client) and writes the events that answer them. It opens no network
// port: it speaks only over the two pipes that it is given.
package engine

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"sync"
	"sync/atomic"
	"time"

	"github.com/seira-bot/seira/seira-wa/ack"
	"github.com/seira-bot/seira/seira-wa/stdio"
	"github.com/seira-bot/seira/seira-wa/wire"
)

// MaxInFlight is how many commands may run at the same time. More get the result rate_limited.
const MaxInFlight = 16

// A Backend that fails a command with one of these errors makes the matching result error. Any other
// error becomes `failed`. The text of an error never goes on the wire.
var (
	ErrNotLinked   = errors.New("number is not linked")
	ErrNotFound    = errors.New("not found")
	ErrInvalid     = errors.New("invalid request")
	ErrRejected    = errors.New("rejected")
	ErrRateLimited = errors.New("rate limited")
)

// Code is a QR code or a phone pairing code with its lifetime in seconds.
type Code struct {
	Value     string
	ExpiresIn int
}

// Backend is the WhatsApp client. The whatsmeow client implements it.
type Backend interface {
	// LinkQR pairs a number with a QR code. It calls `code` for every code that WhatsApp issues, at
	// once, and returns when the number is linked or the attempt ends.
	LinkQR(ctx context.Context, number string, code func(Code)) error
	// LinkCode pairs a number with a code that the person types on the phone. It calls `code` with
	// the pairing code, then returns when the number is linked or the attempt ends.
	LinkCode(ctx context.Context, number, phone string, code func(Code)) error
	// Logout signs the number out of WhatsApp and deletes its keys.
	Logout(ctx context.Context, number string) error
}

// Engine is one running command loop.
type Engine struct {
	out     *stdio.Writer
	backend Backend
	gate    *ack.Gate

	ctx    context.Context
	cancel context.CancelFunc
	tasks  sync.WaitGroup

	mu      sync.Mutex
	err     error
	running int
	linking map[string]bool
}

// New makes an engine that writes events to `output`. A confirmTimeout of zero or less means
// ack.DefaultTimeout.
func New(output io.Writer, backend Backend, confirmTimeout time.Duration) *Engine {
	writer := stdio.NewWriter(output)
	ctx, cancel := context.WithCancel(context.Background())
	return &Engine{
		out:     writer,
		backend: backend,
		gate:    ack.New(writer, confirmTimeout),
		ctx:     ctx,
		cancel:  cancel,
		linking: make(map[string]bool),
	}
}

// Deliver sends an event that needs storage (it carries an `eid`) and waits for the server's answer.
// It returns nil only when the caller may confirm the message to WhatsApp (AC-29, AC-30).
func (e *Engine) Deliver(ctx context.Context, number, eid string, frame json.RawMessage) error {
	return e.gate.Deliver(ctx, number, eid, frame)
}

// Serve writes `hello`, then runs commands until shutdown or the end of `input`. It returns nil for
// both. A frame that breaks the contract ends it with an error.
func (e *Engine) Serve(input io.Reader) error {
	defer e.finish()
	if err := e.out.WriteFrame(json.RawMessage(`{"type":"hello","version":1}`)); err != nil {
		return err
	}
	reader := stdio.NewReader(input)
	for {
		if err := e.failure(); err != nil {
			return err
		}
		frame, err := reader.ReadFrame()
		if errors.Is(err, io.EOF) {
			return e.failure()
		}
		if err != nil {
			return err
		}
		command, err := wire.ParseCommand(frame)
		if err != nil {
			return err
		}
		if command.Type == wire.TypeShutdown {
			return e.failure()
		}
		e.handle(command)
	}
}

// finish stops running commands and waits for them.
func (e *Engine) finish() {
	e.cancel()
	e.tasks.Wait()
}

func (e *Engine) handle(command wire.Command) {
	switch command.Type {
	case wire.TypeStored:
		e.gate.Resolve(command.Number, command.Event, command.Outcome)
	case wire.TypeLinkQR, wire.TypeLinkCode:
		e.start(command, func() error { return e.link(command) }, command.Number)
	case wire.TypeLogout:
		e.start(command, func() error { return e.backend.Logout(e.ctx, command.Number) }, "")
	default:
		// send, revoke, typing and history_request wait for the client that sends messages.
		e.write(wire.Failed(command.ID, command.Number, wire.ErrorFailed))
	}
}

// start runs one command on its own goroutine, so a slow command never blocks `stored` answers.
// `linkKey` is the number that a link command holds: one link at a time for each number.
func (e *Engine) start(command wire.Command, run func() error, linkKey string) {
	e.mu.Lock()
	switch {
	case e.running >= MaxInFlight:
		e.mu.Unlock()
		e.write(wire.Failed(command.ID, command.Number, wire.ErrorRateLimited))
		return
	case linkKey != "" && e.linking[linkKey]:
		e.mu.Unlock()
		e.write(wire.Failed(command.ID, command.Number, wire.ErrorRejected))
		return
	}
	e.running++
	if linkKey != "" {
		e.linking[linkKey] = true
	}
	e.tasks.Add(1)
	e.mu.Unlock()

	go func() {
		defer e.tasks.Done()
		err := run()
		e.mu.Lock()
		e.running--
		if linkKey != "" {
			delete(e.linking, linkKey)
		}
		e.mu.Unlock()
		if e.ctx.Err() != nil {
			return // shutting down: no result
		}
		if err != nil {
			e.write(wire.Failed(command.ID, command.Number, reason(err)))
			return
		}
		e.write(wire.Done(command.ID, command.Number))
	}()
}

// link pairs a number. It writes each code at once, and writes the numbers' states around it.
func (e *Engine) link(command wire.Command) error {
	e.write(wire.Status(command.Number, wire.StatePairing))
	var refused atomic.Bool
	var err error
	switch command.Type {
	case wire.TypeLinkQR:
		err = e.backend.LinkQR(e.ctx, command.Number, func(code Code) {
			if !wire.ValidQR(code.Value, code.ExpiresIn) {
				refused.Store(true)
				return
			}
			e.write(wire.QR(command.ID, command.Number, code.Value, code.ExpiresIn))
		})
	default:
		err = e.backend.LinkCode(e.ctx, command.Number, command.Phone, func(code Code) {
			if !wire.ValidPairCode(code.Value, code.ExpiresIn) {
				refused.Store(true)
				return
			}
			e.write(wire.PairCode(command.ID, command.Number, code.Value, code.ExpiresIn))
		})
	}
	if err == nil && refused.Load() {
		err = errors.New("backend gave a code that the contract does not allow")
	}
	if err != nil {
		return err
	}
	e.write(wire.Status(command.Number, wire.StateConnected))
	return nil
}

// write sends one frame. The first write error stops the engine: the server cannot hear it.
func (e *Engine) write(frame json.RawMessage) {
	if err := e.out.WriteFrame(frame); err != nil {
		e.mu.Lock()
		if e.err == nil {
			e.err = err
		}
		e.mu.Unlock()
		e.cancel()
	}
}

func (e *Engine) failure() error {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.err
}

func reason(err error) string {
	switch {
	case errors.Is(err, ErrNotLinked):
		return wire.ErrorNotLinked
	case errors.Is(err, ErrNotFound):
		return wire.ErrorNotFound
	case errors.Is(err, ErrInvalid):
		return wire.ErrorInvalid
	case errors.Is(err, ErrRejected):
		return wire.ErrorRejected
	case errors.Is(err, ErrRateLimited):
		return wire.ErrorRateLimited
	default:
		return wire.ErrorFailed
	}
}
