//! Bounded JSON lines on the private pipes between the Seira server and this process.
//!
//! A frame is one JSON object in UTF-8, then a newline. `shared/whatsapp-wire.ts` holds the contract.
//! An error never holds a part of a frame, because a frame can carry pairing codes and messages.

use std::error::Error;
use std::fmt;
use std::io::{BufRead, Read, Write};
use std::sync::{Mutex, PoisonError};

use serde::Serialize;
use serde::de::IgnoredAny;
use serde_json::json;

/// The version that `hello` announces: `WA_WIRE_VERSION` in `shared/whatsapp-wire.ts`.
pub const WIRE_VERSION: u32 = 1;

/// The largest frame in bytes, without its newline: `WA_MAX_FRAME_BYTES` in `shared/whatsapp-wire.ts`.
pub const MAX_FRAME_BYTES: usize = 1 << 20;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FrameError {
    TooLarge,
    /// Not one JSON object in UTF-8 on a line that ends with a newline.
    Invalid,
    Read,
    Write,
}

impl fmt::Display for FrameError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::TooLarge => "stdio frame too large",
            Self::Invalid => "invalid stdio frame",
            Self::Read => "cannot read stdio frame",
            Self::Write => "cannot write stdio frame",
        })
    }
}

impl Error for FrameError {}

/// Reads the frames of the server.
pub struct FrameReader<R> {
    input: R,
    failed: Option<FrameError>,
}

impl<R: BufRead> FrameReader<R> {
    pub fn new(input: R) -> Self {
        Self {
            input,
            failed: None,
        }
    }

    /// Returns the next frame, or `None` at the end of the input. The caller must check its fields.
    ///
    /// The first error ends the stream: every later call returns it again. Without that, the rest of
    /// a line that is too large would read as a frame of its own.
    pub fn read_frame(&mut self) -> Result<Option<String>, FrameError> {
        if let Some(error) = self.failed {
            return Err(error);
        }
        let frame = self.next_frame();
        self.failed = frame.as_ref().err().copied();
        frame
    }

    fn next_frame(&mut self) -> Result<Option<String>, FrameError> {
        let mut line = Vec::new();
        self.input
            .by_ref()
            .take(MAX_FRAME_BYTES as u64 + 1)
            .read_until(b'\n', &mut line)
            .map_err(|_| FrameError::Read)?;
        if line.is_empty() {
            return Ok(None);
        }
        if line.pop() != Some(b'\n') {
            return Err(if line.len() == MAX_FRAME_BYTES {
                FrameError::TooLarge
            } else {
                FrameError::Invalid
            });
        }
        let line = String::from_utf8(line).map_err(|_| FrameError::Invalid)?;
        let frame = line.trim_matches([' ', '\t', '\r']);
        if !frame.starts_with('{') || serde_json::from_str::<IgnoredAny>(frame).is_err() {
            return Err(FrameError::Invalid);
        }
        Ok(Some(frame.to_owned()))
    }
}

/// Writes the frames of this process. Threads can share it: each frame stays whole.
pub struct FrameWriter<W> {
    output: Mutex<Option<W>>,
}

impl<W: Write> FrameWriter<W> {
    /// Writes `hello`. This is the only way to get a writer, so `hello` is always the first frame.
    pub fn start(output: W) -> Result<Self, FrameError> {
        let writer = Self {
            output: Mutex::new(Some(output)),
        };
        writer.write_frame(&json!({ "type": "hello", "version": WIRE_VERSION }))?;
        Ok(writer)
    }

    /// Writes one event and flushes it.
    ///
    /// A failed write can leave a part of a frame in the pipe, so every later call fails too.
    pub fn write_frame(&self, event: &impl Serialize) -> Result<(), FrameError> {
        let mut line = serde_json::to_vec(event).map_err(|_| FrameError::Invalid)?;
        if line.first() != Some(&b'{') {
            return Err(FrameError::Invalid);
        }
        if line.len() > MAX_FRAME_BYTES {
            return Err(FrameError::TooLarge);
        }
        line.push(b'\n');

        let mut slot = self.output.lock().unwrap_or_else(PoisonError::into_inner);
        // Out of the slot until the write is complete, so a write that fails or panics ends the stream.
        let mut output = slot.take().ok_or(FrameError::Write)?;
        output
            .write_all(&line)
            .and_then(|()| output.flush())
            .map_err(|_| FrameError::Write)?;
        *slot = Some(output);
        Ok(())
    }
}
