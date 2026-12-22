use std::process::ExitCode;

use seira_wa::backend::BackendError;

fn main() -> ExitCode {
    eprintln!("seira-wa: {}", BackendError::Unavailable);
    ExitCode::FAILURE
}
