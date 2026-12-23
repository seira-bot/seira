package wire

import (
	"errors"
	"strings"
	"testing"

	"github.com/seira-bot/seira/seira-wa/stdio"
)

func TestParseCommandAcceptsEveryType(t *testing.T) {
	frames := map[string]string{
		TypeLinkQR:         `{"type":"link_qr","id":"r1","number":"n1"}`,
		TypeLinkCode:       `{"type":"link_code","id":"r1","number":"n1","phone":"628123456789"}`,
		TypeSend:           `{"type":"send","id":"r1","number":"n1","chat":"123@s.whatsapp.net","text":"hi","quoted":"ABC123","quoted_sender":"456@lid"}`,
		TypeRevoke:         `{"type":"revoke","id":"r1","number":"n1","chat":"123@s.whatsapp.net","message":"ABC123"}`,
		TypeTyping:         `{"type":"typing","id":"r1","number":"n1","chat":"123@s.whatsapp.net","state":"composing"}`,
		TypeHistoryRequest: `{"type":"history_request","id":"r1","number":"n1","chat":"123@s.whatsapp.net","before":"ABC123","before_at":1700000000000,"before_from_me":false,"count":50}`,
		TypeLogout:         `{"type":"logout","id":"r1","number":"n1"}`,
		TypeShutdown:       `{"type":"shutdown"}`,
		TypeStored:         `{"type":"stored","number":"n1","event":"e1","outcome":"duplicate"}`,
	}
	for kind, frame := range frames {
		command, err := ParseCommand([]byte(frame))
		if err != nil {
			t.Fatalf("%s: %v", kind, err)
		}
		if command.Type != kind {
			t.Fatalf("%s: got type %q", kind, command.Type)
		}
	}
}

func TestParseCommandAcceptsSendWithMediaOnly(t *testing.T) {
	frame := `{"type":"send","id":"r1","number":"n1","chat":"123@g.us","media":{"path":"/tmp/a.png","mime":"image/png","name":"a.png"}}`
	command, err := ParseCommand([]byte(frame))
	if err != nil {
		t.Fatal(err)
	}
	if command.Media == nil || command.Media.Path != "/tmp/a.png" {
		t.Fatalf("media not read: %+v", command.Media)
	}
}

func TestParseCommandRejectsBrokenFrames(t *testing.T) {
	bad := []string{
		`{"type":"shutdown","extra":true}`,
		`{"Type":"shutdown"}`,
		`{"type":"SHUTDOWN"}`,
		`{"type":null}`,
		`{"type":7}`,
		`{"type":"unknown"}`,
		`{}`,
		`[]`,
		`{"type":"link_qr","id":"r1"}`,
		`{"type":"link_qr","id":"r 1","number":"n1"}`,
		`{"type":"link_qr","id":"` + strings.Repeat("a", 65) + `","number":"n1"}`,
		`{"type":"link_qr","id":"r1","number":null}`,
		`{"type":"link_qr","ID":"r1","number":"n1"}`,
		`{"type":"link_code","id":"r1","number":"n1","phone":"+628123456789"}`,
		`{"type":"link_code","id":"r1","number":"n1","phone":"12345"}`,
		`{"type":"send","id":"r1","number":"n1","chat":"123@s.whatsapp.net"}`,
		`{"type":"send","id":"r1","number":"n1","chat":"123@s.whatsapp.net","text":""}`,
		`{"type":"send","id":"r1","number":"n1","chat":"no-address","text":"hi"}`,
		`{"type":"send","id":"r1","number":"n1","chat":"123@s.whatsapp.net","media":{"path":"/a","mime":"x","extra":1}}`,
		`{"type":"send","id":"r1","number":"n1","chat":"123@s.whatsapp.net","media":{"mime":"x"}}`,
		`{"type":"send","id":"r1","number":"n1","chat":"123@s.whatsapp.net","media":{"path":"","mime":"x"}}`,
		`{"type":"typing","id":"r1","number":"n1","chat":"123@s.whatsapp.net","state":"recording"}`,
		`{"type":"history_request","id":"r1","number":"n1","chat":"123@s.whatsapp.net","before":"A","before_at":1,"before_from_me":false,"count":0}`,
		`{"type":"history_request","id":"r1","number":"n1","chat":"123@s.whatsapp.net","before":"A","before_at":1,"before_from_me":false,"count":51}`,
		`{"type":"history_request","id":"r1","number":"n1","chat":"123@s.whatsapp.net","before":"A","before_at":-1,"before_from_me":false,"count":1}`,
		`{"type":"history_request","id":"r1","number":"n1","chat":"123@s.whatsapp.net","before":"A","count":1}`,
		`{"type":"send","id":"r1","number":"n1","chat":"123@s.whatsapp.net","text":"hi","quoted":"A"}`,
		`{"type":"history_request","id":"r1","number":"n1","chat":"123@s.whatsapp.net","before":"A","before_at":1,"before_from_me":false,"count":1.5}`,
		`{"type":"stored","number":"n1","event":"e1","outcome":"ok"}`,
		`{"type":"stored","number":"n1","outcome":"stored"}`,
	}
	for _, frame := range bad {
		if _, err := ParseCommand([]byte(frame)); !errors.Is(err, stdio.ErrInvalidFrame) {
			t.Errorf("accepted %s: %v", frame, err)
		}
	}
}

