use std::io::{BufReader, stdin, stdout};
use std::process::ExitCode;
use std::sync::Arc;

use seira_wa::engine::Engine;
use seira_wa::unavailable::UnavailableBackend;

fn main() -> ExitCode {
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
