use seira_wa::command::{Command, MAX_TEXT_UTF16_UNITS, Outcome, TypingState};
use seira_wa::stdio::FrameError;
use serde_json::json;

const EMOJI: &str = "\u{1F600}";

fn parse(frame: &str) -> Command {
    Command::parse(frame).unwrap_or_else(|error| panic!("{error}: {frame}"))
}

fn refuses(frame: &str) {
    assert_eq!(
        Command::parse(frame).err(),
        Some(FrameError::Invalid),
        "{frame}"
    );
}

/// A `send` command with these JSON members after the required ones.
fn send(members: &str) -> String {
    format!(r#"{{"type":"send","id":"r1","number":"n1","chat":"123@s.whatsapp.net"{members}}}"#)
}

fn sent_text(json_string: &str) -> String {
    let Command::Send(command) = parse(&send(&format!(r#","text":{json_string}"#))) else {
        panic!("not a send command");
    };
    command.text.unwrap().as_str().to_owned()
}

#[test]
fn refuses_a_wrong_list_of_numbers() {
    for numbers in [
        "",
        r#","numbers":null"#,
        r#","numbers":"n1""#,
        r#","numbers":["1@lid"]"#,
    ] {
        refuses(&format!(r#"{{"type":"numbers"{numbers}}}"#));
    }
}

#[test]
fn reads_every_command() {
    let Command::Numbers(command) = parse(r#"{"type":"numbers","numbers":["n1","n-2"]}"#) else {
        panic!("not numbers");
    };
    let numbers: Vec<_> = command
        .numbers
        .iter()
        .map(|number| number.as_str())
        .collect();
    assert_eq!(numbers, ["n1", "n-2"]);

    let Command::LinkQr(command) = parse(r#"{"type":"link_qr","id":"r1","number":"n1"}"#) else {
        panic!("not link_qr");
    };
    assert_eq!((command.id.as_str(), command.number.as_str()), ("r1", "n1"));

    let Command::LinkCode(command) =
        parse(r#"{"type":"link_code","id":"r1","number":"n1","phone":"10000000000"}"#)
    else {
        panic!("not link_code");
    };
    assert_eq!(command.phone.as_str(), "10000000000");

    let Command::Send(command) = parse(&send(
        r#","text":"hi","quoted":"ABC.1","quoted_sender":"1@lid""#,
    )) else {
        panic!("not send");
    };
    assert_eq!(command.chat.as_str(), "123@s.whatsapp.net");
    assert_eq!(command.text.unwrap().as_str(), "hi");
    assert_eq!(command.quoted.unwrap().as_str(), "ABC.1");
    assert_eq!(command.quoted_sender.unwrap().as_str(), "1@lid");
    assert!(command.media.is_none() && command.message.is_none());

    let Command::Send(command) = parse(&send(r#","text":"hi","message":"3EB0AB12""#)) else {
        panic!("not send");
    };
    assert_eq!(command.message.unwrap().as_str(), "3EB0AB12");

    let Command::Revoke(command) =
        parse(r#"{"type":"revoke","id":"r1","number":"n1","chat":"1:2@g.us","message":"ABC"}"#)
    else {
        panic!("not revoke");
    };
    assert_eq!(command.chat.as_str(), "1:2@g.us");
    assert_eq!(command.message.as_str(), "ABC");

    for (state, want) in [
        ("composing", TypingState::Composing),
        ("paused", TypingState::Paused),
    ] {
        let Command::Typing(command) = parse(&format!(
            r#"{{"type":"typing","id":"r1","number":"n1","chat":"1@g.us","state":"{state}"}}"#
        )) else {
            panic!("not typing");
        };
        assert!(command.state == want);
    }

    for (count, want) in [("1", 1), ("50", 50), ("5.0", 5)] {
        let Command::HistoryRequest(command) = parse(&history(count)) else {
            panic!("not history_request");
        };
        assert_eq!(command.before.as_str(), "ABC");
        assert_eq!(command.before_at.as_millis(), 1_700_000_000_000);
        assert!(!command.before_from_me);
        assert_eq!(command.count.get(), want);
    }

    let Command::Download(command) = parse(&download("ab12", "/data/a.part")) else {
        panic!("not download");
    };
    assert_eq!(command.reference.as_str(), "ab12");
    assert_eq!(command.path.as_str(), "/data/a.part");

    assert!(matches!(
        parse(r#"{"number":"n1","id":"r1","type":"logout"}"#),
        Command::Logout(_)
    ));
    assert!(matches!(parse(r#"{"type":"shutdown"}"#), Command::Shutdown));

    for (outcome, want) in [
        ("stored", Outcome::Stored),
        ("duplicate", Outcome::Duplicate),
        ("discarded", Outcome::Discarded),
        ("failed", Outcome::Failed),
    ] {
        let Command::Stored(command) = parse(&format!(
            r#"{{"type":"stored","number":"n1","event":"e1","outcome":"{outcome}"}}"#
        )) else {
            panic!("not stored");
        };
        assert_eq!(command.event.as_str(), "e1");
        assert_eq!(command.outcome, want);
    }
}

fn download(reference: &str, path: &str) -> String {
    json!({ "type": "download", "id": "r1", "number": "n1", "ref": reference, "path": path })
        .to_string()
}

fn history(count: &str) -> String {
    format!(
        r#"{{"type":"history_request","id":"r1","number":"n1","chat":"1@g.us","before":"ABC","before_at":1700000000000,"before_from_me":false,"count":{count}}}"#
    )
}

#[test]
fn reads_a_file_without_text() {
    let Command::Send(command) = parse(&send(
        r#","media":{"path":"/tmp/a.png","mime":"image/png","name":"a.png"}"#,
    )) else {
        panic!("not send");
    };
    let media = command.media.unwrap();
    assert!(command.text.is_none());
    assert_eq!(media.path.as_str(), "/tmp/a.png");
    assert_eq!(media.mime.as_str(), "image/png");
    assert_eq!(media.name.unwrap().as_str(), "a.png");

    parse(&send(r#","media":{"path":"/a","mime":"","name":""}"#));
}

#[test]
fn refuses_a_wrong_type_or_shape() {
    for frame in [
        "{}",
        "[]",
        r#"["shutdown"]"#,
        r#"{"type":null}"#,
        r#"{"type":7}"#,
        r#"{"type":"unknown"}"#,
        r#"{"type":"SHUTDOWN"}"#,
        r#"{"type":{"shutdown":null}}"#,
        r#"{"Type":"shutdown"}"#,
        r#"{"type":"shutdown","extra":true}"#,
        r#"{"type":"shutdown","type":"shutdown"}"#,
        r#"{"type":"shutdown","id":"r1"}"#,
        r#"{"type":"link_qr","id":"r1"}"#,
        r#"{"type":"link_qr","number":"n1"}"#,
        r#"{"type":"link_qr","id":"r1","number":null}"#,
        r#"{"type":"link_qr","id":"r1","number":1}"#,
        r#"{"type":"link_qr","ID":"r1","number":"n1"}"#,
        r#"{"type":"link_qr","id":"r1","id":"r2","number":"n1"}"#,
        r#"{"type":"link_qr","id":"r1","number":"n1","phone":"10000000000"}"#,
        r#"{"type":"link_code","id":"r1","number":"n1"}"#,
        r#"{"type":"revoke","id":"r1","number":"n1","chat":"1@g.us"}"#,
        r#"{"type":"typing","id":"r1","number":"n1","chat":"1@g.us","state":"recording"}"#,
        r#"{"type":"history_request","id":"r1","number":"n1","chat":"1@g.us","before":"A","before_from_me":false,"count":1}"#,
        r#"{"type":"history_request","id":"r1","number":"n1","chat":"1@g.us","before":"A","before_at":1,"count":1}"#,
        r#"{"type":"download","id":"r1","number":"n1","path":"/a"}"#,
        r#"{"type":"download","id":"r1","number":"n1","ref":"ab"}"#,
        r#"{"type":"logout","id":"r1"}"#,
        r#"{"type":"stored","number":"n1","outcome":"stored"}"#,
        r#"{"type":"stored","number":"n1","event":"e1"}"#,
        r#"{"type":"stored","number":"n1","event":"e1","outcome":"ok"}"#,
        r#"{"type":"stored","number":"n1","event":"e1","outcome":null}"#,
        r#"{"type":"stored","number":"n1","event":"e1","outcome":{"stored":null}}"#,
        r#"{"type":"typing","id":"r1","number":"n1","chat":"1@g.us","state":{"paused":null}}"#,
    ] {
        refuses(frame);
    }
    for members in [
        "",
        r#","text":null"#,
        r#","text":"""#,
        r#","text":7"#,
        r#","text":["hi"]"#,
        r#","text":"hi","quoted":null"#,
        r#","text":"hi","message":null"#,
        r#","text":"hi","message":"no id""#,
        r#","text":"hi","quoted":"ABC""#,
        r#","text":"hi","quoted_sender":"1@lid""#,
        r#","text":"hi","quoted":"ABC","quoted_sender":"me""#,
        r#","text":"hi","media":null"#,
        r#","text":"hi","extra":1"#,
        r#","media":{}"#,
        r#","media":{"mime":"x"}"#,
        r#","media":{"path":"/a"}"#,
        r#","media":{"path":"","mime":"x"}"#,
        r#","media":{"path":"/a","mime":"x","name":null}"#,
        r#","media":{"path":"/a","mime":"x","extra":1}"#,
        r#","media":["/a","x"]"#,
        r#","media":["/a","x","name"]"#,
    ] {
        refuses(&send(members));
    }
}

#[test]
fn refuses_an_extra_field_in_every_command() {
    for frame in [
        json!({ "type": "link_qr", "id": "r1", "number": "n1" }),
        json!({ "type": "link_code", "id": "r1", "number": "n1", "phone": "10000000000" }),
        json!({ "type": "send", "id": "r1", "number": "n1", "chat": "1@g.us", "text": "hi" }),
        json!({ "type": "revoke", "id": "r1", "number": "n1", "chat": "1@g.us", "message": "A" }),
        json!({ "type": "typing", "id": "r1", "number": "n1", "chat": "1@g.us", "state": "paused" }),
        json!({ "type": "history_request", "id": "r1", "number": "n1", "chat": "1@g.us", "before": "A", "before_at": 0, "before_from_me": true, "count": 1 }),
        json!({ "type": "download", "id": "r1", "number": "n1", "ref": "ab", "path": "/a" }),
        json!({ "type": "logout", "id": "r1", "number": "n1" }),
        json!({ "type": "shutdown" }),
        json!({ "type": "stored", "number": "n1", "event": "e1", "outcome": "stored" }),
    ] {
        parse(&frame.to_string());
        let mut extra = frame;
        extra["extra"] = 1.into();
        refuses(&extra.to_string());
    }
}

#[test]
fn keeps_the_limits_of_each_field() {
    let link = |id: &str| json!({ "type": "link_qr", "id": id, "number": "n1" }).to_string();
    parse(&link("aZ_-09"));
    parse(&link(&"a".repeat(64)));
    for id in ["", "r 1", "r.1", "r1\n", "\u{e9}", &"a".repeat(65)] {
        refuses(&link(id));
    }

    let code = |phone: &str| {
        json!({ "type": "link_code", "id": "r1", "number": "n1", "phone": phone }).to_string()
    };
    parse(&code("123456"));
    parse(&code("123456789012345"));
    for phone in [
        "",
        "12345",
        "1234567890123456",
        "+1234567",
        "123 4567",
        "\u{661}23456",
    ] {
        refuses(&code(phone));
    }

    let revoke = |chat: &str, message: &str| {
        json!({ "type": "revoke", "id": "r1", "number": "n1", "chat": chat, "message": message })
            .to_string()
    };
    let (user, server) = ("a".repeat(96), "g".repeat(32));
    parse(&revoke(&format!("{user}@{server}"), &"A".repeat(128)));
    parse(&revoke("aZ0._:+-9@s.net", "aZ0._-9"));
    for chat in [
        "123",
        "@g.us",
        "123@",
        "1@g.us@g.us",
        "1@G.us",
        "1@g1.us",
        "1/2@g.us",
        "1@g.us\n",
        &format!("{user}a@{server}"),
        &format!("{user}@{server}g"),
    ] {
        refuses(&revoke(chat, "ABC"));
    }
    parse(&download(&"a".repeat(2048), &"p".repeat(4096)));
    for (reference, path) in [
        ("", "/a"),
        (&*"a".repeat(2049), "/a"),
        ("ab", ""),
        ("ab", &"p".repeat(4097)),
    ] {
        refuses(&download(reference, path));
    }
    for message in ["", "A B", "A:B", &"A".repeat(129)] {
        refuses(&revoke("1@g.us", message));
    }

    for count in ["0", "51", "-1", "1.5", "257", "1e999", "\"5\"", "true"] {
        refuses(&history(count));
    }

    let before_at = |at: &str| history("1").replace("1700000000000", at);
    parse(&before_at("0"));
    parse(&before_at("8640000000000000"));
    for at in ["-1", "1.5", "8640000000000001", "\"1\"", "true"] {
        refuses(&before_at(at));
    }
}

#[test]
fn counts_text_in_utf16_units() {
    let text = |value: String| send(&format!(r#","text":"{value}""#));
    parse(&text("a".repeat(MAX_TEXT_UTF16_UNITS)));
    refuses(&text("a".repeat(MAX_TEXT_UTF16_UNITS + 1)));
    parse(&text(EMOJI.repeat(MAX_TEXT_UTF16_UNITS / 2)));
    refuses(&text(EMOJI.repeat(MAX_TEXT_UTF16_UNITS / 2 + 1)));

    let media = |path: usize, mime: usize, name: usize| {
        send(&format!(
            r#","media":{{"path":"{}","mime":"{}","name":"{}"}}"#,
            EMOJI.repeat(path / 2) + &"a".repeat(path % 2),
            "m".repeat(mime),
            "n".repeat(name),
        ))
    };
    parse(&media(4096, 127, 255));
    refuses(&media(4097, 127, 255));
    refuses(&media(4096, 128, 255));
    refuses(&media(4096, 127, 256));
}

#[test]
fn half_an_emoji_becomes_a_replacement_character() {
    for (json, want) in [
        (r#""cut \ud83d""#, "cut \u{fffd}"),
        (r#""\ude00 cut""#, "\u{fffd} cut"),
        (r#""\ud83d\ud83d\ude00""#, "\u{fffd}\u{1F600}"),
        (r#""\ude00\ud83d""#, "\u{fffd}\u{fffd}"),
        (r#""\ud83dx\ude00""#, "\u{fffd}x\u{fffd}"),
        (r#""\ud83d\n""#, "\u{fffd}\n"),
        (
            r#""\ud83d\ude00 \u00ed \ud7ff""#,
            "\u{1F600} \u{ed} \u{d7ff}",
        ),
        ("\"\u{1F600} \u{ed} \u{d7ff}\"", "\u{1F600} \u{ed} \u{d7ff}"),
    ] {
        assert_eq!(sent_text(json), want, "{json}");
    }

    let half = r"\ud83d";
    let text = |units: usize| send(&format!(r#","text":"{}""#, half.repeat(units)));
    parse(&text(MAX_TEXT_UTF16_UNITS));
    refuses(&text(MAX_TEXT_UTF16_UNITS + 1));

    parse(&send(&format!(
        r#","media":{{"path":"/{half}","mime":"{half}","name":"{half}"}}"#
    )));
    refuses(&format!(
        r#"{{"type":"link_qr","id":"{half}","number":"n1"}}"#
    ));
}

#[test]
fn refuses_deep_nesting() {
    let deep = "[".repeat(100_000) + &"]".repeat(100_000);
    refuses(&format!(r#"{{"type":"shutdown","extra":{deep}}}"#));
    refuses(&format!(r#"{{"type":{deep}}}"#));
    refuses(&send(&format!(r#","media":{deep}"#)));
}