func TestParseCommandCountsTextInUTF16Units(t *testing.T) {
	long := strings.Repeat("😀", MaxTextUnits/2+1) // each emoji is 2 UTF-16 units
	frame := `{"type":"send","id":"r1","number":"n1","chat":"123@s.whatsapp.net","text":"` + long + `"}`
	if _, err := ParseCommand([]byte(frame)); err == nil {
		t.Fatal("text over the limit accepted")
	}
	ok := strings.Repeat("😀", MaxTextUnits/2)
	frame = `{"type":"send","id":"r1","number":"n1","chat":"123@s.whatsapp.net","text":"` + ok + `"}`
	if _, err := ParseCommand([]byte(frame)); err != nil {
		t.Fatalf("text at the limit refused: %v", err)
	}
}

func TestParseCommandErrorHoldsNoFrameText(t *testing.T) {
	_, err := ParseCommand([]byte(`{"type":"send","id":"secret-request","number":"n1","chat":"bad","text":"private words"}`))
	if err == nil || strings.Contains(err.Error(), "private") || strings.Contains(err.Error(), "secret") {
		t.Fatalf("error leaks the frame: %v", err)
	}
}

func TestEventsMatchTheContract(t *testing.T) {
	cases := map[string]string{
		string(Done("r1", "n1")):                       `{"type":"result","id":"r1","number":"n1","ok":true}`,
		string(Failed("r1", "n1", ErrorRejected)):      `{"type":"result","id":"r1","number":"n1","ok":false,"error":"rejected"}`,
		string(QR("r1", "n1", "2@abc", 20)):            `{"type":"qr","id":"r1","number":"n1","code":"2@abc","expires_in":20}`,
		string(PairCode("r1", "n1", "ABCD-EFGH", 160)): `{"type":"pair_code","id":"r1","number":"n1","code":"ABCD-EFGH","expires_in":160}`,
		string(Status("n1", StateConnected)):           `{"type":"status","number":"n1","state":"connected"}`,
	}
	for got, want := range cases {
		if got != want {
			t.Errorf("got %s, want %s", got, want)
		}
	}
}

func TestCodeChecks(t *testing.T) {
	if !ValidPairCode("ABCD-EFGH", 160) || ValidPairCode("abcd-efgh", 160) || ValidPairCode("ABCD-EFGH", 0) {
		t.Fatal("pairing code check is wrong")
	}
	if !ValidQR("2@abc", 20) || ValidQR("", 20) || ValidQR("2@abc", 601) {
		t.Fatal("QR check is wrong")
	}
}
