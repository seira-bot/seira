package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"

	"github.com/seira-bot/seira/seira-wa/stdio"
)

func run(input io.Reader) error {
	reader := stdio.NewReader(input)
	for {
		frame, err := reader.ReadFrame()
		if errors.Is(err, io.EOF) {
			return nil
		}
		if err != nil {
			return err
		}

		var command struct {
			Type string `json:"type"`
		}
		if err := json.Unmarshal(frame, &command); err != nil {
			return stdio.ErrInvalidFrame
		}
		if command.Type == "shutdown" {
			return nil
		}
		// Until a client implements the contract, do not accept commands.
		return errors.New("unsupported stdio command")
	}
}

func main() {
	if err := run(os.Stdin); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
