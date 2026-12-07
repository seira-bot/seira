package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"

	"github.com/seira-bot/seira/seira-wa/stdio"
)

func run(input io.Reader, output io.Writer) error {
	writer := stdio.NewWriter(output)
	if err := writer.WriteFrame(json.RawMessage(`{"type":"hello","version":1}`)); err != nil {
		return err
	}

	reader := stdio.NewReader(input)
	for {
		frame, err := reader.ReadFrame()
		if errors.Is(err, io.EOF) {
			return nil
		}
		if err != nil {
			return err
		}

		var command map[string]json.RawMessage
		if err := json.Unmarshal(frame, &command); err != nil {
			return stdio.ErrInvalidFrame
		}
		var commandType string
		if err := json.Unmarshal(command["type"], &commandType); err != nil || commandType == "" {
			return stdio.ErrInvalidFrame
		}
		if commandType == "shutdown" {
			if len(command) != 1 {
				return stdio.ErrInvalidFrame
			}
			return nil
		}
		// Until a client implements the contract, do not accept commands.
		return errors.New("unsupported stdio command")
	}
}

func main() {
	if err := run(os.Stdin, os.Stdout); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
