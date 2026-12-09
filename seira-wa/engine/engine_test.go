package engine

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"io"
	"strings"
	"testing"
	"time"

	"github.com/seira-bot/seira/seira-wa/ack"
	"github.com/seira-bot/seira/seira-wa/stdio"
)

// A mock WhatsApp client. Each field is a script for one call.
type mock struct {
	linkQR   func(ctx context.Context, number string, code func(Code)) error
	linkCode func(ctx context.Context, number, phone string, code func(Code)) error
	logout   func(ctx context.Context, number string) error
}

func (m mock) LinkQR(ctx context.Context, number string, code func(Code)) error {
	return m.linkQR(ctx, number, code)
}

func (m mock) LinkCode(ctx context.Context, number, phone string, code func(Code)) error {
	return m.linkCode(ctx, number, phone, code)
}

func (m mock) Logout(ctx context.Context, number string) error { return m.logout(ctx, number) }

// rig runs an engine on two pipes. Frames that the engine writes arrive on `events`.
type rig struct {
	t      *testing.T
	engine *Engine
	in     *io.PipeWriter
	events chan map[string]any
	served chan error
}

func start(t *testing.T, backend Backend, confirmTimeout time.Duration) *rig {
	t.Helper()
	inR, inW := io.Pipe()
	outR, outW := io.Pipe()
	r := &rig{t: t, in: inW, events: make(chan map[string]any, 64), served: make(chan error, 1)}
	r.engine = New(outW, backend, confirmTimeout)
	go func() {
		scanner := bufio.NewScanner(outR)
		for scanner.Scan() {
			var frame map[string]any
			if err := json.Unmarshal(scanner.Bytes(), &frame); err != nil {
				t.Errorf("engine wrote a frame that is not JSON: %v", err)
				return
			}
			r.events <- frame
		}
	}()
	go func() {
		err := r.engine.Serve(inR)
		outW.Close()
		r.served <- err
	}()
	t.Cleanup(func() { inW.Close() })
	if hello := r.next(); hello["type"] != "hello" {
		t.Fatalf("first frame is %v, want hello", hello)
	}
	return r
}

func (r *rig) send(frame string) {
	r.t.Helper()
	if _, err := io.WriteString(r.in, frame+"\n"); err != nil {
		r.t.Fatal(err)
	}
}

func (r *rig) next() map[string]any { return r.within(2 * time.Second) }

func (r *rig) within(limit time.Duration) map[string]any {
	r.t.Helper()
	select {
	case frame := <-r.events:
		return frame
	case <-time.After(limit):
		r.t.Fatalf("no frame within %v", limit)
		return nil
	}
}

func (r *rig) shutdown() {
	r.t.Helper()
	r.send(`{"type":"shutdown"}`)
	select {
	case err := <-r.served:
		if err != nil {
			r.t.Fatalf("serve ended with %v", err)
		}
	case <-time.After(2 * time.Second):
		r.t.Fatal("serve did not end after shutdown")
	}
}

func idle(t *testing.T) Backend {
	fail := func(string) { t.Error("backend called") }
	return mock{
		linkQR:   func(context.Context, string, func(Code)) error { fail("qr"); return nil },
		linkCode: func(context.Context, string, string, func(Code)) error { fail("code"); return nil },
		logout:   func(context.Context, string) error { fail("logout"); return nil },
	}
}

// AC-06: each QR code that WhatsApp issues is on the wire within 2 seconds. The mock waits for the
// test to read each frame before it issues the next code, so a late frame stalls the run.
func TestLinkQRSendsEveryCodeAtOnce(t *testing.T) {
	step := make(chan struct{})
	backend := mock{linkQR: func(ctx context.Context, number string, code func(Code)) error {
		for _, value := range []string{"2@first", "2@second", "2@third"} {
			code(Code{Value: value, ExpiresIn: 20})
			select {
			case <-step:
			case <-ctx.Done():
				return ctx.Err()
			}
		}
		return nil
	}}
	r := start(t, backend, 0)
	r.send(`{"type":"link_qr","id":"r1","number":"n1"}`)

	if got := r.next(); got["type"] != "status" || got["state"] != "pairing" {
		t.Fatalf("expected pairing status, got %v", got)
	}
	for _, want := range []string{"2@first", "2@second", "2@third"} {
		began := time.Now()
		got := r.next()
		if got["type"] != "qr" || got["code"] != want || got["id"] != "r1" || got["number"] != "n1" {
			t.Fatalf("expected qr %q, got %v", want, got)
		}
		if took := time.Since(began); took > 2*time.Second {
			t.Fatalf("code took %v", took)
		}
		step <- struct{}{}
	}
	if got := r.next(); got["type"] != "status" || got["state"] != "connected" {
		t.Fatalf("expected connected status, got %v", got)
	}
	if got := r.next(); got["type"] != "result" || got["ok"] != true || got["id"] != "r1" {
		t.Fatalf("expected ok result, got %v", got)
	}
	r.shutdown()
}

// AC-07: Use a code returns the pairing code from WhatsApp.
func TestLinkCodeReturnsThePairingCode(t *testing.T) {
	backend := mock{linkCode: func(_ context.Context, number, phone string, code func(Code)) error {
		if number != "n1" || phone != "628123456789" {
			t.Errorf("backend got number %q phone %q", number, phone)
		}
		code(Code{Value: "ABCD-EFGH", ExpiresIn: 160})
		return nil
	}}
	r := start(t, backend, 0)
	r.send(`{"type":"link_code","id":"r2","number":"n1","phone":"628123456789"}`)

	r.next() // status: pairing
	got := r.next()
	if got["type"] != "pair_code" || got["code"] != "ABCD-EFGH" || got["id"] != "r2" {
		t.Fatalf("expected pair_code, got %v", got)
	}
	if len(strings.ReplaceAll(got["code"].(string), "-", "")) != 8 {
		t.Fatalf("pairing code is not 8 characters: %v", got["code"])
	}
	r.next() // status: connected
	if got := r.next(); got["type"] != "result" || got["ok"] != true {
		t.Fatalf("expected ok result, got %v", got)
	}
	r.shutdown()
}

