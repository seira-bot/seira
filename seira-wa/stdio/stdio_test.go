package stdio

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"strings"
	"sync"
	"testing"
)

func TestReadFrame(t *testing.T) {
	reader := NewReader(strings.NewReader("{\"type\":\"shutdown\"}\n{\"type\":\"stored\"}\n"))
	first, err := reader.ReadFrame()
	if err != nil || string(first) != `{"type":"shutdown"}` {
		t.Fatal("cannot read first frame")
	}
	second, err := reader.ReadFrame()
	if err != nil || string(second) != `{"type":"stored"}` {
		t.Fatal("cannot read second frame")
	}
	if string(first) != `{"type":"shutdown"}` {
		t.Fatal("next read changed the first frame")
	}
	if _, err := reader.ReadFrame(); !errors.Is(err, io.EOF) {
		t.Fatal("expected EOF")
	}
}

func TestReadFrameRejectsInvalidInput(t *testing.T) {
	for _, input := range []string{"\n", "null\n", "[]\n", "{\n", "{}{}", "{}"} {
		if _, err := NewReader(strings.NewReader(input)).ReadFrame(); !errors.Is(err, ErrInvalidFrame) {
			t.Fatal("expected invalid frame")
		}
	}
}

func TestReadFrameSizeLimit(t *testing.T) {
	frame := `{"data":"` + strings.Repeat("a", MaxFrameBytes-len(`{"data":""}`)) + `"}`
	if _, err := NewReader(strings.NewReader(frame+"\n")).ReadFrame(); err != nil {
		t.Fatal("frame at limit rejected")
	}
	if _, err := NewReader(strings.NewReader(frame+" \n")).ReadFrame(); !errors.Is(err, ErrFrameTooLarge) {
		t.Fatal("expected oversized frame to be rejected")
	}
}

func TestWriteFrame(t *testing.T) {
	var output bytes.Buffer
	writer := NewWriter(&output)
	if err := writer.WriteFrame(json.RawMessage("{\n  \"type\": \"stored\"\n}")); err != nil {
		t.Fatal(err)
	}
	if output.String() != "{\"type\":\"stored\"}\n" {
		t.Fatal("expected one JSON line")
	}
	if err := writer.WriteFrame(json.RawMessage("[]")); !errors.Is(err, ErrInvalidFrame) {
		t.Fatal("expected invalid frame")
	}
	if err := writer.WriteFrame(json.RawMessage(strings.Repeat(" ", MaxFrameBytes+1))); !errors.Is(err, ErrFrameTooLarge) {
		t.Fatal("expected oversized frame")
	}
}

func TestConcurrentWrites(t *testing.T) {
	var output bytes.Buffer
	writer := NewWriter(&output)
	var wg sync.WaitGroup
	for range 20 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if err := writer.WriteFrame(json.RawMessage(`{"type":"stored"}`)); err != nil {
				t.Error(err)
			}
		}()
	}
	wg.Wait()
	reader := NewReader(&output)
	for range 20 {
		frame, err := reader.ReadFrame()
		if err != nil || string(frame) != `{"type":"stored"}` {
			t.Fatal("concurrent write damaged a frame")
		}
	}
	if _, err := reader.ReadFrame(); !errors.Is(err, io.EOF) {
		t.Fatal("expected EOF")
	}
}
