use std::cell::RefCell;
use std::io::{self, BufReader, Cursor, Read, Write};
use std::rc::Rc;
use std::sync::{Arc, Mutex};
use std::thread;

use seira_wa::stdio::{FrameError, FrameReader, FrameWriter, MAX_FRAME_BYTES};
use serde_json::json;

const HELLO: &str = "{\"type\":\"hello\",\"version\":1}\n";

fn reader(input: impl AsRef<[u8]>) -> FrameReader<Cursor<Vec<u8>>> {
    FrameReader::new(Cursor::new(input.as_ref().to_vec()))
}

/// A JSON object of exactly `bytes` bytes.
fn object(bytes: usize) -> String {
    let frame = format!("{{\"data\":\"{}\"}}", "a".repeat(bytes - 11));
    assert_eq!(frame.len(), bytes);
    frame
}

#[test]
fn reads_each_frame_and_then_the_end() {
    let mut reader = reader("{\"type\":\"shutdown\"}\n \t{\"text\":\"caf\u{e9}\"} \r\n");
    assert_eq!(
        reader.read_frame(),
        Ok(Some("{\"type\":\"shutdown\"}".into()))
    );
    assert_eq!(
        reader.read_frame(),
        Ok(Some("{\"text\":\"caf\u{e9}\"}".into()))
    );
    assert_eq!(reader.read_frame(), Ok(None));
    assert_eq!(reader.read_frame(), Ok(None));
}

#[test]
fn reads_a_frame_that_arrives_in_small_parts() {
    struct OneByte(Cursor<&'static [u8]>);
    impl Read for OneByte {
        fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
            self.0.read(&mut buffer[..1])
        }
    }
    let input = OneByte(Cursor::new(b"{\"a\":1}\n{\"b\":2}\n"));
    let mut reader = FrameReader::new(BufReader::with_capacity(1, input));
    assert_eq!(reader.read_frame(), Ok(Some("{\"a\":1}".into())));
    assert_eq!(reader.read_frame(), Ok(Some("{\"b\":2}".into())));
    assert_eq!(reader.read_frame(), Ok(None));
}

#[test]
fn refuses_malformed_frames() {
    for input in [
        "\n",
        " \n",
        "null\n",
        "1\n",
        "\"{}\"\n",
        "[]\n",
        "{\n",
        "{}{}\n",
        "{} x\n",
        "{\"a\":1,}\n",
        "{'a':1}\n",
        "{\"a\":\"\t\"}\n",
        "\u{feff}{}\n",
        "\u{a0}{}\n",
    ] {
        assert_eq!(
            reader(input).read_frame(),
            Err(FrameError::Invalid),
            "{input:?}"
        );
    }
    assert_eq!(
        reader(b"{\"a\":\"\xff\"}\n").read_frame(),
        Err(FrameError::Invalid)
    );
}

#[test]
fn refuses_input_that_ends_inside_a_frame() {
    for input in ["{", "{}", "{\"type\":\"shutdown\"}", " "] {
        assert_eq!(
            reader(input).read_frame(),
            Err(FrameError::Invalid),
            "{input:?}"
        );
    }
}

#[test]
fn keeps_the_size_limit_of_the_wire() {
    let largest = object(MAX_FRAME_BYTES);
    assert_eq!(
        reader(format!("{largest}\n")).read_frame(),
        Ok(Some(largest.clone()))
    );
    for too_large in [
        format!("{largest} \n"),
        format!("{largest} "),
        format!("{}\n", object(MAX_FRAME_BYTES + 1)),
    ] {
        assert_eq!(reader(too_large).read_frame(), Err(FrameError::TooLarge));
    }
    assert_eq!(reader(largest).read_frame(), Err(FrameError::Invalid));
}

#[test]
fn stops_reading_at_the_size_limit() {
    let mut reader = FrameReader::new(BufReader::new(io::repeat(b'a')));
    assert_eq!(reader.read_frame(), Err(FrameError::TooLarge));
}

#[test]
fn never_reads_past_an_error() {
    let hidden = format!(
        "{}{{\"type\":\"shutdown\"}}\n",
        " ".repeat(MAX_FRAME_BYTES + 1)
    );
    let mut too_large = reader(hidden);
    let mut malformed = reader("nonsense\n{\"type\":\"shutdown\"}\n");
    for _ in 0..2 {
        assert_eq!(too_large.read_frame(), Err(FrameError::TooLarge));
        assert_eq!(malformed.read_frame(), Err(FrameError::Invalid));
    }
}

#[test]
fn reports_a_pipe_that_cannot_be_read() {
    struct Broken;
    impl Read for Broken {
        fn read(&mut self, _: &mut [u8]) -> io::Result<usize> {
            Err(io::Error::other("secret path"))
        }
    }
    let error = FrameReader::new(BufReader::new(Broken))
        .read_frame()
        .unwrap_err();
    assert_eq!(error, FrameError::Read);
    assert_eq!(error.to_string(), "cannot read stdio frame");
}

