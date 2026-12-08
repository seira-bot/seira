package ack

import (
	"context"
	"encoding/json"
	"errors"
	"sync"
	"testing"
	"time"
)

type recorder struct {
	mu     sync.Mutex
	frames []string
	err    error
	wrote  chan struct{}
}

func newRecorder() *recorder { return &recorder{wrote: make(chan struct{}, 8)} }

func (r *recorder) WriteFrame(frame json.RawMessage) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.err != nil {
		return r.err
	}
	r.frames = append(r.frames, string(frame))
	r.wrote <- struct{}{}
	return nil
}

func deliver(t *testing.T, gate *Gate, ctx context.Context) <-chan error {
	t.Helper()
	done := make(chan error, 1)
	go func() { done <- gate.Deliver(ctx, "n1", "e1", json.RawMessage(`{"type":"msg"}`)) }()
	return done
}

func TestDefaultTimeoutIsTenSeconds(t *testing.T) {
	if DefaultTimeout != 10*time.Second {
		t.Fatalf("default timeout is %v", DefaultTimeout)
	}
	if New(newRecorder(), 0).timeout != DefaultTimeout {
		t.Fatal("zero timeout does not use the default")
	}
}

func TestDeliverConfirmsOnlyAfterTheServerStoredIt(t *testing.T) {
	for _, outcome := range []string{Stored, Duplicate, Discarded} {
		out := newRecorder()
		gate := New(out, time.Minute)
		done := deliver(t, gate, context.Background())
		<-out.wrote
		select {
		case err := <-done:
			t.Fatalf("%s: confirmed before the answer: %v", outcome, err)
		case <-time.After(20 * time.Millisecond):
		}
		if !gate.Resolve("n1", "e1", outcome) {
			t.Fatalf("%s: answer not taken", outcome)
		}
		if err := <-done; err != nil {
			t.Fatalf("%s: %v", outcome, err)
		}
	}
}

// AC-30: no answer within the timeout means no confirmation.
func TestDeliverDoesNotConfirmWhenTheServerIsSilent(t *testing.T) {
	out := newRecorder()
	gate := New(out, 50*time.Millisecond)
	err := <-deliver(t, gate, context.Background())
	if !errors.Is(err, ErrTimeout) {
		t.Fatalf("expected timeout, got %v", err)
	}
	if len(out.frames) != 1 {
		t.Fatalf("event was not written once: %v", out.frames)
	}
}

func TestLateAnswerDoesNotConfirm(t *testing.T) {
	out := newRecorder()
	gate := New(out, 30*time.Millisecond)
	if err := <-deliver(t, gate, context.Background()); !errors.Is(err, ErrTimeout) {
		t.Fatalf("expected timeout, got %v", err)
	}
	if gate.Resolve("n1", "e1", Stored) {
		t.Fatal("a late answer was taken")
	}
}

func TestFailedAnswerDoesNotConfirm(t *testing.T) {
	out := newRecorder()
	gate := New(out, time.Minute)
	done := deliver(t, gate, context.Background())
	<-out.wrote
	gate.Resolve("n1", "e1", Failed)
	if err := <-done; !errors.Is(err, ErrNotStored) {
		t.Fatalf("expected not stored, got %v", err)
	}
}

func TestUnknownOutcomeDoesNotConfirm(t *testing.T) {
	out := newRecorder()
	gate := New(out, time.Minute)
	done := deliver(t, gate, context.Background())
	<-out.wrote
	gate.Resolve("n1", "e1", "maybe")
	if err := <-done; !errors.Is(err, ErrNotStored) {
		t.Fatalf("expected not stored, got %v", err)
	}
}

func TestWriteErrorDoesNotConfirm(t *testing.T) {
	out := newRecorder()
	out.err = errors.New("broken pipe")
	if err := New(out, time.Minute).Deliver(context.Background(), "n1", "e1", json.RawMessage(`{}`)); err == nil {
		t.Fatal("confirmed although the event was not written")
	}
}

func TestAnswerForAnotherNumberOrEventIsIgnored(t *testing.T) {
	out := newRecorder()
	gate := New(out, 50*time.Millisecond)
	done := deliver(t, gate, context.Background())
	<-out.wrote
	if gate.Resolve("n2", "e1", Stored) || gate.Resolve("n1", "e2", Stored) {
		t.Fatal("an answer for another event was taken")
	}
	if err := <-done; !errors.Is(err, ErrTimeout) {
		t.Fatalf("expected timeout, got %v", err)
	}
}

func TestSecondAnswerIsIgnored(t *testing.T) {
	out := newRecorder()
	gate := New(out, time.Minute)
	done := deliver(t, gate, context.Background())
	<-out.wrote
	if !gate.Resolve("n1", "e1", Failed) || gate.Resolve("n1", "e1", Stored) {
		t.Fatal("the second answer was not ignored")
	}
	if err := <-done; !errors.Is(err, ErrNotStored) {
		t.Fatalf("expected not stored, got %v", err)
	}
}

func TestSameEventCannotWaitTwice(t *testing.T) {
	out := newRecorder()
	gate := New(out, time.Minute)
	ctx, cancel := context.WithCancel(context.Background())
	first := deliver(t, gate, ctx)
	<-out.wrote
	if err := gate.Deliver(context.Background(), "n1", "e1", json.RawMessage(`{}`)); !errors.Is(err, ErrBusy) {
		t.Fatalf("expected busy, got %v", err)
	}
	cancel()
	if err := <-first; !errors.Is(err, context.Canceled) {
		t.Fatalf("expected canceled, got %v", err)
	}
}
