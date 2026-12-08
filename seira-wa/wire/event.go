package wire

import (
	"encoding/json"
	"regexp"
)

// Result errors that the contract allows.
const (
	ErrorNotLinked   = "not_linked"
	ErrorNotFound    = "not_found"
	ErrorInvalid     = "invalid"
	ErrorRejected    = "rejected"
	ErrorRateLimited = "rate_limited"
	ErrorFailed      = "failed"
)

// Number states that the contract allows.
const (
	StatePairing      = "pairing"
	StateConnecting   = "connecting"
	StateConnected    = "connected"
	StateDisconnected = "disconnected"
	StateLoggedOut    = "logged_out"
)

type resultEvent struct {
	Type    string `json:"type"`
	ID      string `json:"id"`
	Number  string `json:"number"`
	OK      bool   `json:"ok"`
	Error   string `json:"error,omitempty"`
	Message string `json:"message,omitempty"`
}

type codeEvent struct {
	Type      string `json:"type"`
	ID        string `json:"id"`
	Number    string `json:"number"`
	Code      string `json:"code"`
	ExpiresIn int    `json:"expires_in"`
}

type statusEvent struct {
	Type   string `json:"type"`
	Number string `json:"number"`
	State  string `json:"state"`
}

// Done is the end of a command that worked.
func Done(id, number string) json.RawMessage {
	return mustMarshal(resultEvent{Type: "result", ID: id, Number: number, OK: true})
}

// Failed is the end of a command that did not work. `reason` is one of the Error constants.
func Failed(id, number, reason string) json.RawMessage {
	return mustMarshal(resultEvent{Type: "result", ID: id, Number: number, Error: reason})
}

// QR carries a QR code for link_qr. The code is pairing material: never log it.
func QR(id, number, code string, expiresIn int) json.RawMessage {
	return mustMarshal(codeEvent{Type: "qr", ID: id, Number: number, Code: code, ExpiresIn: expiresIn})
}

// PairCode carries the code for link_code. The code is pairing material: never log it.
func PairCode(id, number, code string, expiresIn int) json.RawMessage {
	return mustMarshal(codeEvent{Type: "pair_code", ID: id, Number: number, Code: code, ExpiresIn: expiresIn})
}

// Status reports how a number is connected.
func Status(number, state string) json.RawMessage {
	return mustMarshal(statusEvent{Type: "status", Number: number, State: state})
}

// ValidQR and ValidPairCode check what a backend hands over before it goes on the wire.
func ValidQR(code string, expiresIn int) bool {
	return code != "" && units(code) <= 512 && expiresIn >= 1 && expiresIn <= 600
}

var pairCode = regexp.MustCompile(`^[A-Z0-9-]{4,16}$`)

func ValidPairCode(code string, expiresIn int) bool {
	return pairCode.MatchString(code) && expiresIn >= 1 && expiresIn <= 600
}

func mustMarshal(value any) json.RawMessage {
	// These structs hold only strings, booleans and integers, so Marshal cannot fail.
	frame, err := json.Marshal(value)
	if err != nil {
		panic("wire: cannot encode event")
	}
	return frame
}
