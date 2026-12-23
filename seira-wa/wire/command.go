// Package wire reads the commands that the Seira server sends and writes the events that seira-wa
// answers with. It follows shared/whatsapp-wire.ts: a frame with an unknown field, a missing field,
// a null value or a wrong value is a protocol violation.
package wire

import (
	"encoding/json"
	"regexp"
	"unicode/utf16"

	"github.com/seira-bot/seira/seira-wa/stdio"
)

// Limits that the TypeScript contract also sets.
const (
	MaxTextUnits    = 65_536
	MaxHistoryCount = 50
	MaxTime         = 8_640_000_000_000_000
)

// Command types, as the server writes them in the "type" field.
const (
	TypeLinkQR         = "link_qr"
	TypeLinkCode       = "link_code"
	TypeSend           = "send"
	TypeRevoke         = "revoke"
	TypeTyping         = "typing"
	TypeHistoryRequest = "history_request"
	TypeLogout         = "logout"
	TypeShutdown       = "shutdown"
	TypeStored         = "stored"
)

var (
	opaqueID  = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)
	jid       = regexp.MustCompile(`^[A-Za-z0-9._:+-]{1,96}@[a-z.]{1,32}$`)
	messageID = regexp.MustCompile(`^[A-Za-z0-9._-]{1,128}$`)
	phone     = regexp.MustCompile(`^[0-9]{6,15}$`)
)

// Command is one frame from the server. Only the fields of its type are set.
type Command struct {
	Type         string        `json:"type"`
	ID           string        `json:"id"`
	Number       string        `json:"number"`
	Phone        string        `json:"phone"`
	Chat         string        `json:"chat"`
	Text         *string       `json:"text"`
	Quoted       string        `json:"quoted"`
	QuotedSender string        `json:"quoted_sender"`
	Media        *CommandMedia `json:"media"`
	Message      string        `json:"message"`
	State        string        `json:"state"`
	Before       string        `json:"before"`
	BeforeAt     int64         `json:"before_at"`
	BeforeFromMe bool          `json:"before_from_me"`
	Count        int           `json:"count"`
	Event        string        `json:"event"`
	Outcome      string        `json:"outcome"`
}

// CommandMedia is the file that a send command attaches. The server owns the file.
type CommandMedia struct {
	Path string  `json:"path"`
	Mime string  `json:"mime"`
	Name *string `json:"name"`
}

type fields struct {
	required []string
	optional []string
}

var specs = map[string]fields{
	TypeLinkQR:         {required: []string{"type", "id", "number"}},
	TypeLinkCode:       {required: []string{"type", "id", "number", "phone"}},
	TypeSend:           {required: []string{"type", "id", "number", "chat"}, optional: []string{"text", "quoted", "quoted_sender", "media"}},
	TypeRevoke:         {required: []string{"type", "id", "number", "chat", "message"}},
	TypeTyping:         {required: []string{"type", "id", "number", "chat", "state"}},
	TypeHistoryRequest: {required: []string{"type", "id", "number", "chat", "before", "before_at", "before_from_me", "count"}},
	TypeLogout:         {required: []string{"type", "id", "number"}},
	TypeShutdown:       {required: []string{"type"}},
	TypeStored:         {required: []string{"type", "number", "event", "outcome"}},
}

