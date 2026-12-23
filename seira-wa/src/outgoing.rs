//! The commands that work on one chat.

use std::fs::File;
use std::io::Read;
use std::path::PathBuf;
use std::time::Duration;

use tokio::sync::Semaphore;
use tokio::time::timeout;
use whatsapp_rust::download::MediaType;
use whatsapp_rust::request::IqError;
use whatsapp_rust::send::SendError;
use whatsapp_rust::upload::{UploadOptions, UploadResponse};
use whatsapp_rust::wacore::proto_helpers::build_quote_context;
use whatsapp_rust::wacore_binary::JidExt as _;
use whatsapp_rust::waproto::whatsapp as wa;
use whatsapp_rust::{Client, Jid as ClientJid};

use crate::backend::BackendError;
use crate::command::{Jid, Media, Send};

/// The largest file that a message can carry. The client holds all of it in memory.
const MAX_FILE_BYTES: u64 = 100 * 1024 * 1024;

/// How many files are in memory at the same time.
pub const MAX_UPLOADS: usize = 2;

/// How long a file waits for its turn. The server waits 30 seconds for the result, and a message must not
/// leave long after that.
const TURN: Duration = Duration::from_secs(10);

/// One person, group or channel. A list that sends to many chats, and the status updates, are refused.
pub fn chat(chat: &Jid) -> Result<ClientJid, BackendError> {
    let chat: ClientJid = chat.as_str().parse().map_err(|_| BackendError::Invalid)?;
    if chat.is_pn() || chat.is_lid() || chat.is_group() || chat.is_newsletter() {
        Ok(chat)
    } else {
        Err(BackendError::Invalid)
    }
}

/// Makes the content of a message, and uploads its file.
pub async fn content(
    client: &Client,
    command: &Send,
    uploads: &Semaphore,
) -> Result<wa::Message, BackendError> {
    let text = command.text.as_ref().map(|text| text.as_str().to_owned());
    let context = quote(command);
    let mut message = wa::Message::default();
    match (&command.media, text) {
        (Some(media), text) => {
            let turn = timeout(TURN, uploads.acquire()).await;
            let _turn = turn.map_err(|_| BackendError::RateLimited)?;
            attach(client, &mut message, media, text, context).await?;
        }
        (None, text) => {
            if let Some(context) = context {
                let mut extended = wa::message::ExtendedTextMessage::default();
                extended.text = text;
                extended.context_info = Some(context).into();
                message.extended_text_message = Some(extended).into();
            } else {
                message.conversation = text;
            }
        }
    }
    Ok(message)
}

/// The phone of the reader finds the quoted message by its id and its author. Its text stays out, because
/// the server gives none.
fn quote(command: &Send) -> Option<wa::ContextInfo> {
    let (id, author) = (command.quoted.as_ref()?, command.quoted_sender.as_ref()?);
    let mut quoted = wa::Message::default();
    quoted.conversation = Some(String::new());
    Some(build_quote_context(id.as_str(), author.as_str(), &quoted))
}

async fn attach(
    client: &Client,
    message: &mut wa::Message,
    media: &Media,
    text: Option<String>,
    context: Option<wa::ContextInfo>,
) -> Result<(), BackendError> {
    let mime = media.mime.as_str();
    let kind = match mime.split(';').next().unwrap_or_default() {
        "image/jpeg" | "image/png" => MediaType::Image,
        "video/mp4" => MediaType::Video,
        // An audio message has no place for a text.
        audio if audio.starts_with("audio/") && text.is_none() => MediaType::Audio,
        _ => MediaType::Document,
    };
    let bytes = read(media.path.as_str().into()).await?;
    let file = client
        .upload(bytes, kind, UploadOptions::default())
        .await
        .map_err(|_| BackendError::Failed)?;
    macro_rules! file {
        ($kind:ty) => {{
            let UploadResponse {
                url,
                direct_path,
                media_key,
                file_enc_sha256,
                file_sha256,
                file_length,
                media_key_timestamp,
                ..
            } = file;
            let mut part = <$kind>::default();
            part.url = Some(url);
            part.direct_path = Some(direct_path);
            part.media_key = Some(media_key.to_vec());
            part.file_enc_sha256 = Some(file_enc_sha256.to_vec());
            part.file_sha256 = Some(file_sha256.to_vec());
            part.file_length = Some(file_length);
            part.media_key_timestamp = Some(media_key_timestamp);
            part.mimetype = Some(mime.to_owned());
            part.context_info = context.into();
            part
        }};
    }
    match kind {
        MediaType::Image => {
            let mut image = file!(wa::message::ImageMessage);
            image.caption = text;
            message.image_message = Some(image).into();
        }
        MediaType::Video => {
            let mut video = file!(wa::message::VideoMessage);
            video.caption = text;
            message.video_message = Some(video).into();
        }
        MediaType::Audio => {
            message.audio_message = Some(file!(wa::message::AudioMessage)).into();
        }
        _ => {
            let mut document = file!(wa::message::DocumentMessage);
            document.caption = text;
            document.file_name = media.name.as_ref().map(|name| name.as_str().to_owned());
            message.document_message = Some(document).into();
        }
    }
    Ok(())
}

async fn read(path: PathBuf) -> Result<Vec<u8>, BackendError> {
    let read = move || {
        // The open of a pipe would wait for a writer.
        if !path.metadata().ok()?.is_file() {
            return None;
        }
        let mut bytes = Vec::new();
        let file = File::open(path).ok()?;
        file.take(MAX_FILE_BYTES + 1).read_to_end(&mut bytes).ok()?;
        (bytes.len() as u64 <= MAX_FILE_BYTES).then_some(bytes)
    };
    let bytes = tokio::task::spawn_blocking(read).await;
    bytes.ok().flatten().ok_or(BackendError::Invalid)
}

impl From<SendError> for BackendError {
    fn from(error: SendError) -> Self {
        match error {
            SendError::NotLoggedIn => Self::NotLinked,
            SendError::InvalidRequest(_) | SendError::MessageRef(_) => Self::Invalid,
            SendError::NoRecipientDevice(_) => Self::NotFound,
            SendError::Iq(IqError::ServerError { code: 429, .. }) => Self::RateLimited,
            _ => Self::Failed,
        }
    }
}
