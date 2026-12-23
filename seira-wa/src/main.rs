use std::io::{BufReader, Write, stderr, stdin, stdout};
use std::panic;
use std::process::ExitCode;
use std::sync::Arc;

use seira_wa::engine::Engine;
use seira_wa::unavailable::UnavailableBackend;

fn main() -> ExitCode {
    // The default hook prints the message of a panic, which can hold private text.
    // `eprintln!` would panic again when nobody reads stderr.
    panic::set_hook(Box::new(|panic| {
        let _ = match panic.location() {
            Some(place) => writeln!(stderr(), "seira-wa: panic at {place}"),
            None => writeln!(stderr(), "seira-wa: panic"),
        };
    }));
    let run = async {
        let engine = Engine::start(Arc::new(UnavailableBackend), stdout())?;
        engine.serve(BufReader::new(stdin())).await
    };
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_time()
        .build()
        .expect("a runtime without I/O");
    match runtime.block_on(run) {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("seira-wa: {error}");
            ExitCode::FAILURE
        }
    }
}
