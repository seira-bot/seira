package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"

	"github.com/seira-bot/seira/seira-wa/engine"
)

// run speaks the stdio contract until shutdown or the end of the input.
func run(input io.Reader, output io.Writer) error {
	return engine.New(output, unavailable{}, 0).Serve(input)
}

// unavailable is the backend until the WhatsApp client is wired in: every command that needs it fails.
type unavailable struct{}

var errUnavailable = errors.New("whatsapp client not available")

func (unavailable) LinkQR(_ context.Context, _ string, _ func(engine.Code)) error {
	return errUnavailable
}

func (unavailable) LinkCode(_ context.Context, _, _ string, _ func(engine.Code)) error {
	return errUnavailable
}

func (unavailable) Logout(_ context.Context, _ string) error { return errUnavailable }

func main() {
	if err := run(os.Stdin, os.Stdout); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
