# WhatsApp Agents preview

**Draft for review.** Publish this guide after the WhatsApp page in bot
settings is ready and the preview is approved.

Use WhatsApp on your phone to chat with one Seira bot. Each connection links
one WhatsApp agent to one bot. Your messages appear in the bot's **WhatsApp**
conversation in Seira.

This is not the same as a WhatsApp number that you link to Seira. In the
settings of a bot, the **WhatsApp Agents** row is the feature of this guide. A
row that says **WhatsApp number** shows a number that you linked in Apps and that
the bot handles. It opens the page of that number.

On that page, the **Who handles it** tab adds, changes or removes the bots and
departments of the number. Each one has a role, the chats that it takes, and for
a department the way that Seira picks a bot. The tab also says when bots answer in
groups and how many new chats a bot may start in a day.

In Advanced, the tab also has **Who answers first**, a list of rules. A rule picks a bot
or a department for chosen chats, or for a message that has one of its names. The first
rule that matches counts, and you can move a rule up or down. A bot that answered in a
chat in the last 24 hours keeps that chat. When no rule matches, the last rule in the
list decides. Without rules, the first bot or department of the number that can take
the chat answers. A rule never gives a bot more than its role and its chats allow.
Below the rules, **Connection** shows as what the number is linked, when it was last
connected, and how much storage the chats and files of all your numbers take. A detail
that Seira does not know is left out. In Advanced, **Downloaded files** shows how much
space the files that Seira saved from chats of all your numbers take, and **Clear** deletes them. Seira
downloads a file only when you open it, and a later open downloads it again if your phone still has it.

To keep a chat private, open it in the **Chats** tab and choose **Keep private**.
Seira deletes the messages and files that it saved from the chat, including files
downloaded to open here, and refuses to open a file of that chat. No bot can
open it. What a bot already read or wrote in its own conversation stays there, and
so do backups that you made. When you turn it off, Seira saves only the messages
that come from then on.

In a chat, choose a file on a message to open it. Seira downloads it from your phone
the first time and uses the saved copy after that. The chat shows while it is
downloading, and says when the file is gone from your phone or WhatsApp is not
connected.

In Advanced, **Load older messages** at the top of a chat asks your phone for up
to 50 messages from before the oldest one that Seira has. Your phone must be on
and have internet. If it does not answer, choose **Try again**. Older messages do
not make a bot answer and do not count as unread. If the phone sends one, the chat is
not a new chat any more for a bot that takes new chats only.

After you write in a chat from your phone, bots stay quiet there for 30 minutes. A
banner in the chat says until when. **Let bots answer now** ends the quiet time, and a bot
gets the last message that nobody answered yet. **Hand to…** gives the chat to
another bot or department that answers it, and does not end the quiet time.
**Unsend** deletes a message of a bot for everyone, while WhatsApp still allows it.

## Who can use the preview

You need access to WhatsApp Agents in your WhatsApp account. You must create
the WhatsApp agent yourself and own a Seira instance that only you use. The
preview excludes shared workspaces, hosted organization workspaces, and team
Clouds. The agent can message only its creator. Use your own chat with the
agent. Group chats and messages to other numbers are outside the preview.

Seira keeps this feature off by default. An approved preview build needs the
server setting `SEIRA_WHATSAPP_AGENT_PREVIEW=1`.

## Draft setup

The WhatsApp page in bot settings is pending. Check these steps against the
finished page before publication.

1. Create a WhatsApp agent in your own WhatsApp account and get its API key.
2. Open the WhatsApp page in the settings for your chosen bot. Enter the key
   there and check that the connection is waiting for your first message.
3. On your phone, open the chat with your WhatsApp agent and send a message.
4. In Seira, use the connection's test message action. Check that the
   confirmation arrives on the same phone. If Seira asks you to send a message
   first, send one from the account that created the agent, then try again.

## Chat with your bot

- From WhatsApp, send text, photos, documents, videos, audio, stickers, or voice
  notes. Before the bot starts its turn, Seira automatically sends voice note
  audio to Fish Audio for transcription if you set a Fish Audio key. If you
  have no Fish Audio key and set your own ElevenLabs key, Seira sends the audio
  to ElevenLabs.
  With neither key, the voice note stays an audio attachment without a transcript.
- From Seira, the bot sends its final reply and supported files in that reply.
  Long replies can arrive in several messages. WhatsApp can show a read receipt
  and a typing indicator. Routines and automations stay in Seira.
- If the bot needs an answer or approval, WhatsApp receives a short message
  that asks you to open Seira. Open the bot's **WhatsApp** conversation in
  Seira and use the card there. The bot can then continue the turn.

## Approved phone test checklist

Run this test only with approval, on an isolated Seira instance with a test
bot and a WhatsApp account that has access to WhatsApp Agents. Use a dedicated
test agent and synthetic content for every step.

- [ ] Record the Seira build's commit SHA and the test date. Confirm that the
  preview is enabled and the instance has one owner.
- [ ] Connect the test agent and confirm that Seira waits for the first
  message. Try the test message before sending anything from the phone.
  Confirm that Seira asks you to send a message first and the phone receives
  no test message.
- [ ] From the creator's phone, send “Reply with SEIRA TEST OK.” Confirm that
  the text appears in the bot's **WhatsApp** conversation in Seira and the
  bot's final reply arrives in WhatsApp.
- [ ] Use the connection's test message action again. Confirm that the phone
  receives one confirmation that names the test bot.
- [ ] Send a small synthetic PNG with a caption from the phone. Confirm that
  the image and caption appear together in Seira. Ask the bot to return the
  image as an attachment and verify that the phone can open it.
- [ ] Send a synthetic request that makes the test bot ask a question. Verify
  that WhatsApp receives one prompt to open Seira and that the card appears
  in the same **WhatsApp** conversation. Answer the card in Seira. Confirm
  that the turn continues and its final reply arrives on the phone.
- [ ] Set the **WhatsApp** test conversation to **Ask every time** and use
  an engine that supports this level. Ask the bot to do a harmless action
  that requires approval in that mode. Confirm that WhatsApp receives one
  prompt to open Seira. Approve the action in the same **WhatsApp**
  conversation and confirm that the final reply arrives on the phone.
- [ ] Disconnect the agent in Seira and confirm that another synthetic
  message starts no turn. Revoke the test key in WhatsApp. Remove the test
  chat and files from both sides, then turn off the preview on the test
  instance.

Record the result of each check and any failure. Keep keys, phone numbers,
account details, and personal content out of the evidence. Crop or redact any
screenshots before sharing them.
