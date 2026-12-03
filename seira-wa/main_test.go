package main

import (
	"strings"
	"testing"
)

func TestRunShutdown(t *testing.T) {
	if err := run(strings.NewReader("{\"type\":\"shutdown\"}\n")); err != nil {
		t.Fatal(err)
	}
}

func TestRunRejectsUnsupportedCommand(t *testing.T) {
	if err := run(strings.NewReader("{\"type\":\"send\"}\n")); err == nil {
		t.Fatal("unsupported command accepted")
	}
}

func TestRunEOF(t *testing.T) {
	if err := run(strings.NewReader("")); err != nil {
		t.Fatal(err)
	}
}
