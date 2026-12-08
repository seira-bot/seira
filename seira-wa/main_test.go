package main

import (
	"bytes"
	"errors"
	"io"
	"strings"
	"testing"

	"github.com/seira-bot/seira/seira-wa/stdio"
)

func TestRunShutdown(t *testing.T) {
	var output bytes.Buffer
	if err := run(strings.NewReader("{\"type\":\"shutdown\"}\n"), &output); err != nil {
		t.Fatal(err)
	}
	if got := output.String(); got != "{\"type\":\"hello\",\"version\":1}\n" {
		t.Fatalf("unexpected output: %q", got)
	}
}

type startupReader struct {
	t      *testing.T
	output *bytes.Buffer
}

func (r startupReader) Read(_ []byte) (int, error) {
	r.t.Helper()
	if got := r.output.String(); got != "{\"type\":\"hello\",\"version\":1}\n" {
		r.t.Fatalf("hello not written before reading: %q", got)
	}
	return 0, io.EOF
}

func TestRunHelloBeforeRead(t *testing.T) {
	var output bytes.Buffer
	if err := run(startupReader{t: t, output: &output}, &output); err != nil {
		t.Fatal(err)
	}
}

func TestRunRejectsInvalidShutdown(t *testing.T) {
	for _, frame := range []string{
		`{"type":"shutdown","extra":true}`,
		`{"Type":"shutdown"}`,
		`{"type":null}`,
		`{}`,
	} {
		t.Run(frame, func(t *testing.T) {
			err := run(strings.NewReader(frame+"\n"), io.Discard)
			if !errors.Is(err, stdio.ErrInvalidFrame) {
				t.Fatalf("expected invalid frame, got %v", err)
			}
		})
	}
}

func TestRunRejectsIncompleteCommand(t *testing.T) {
	err := run(strings.NewReader("{\"type\":\"send\"}\n"), io.Discard)
	if !errors.Is(err, stdio.ErrInvalidFrame) {
		t.Fatalf("expected invalid frame, got %v", err)
	}
}

func TestRunEOF(t *testing.T) {
	if err := run(strings.NewReader(""), io.Discard); err != nil {
		t.Fatal(err)
	}
}