/// A pipe that the test can read while the writer holds it.
#[derive(Clone, Default)]
struct Pipe {
    bytes: Rc<RefCell<Vec<u8>>>,
    flushed: Rc<RefCell<usize>>,
    /// Bytes that it takes before every write fails.
    room: Option<usize>,
}

impl Pipe {
    fn text(&self) -> String {
        String::from_utf8(self.bytes.borrow().clone()).unwrap()
    }
}

impl Write for Pipe {
    fn write(&mut self, buffer: &[u8]) -> io::Result<usize> {
        let mut bytes = self.bytes.borrow_mut();
        let room = self.room.map_or(buffer.len(), |room| room - bytes.len());
        if room == 0 {
            return Err(io::ErrorKind::BrokenPipe.into());
        }
        let taken = room.min(buffer.len());
        bytes.extend_from_slice(&buffer[..taken]);
        Ok(taken)
    }

    fn flush(&mut self) -> io::Result<()> {
        *self.flushed.borrow_mut() = self.bytes.borrow().len();
        Ok(())
    }
}

#[test]
fn hello_is_the_first_frame() {
    let pipe = Pipe::default();
    let writer = FrameWriter::start(pipe.clone()).unwrap();
    assert_eq!(pipe.text(), HELLO);
    assert_eq!(*pipe.flushed.borrow(), HELLO.len());

    writer
        .write_frame(&json!({ "text": "line 1\nline 2" }))
        .unwrap();
    assert_eq!(
        pipe.text(),
        format!("{HELLO}{{\"text\":\"line 1\\nline 2\"}}\n")
    );
    assert_eq!(*pipe.flushed.borrow(), pipe.text().len());
}

#[test]
fn a_refused_event_writes_nothing() {
    let pipe = Pipe::default();
    let writer = FrameWriter::start(pipe.clone()).unwrap();
    for event in [json!([]), json!(null), json!("{}")] {
        assert_eq!(writer.write_frame(&event), Err(FrameError::Invalid));
    }
    let largest = json!({ "data": "a".repeat(MAX_FRAME_BYTES - 11) });
    let too_large = json!({ "data": "a".repeat(MAX_FRAME_BYTES - 10) });
    assert_eq!(writer.write_frame(&too_large), Err(FrameError::TooLarge));
    assert_eq!(pipe.text(), HELLO);

    writer.write_frame(&largest).unwrap();
    assert_eq!(pipe.text().len(), HELLO.len() + MAX_FRAME_BYTES + 1);
}

#[test]
fn a_failed_write_ends_the_stream() {
    let closed = Pipe {
        room: Some(0),
        ..Pipe::default()
    };
    assert!(matches!(FrameWriter::start(closed), Err(FrameError::Write)));

    /// Breaks inside the second frame, then takes bytes again.
    struct Recovers(Pipe);
    impl Write for Recovers {
        fn write(&mut self, buffer: &[u8]) -> io::Result<usize> {
            let result = self.0.write(buffer);
            if result.is_err() {
                self.0.room = None;
            }
            result
        }
        fn flush(&mut self) -> io::Result<()> {
            self.0.flush()
        }
    }
    let pipe = Pipe {
        room: Some(HELLO.len() + 3),
        ..Pipe::default()
    };
    let writer = FrameWriter::start(Recovers(pipe.clone())).unwrap();
    for _ in 0..2 {
        assert_eq!(
            writer.write_frame(&json!({ "type": "outdated" })),
            Err(FrameError::Write)
        );
        assert_eq!(pipe.text(), format!("{HELLO}{{\"t"));
    }
}

#[test]
fn threads_never_mix_their_frames() {
    #[derive(Clone, Default)]
    struct Shared(Arc<Mutex<Vec<u8>>>);
    impl Write for Shared {
        // One byte at a time, so frames mix when the writer does not hold the pipe for a whole frame.
        fn write(&mut self, buffer: &[u8]) -> io::Result<usize> {
            self.0.lock().unwrap().push(buffer[0]);
            thread::yield_now();
            Ok(1)
        }
        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }

    let output = Shared::default();
    let writer = FrameWriter::start(output.clone()).unwrap();
    thread::scope(|scope| {
        for _ in 0..8 {
            scope.spawn(|| {
                for _ in 0..10 {
                    writer.write_frame(&json!({ "type": "outdated" })).unwrap();
                }
            });
        }
    });

    let written = output.0.lock().unwrap().clone();
    let mut frames = reader(written);
    assert_eq!(frames.read_frame(), Ok(Some(HELLO.trim_end().into())));
    for _ in 0..80 {
        assert_eq!(
            frames.read_frame(),
            Ok(Some("{\"type\":\"outdated\"}".into()))
        );
    }
    assert_eq!(frames.read_frame(), Ok(None));
}