var checks = map[string]func(c *Command) bool{
	"type":           func(c *Command) bool { return c.Type != "" },
	"id":             func(c *Command) bool { return opaqueID.MatchString(c.ID) },
	"number":         func(c *Command) bool { return opaqueID.MatchString(c.Number) },
	"phone":          func(c *Command) bool { return phone.MatchString(c.Phone) },
	"chat":           func(c *Command) bool { return jid.MatchString(c.Chat) },
	"message":        func(c *Command) bool { return messageID.MatchString(c.Message) },
	"before":         func(c *Command) bool { return messageID.MatchString(c.Before) },
	"quoted":         func(c *Command) bool { return messageID.MatchString(c.Quoted) },
	"quoted_sender":  func(c *Command) bool { return jid.MatchString(c.QuotedSender) },
	"before_at":      func(c *Command) bool { return c.BeforeAt >= 0 && c.BeforeAt <= MaxTime },
	"before_from_me": func(*Command) bool { return true },
	"state":          func(c *Command) bool { return c.State == "composing" || c.State == "paused" },
	"count":          func(c *Command) bool { return c.Count >= 1 && c.Count <= MaxHistoryCount },
	"event":          func(c *Command) bool { return opaqueID.MatchString(c.Event) },
	"outcome": func(c *Command) bool {
		switch c.Outcome {
		case "stored", "duplicate", "discarded", "failed":
			return true
		}
		return false
	},
	"text": func(c *Command) bool {
		return c.Text != nil && *c.Text != "" && units(*c.Text) <= MaxTextUnits
	},
	"media": func(c *Command) bool { return c.Media != nil && c.Media.valid() },
}

// ParseCommand checks one frame (without its newline) and returns the command. Every failure is
// stdio.ErrInvalidFrame. The error never holds a part of the frame.
func ParseCommand(frame []byte) (Command, error) {
	var raw map[string]json.RawMessage
	if err := json.Unmarshal(frame, &raw); err != nil {
		return Command{}, stdio.ErrInvalidFrame
	}
	for _, value := range raw {
		if isNull(value) {
			return Command{}, stdio.ErrInvalidFrame
		}
	}
	var kind string
	if err := json.Unmarshal(raw["type"], &kind); err != nil {
		return Command{}, stdio.ErrInvalidFrame
	}
	spec, ok := specs[kind]
	if !ok || !onlyKeys(raw, spec) {
		return Command{}, stdio.ErrInvalidFrame
	}
	// Go matches field names without regard to case. The keys were checked above, so only the
	// exact lower-case names can reach this decode.
	var command Command
	if err := json.Unmarshal(frame, &command); err != nil {
		return Command{}, stdio.ErrInvalidFrame
	}
	for key := range raw {
		if !checks[key](&command) {
			return Command{}, stdio.ErrInvalidFrame
		}
	}
	if kind == TypeSend && command.Text == nil && command.Media == nil {
		return Command{}, stdio.ErrInvalidFrame
	}
	if (command.Quoted == "") != (command.QuotedSender == "") {
		return Command{}, stdio.ErrInvalidFrame
	}
	if media, present := raw["media"]; present && !mediaKeysValid(media) {
		return Command{}, stdio.ErrInvalidFrame
	}
	return command, nil
}

func (m *CommandMedia) valid() bool {
	return m.Path != "" && units(m.Path) <= 4096 && units(m.Mime) <= 127 && (m.Name == nil || units(*m.Name) <= 255)
}

func mediaKeysValid(value json.RawMessage) bool {
	var raw map[string]json.RawMessage
	if err := json.Unmarshal(value, &raw); err != nil {
		return false
	}
	for _, field := range raw {
		if isNull(field) {
			return false
		}
	}
	return onlyKeys(raw, fields{required: []string{"path", "mime"}, optional: []string{"name"}})
}

func onlyKeys(raw map[string]json.RawMessage, spec fields) bool {
	allowed := make(map[string]bool, len(spec.required)+len(spec.optional))
	for _, key := range spec.required {
		if _, present := raw[key]; !present {
			return false
		}
		allowed[key] = true
	}
	for _, key := range spec.optional {
		allowed[key] = true
	}
	for key := range raw {
		if !allowed[key] {
			return false
		}
	}
	return true
}

func isNull(value json.RawMessage) bool {
	return string(value) == "null"
}

// units counts UTF-16 code units, the way the TypeScript contract counts string length.
func units(value string) int {
	return len(utf16.Encode([]rune(value)))
}
