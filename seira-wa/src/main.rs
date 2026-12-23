#[cfg(feature = "client")]
use std::env;
use std::error::Error;
use std::io::{BufReader, Write, stderr, stdin, stdout};
use std::panic;
#[cfg(feature = "client")]
use std::path::Path;
use std::process::ExitCode;
use std::sync::Arc;

use seira_wa::backend::Backend;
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
    match run() {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("seira-wa: {error}");
            ExitCode::FAILURE
        }
    }
}

#[cfg(not(feature = "client"))]
fn run() -> Result<(), Box<dyn Error>> {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_time()
        .build()?;
    runtime.block_on(serve(UnavailableBackend))
}

#[cfg(feature = "client")]
fn run() -> Result<(), Box<dyn Error>> {
    use seira_wa::client::ClientBackend;
    use seira_wa::network::{self, Trust};

    // A write to the server can block a thread, and the connections must go on.
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()?;
    let served = runtime.block_on(async {
        let Some(folder) = env::var_os("SEIRA_WA_DATA_DIR").filter(|folder| !folder.is_empty())
        else {
            return serve(UnavailableBackend).await;
        };
        let network = network::whatsapp(&Trust::system()?)?;
        let backend = ClientBackend::open(Path::new(&folder), network)
            .await
            .map_err(|_| "cannot open the session store")?;
        serve(backend).await
    });
    // A request that still runs must not hold the process.
    runtime.shutdown_background();
    served
}

async fn serve(backend: impl Backend + 'static) -> Result<(), Box<dyn Error>> {
    let engine = Engine::start(Arc::new(backend), stdout())?;
    Ok(engine.serve(BufReader::new(stdin())).await?)
}