func TestBackendErrorsBecomeResultErrors(t *testing.T) {
	cases := map[string]struct {
		err  error
		want string
	}{
		"rejected":   {ErrRejected, "rejected"},
		"not linked": {ErrNotLinked, "not_linked"},
		"wrapped":    {errors.Join(errors.New("private detail"), ErrRateLimited), "rate_limited"},
		"other":      {errors.New("secret detail"), "failed"},
	}
	for name, c := range cases {
		t.Run(name, func(t *testing.T) {
			backend := mock{logout: func(context.Context, string) error { return c.err }}
			r := start(t, backend, 0)
			r.send(`{"type":"logout","id":"r3","number":"n1"}`)
			got := r.next()
			if got["type"] != "result" || got["ok"] != false || got["error"] != c.want {
				t.Fatalf("got %v, want error %q", got, c.want)
			}
			raw, _ := json.Marshal(got)
			if strings.Contains(string(raw), "detail") {
				t.Fatalf("error text went on the wire: %s", raw)
			}
			r.shutdown()
		})
	}
}

func TestInvalidCodeFromBackendIsNotSent(t *testing.T) {
	backend := mock{linkQR: func(_ context.Context, _ string, code func(Code)) error {
		code(Code{Value: "", ExpiresIn: 20})
		return nil
	}}
	r := start(t, backend, 0)
	r.send(`{"type":"link_qr","id":"r4","number":"n1"}`)
	r.next() // status: pairing
	got := r.next()
	if got["type"] != "result" || got["ok"] != false || got["error"] != "failed" {
		t.Fatalf("expected failed result, got %v", got)
	}
	r.shutdown()
}

func TestSecondLinkForTheSameNumberIsRejected(t *testing.T) {
	release := make(chan struct{})
	backend := mock{linkQR: func(ctx context.Context, _ string, _ func(Code)) error {
		select {
		case <-release:
		case <-ctx.Done():
		}
		return nil
	}}
	r := start(t, backend, 0)
	r.send(`{"type":"link_qr","id":"r5","number":"n1"}`)
	r.next() // status: pairing
	r.send(`{"type":"link_qr","id":"r6","number":"n1"}`)
	got := r.next()
	if got["id"] != "r6" || got["ok"] != false || got["error"] != "rejected" {
		t.Fatalf("expected rejected, got %v", got)
	}
	close(release)
	r.shutdown()
}

func TestUnsupportedCommandsFailWithoutStoppingTheLoop(t *testing.T) {
	r := start(t, idle(t), 0)
	r.send(`{"type":"send","id":"r7","number":"n1","chat":"123@s.whatsapp.net","text":"hi"}`)
	got := r.next()
	if got["id"] != "r7" || got["ok"] != false || got["error"] != "failed" {
		t.Fatalf("expected failed result, got %v", got)
	}
	r.shutdown()
}

func TestBrokenFrameEndsTheLoop(t *testing.T) {
	r := start(t, idle(t), 0)
	r.send(`{"type":"link_qr","id":"r8"}`)
	select {
	case err := <-r.served:
		if !errors.Is(err, stdio.ErrInvalidFrame) {
			t.Fatalf("expected invalid frame, got %v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("loop did not end")
	}
}

func TestInputEndStopsTheLoopWithoutError(t *testing.T) {
	r := start(t, idle(t), 0)
	r.in.Close()
	select {
	case err := <-r.served:
		if err != nil {
			t.Fatalf("serve ended with %v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("loop did not end")
	}
}

func TestShutdownStopsRunningCommandsAndSendsNoResult(t *testing.T) {
	started := make(chan struct{})
	backend := mock{logout: func(ctx context.Context, _ string) error {
		close(started)
		<-ctx.Done()
		return ctx.Err()
	}}
	r := start(t, backend, 0)
	r.send(`{"type":"logout","id":"r9","number":"n1"}`)
	<-started
	r.shutdown()
	select {
	case got := <-r.events:
		t.Fatalf("frame after shutdown: %v", got)
	case <-time.After(50 * time.Millisecond):
	}
}

// AC-29 and AC-30 together: the event goes out, and only the server's `stored` lets Deliver return nil.
func TestDeliverWaitsForStoredAndIgnoresSilence(t *testing.T) {
	r := start(t, idle(t), 80*time.Millisecond)
	frame := json.RawMessage(`{"type":"msg","number":"n1","eid":"e1"}`)

	confirmed := make(chan error, 1)
	go func() { confirmed <- r.engine.Deliver(context.Background(), "n1", "e1", frame) }()
	if got := r.next(); got["type"] != "msg" || got["eid"] != "e1" {
		t.Fatalf("expected msg, got %v", got)
	}
	r.send(`{"type":"stored","number":"n1","event":"e1","outcome":"stored"}`)
	if err := <-confirmed; err != nil {
		t.Fatalf("stored message not confirmed: %v", err)
	}

	go func() { confirmed <- r.engine.Deliver(context.Background(), "n1", "e2", json.RawMessage(`{"type":"msg","number":"n1","eid":"e2"}`)) }()
	r.next()
	if err := <-confirmed; !errors.Is(err, ack.ErrTimeout) {
		t.Fatalf("silent server: expected timeout, got %v", err)
	}
	r.shutdown()
}
