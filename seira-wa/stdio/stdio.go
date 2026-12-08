// Package stdio reads and writes bounded JSON lines on private process pipes.
package stdio

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"sync"
	"unicode/utf8"
)

const MaxFrameBytes = 1 << 20

var (
	ErrFrameTooLarge = errors.New("stdio frame too large")
	ErrInvalidFrame  = errors.New("invalid stdio frame")
	ErrRead          = errors.New("cannot read stdio frame")
	ErrWrite         = errors.New("cannot write stdio frame")
)

type Reader struct {
	input *bufio.Reader
}

func NewReader(input io.Reader) *Reader {
	return &Reader{input: bufio.NewReaderSize(input, MaxFrameBytes+1)}
}

// ReadFrame returns one complete JSON object. The caller must validate its fields.
func (r *Reader) ReadFrame() (json.RawMessage, error) {
	line, err := r.input.ReadSlice('\n')
	switch {
	case errors.Is(err, bufio.ErrBufferFull):
		return nil, ErrFrameTooLarge
	case errors.Is(err, io.EOF) && len(line) == 0:
		return nil, io.EOF
	case errors.Is(err, io.EOF):
		return nil, ErrInvalidFrame
	case err != nil:
		return nil, ErrRead
	}
	if len(line)-1 > MaxFrameBytes {
		return nil, ErrFrameTooLarge
	}
	frame := bytes.Trim(line[:len(line)-1], " \t\r")
	if !validObject(frame) {
		return nil, ErrInvalidFrame
	}
	return bytes.Clone(frame), nil
}

type Writer struct {
	output io.Writer
	mu     sync.Mutex
}

func NewWriter(output io.Writer) *Writer {
	return &Writer{output: output}
}

// WriteFrame serializes concurrent writes. It never returns the contents of a frame in an error.
func (w *Writer) WriteFrame(frame json.RawMessage) error {
	if len(frame) > MaxFrameBytes {
		return ErrFrameTooLarge
	}
	if !validObject(bytes.Trim(frame, " \t\r\n")) {
		return ErrInvalidFrame
	}
	var line bytes.Buffer
	if err := json.Compact(&line, frame); err != nil {
		return ErrInvalidFrame
	}
	line.WriteByte('\n')

	w.mu.Lock()
	defer w.mu.Unlock()
	n, err := w.output.Write(line.Bytes())
	if err != nil || n != line.Len() {
		return ErrWrite
	}
	return nil
}

func validObject(frame []byte) bool {
	return len(frame) > 0 && frame[0] == '{' && utf8.Valid(frame) && json.Valid(frame)
}
