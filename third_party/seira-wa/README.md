# seira-wa third-party notices

`THIRD_PARTY_LICENSES.txt` lists every package that `seira-wa` links or builds
with when its `client` feature is on, with the licence and notice files that each
package ships. Test-only packages are left out. The app and the server image do
not include `seira-wa`. Each release of its builds (`seira-wa-v<version>`) carries
this file (see [`docs/releasing.md`](../../docs/releasing.md#the-whatsapp-program)).

The client is [whatsapp-rust](https://github.com/oxidezap/whatsapp-rust) `v0.8.0`
at commit `f326af669b36263a23ecbf682ab64580098b1faa` (MIT). Two of its crates
carry other parts:

- `wacore-libsignal`: curve arithmetic from curve25519-dalek (BSD-3-Clause).
- `waproto`: an ownership mechanism from buffa (Apache-2.0).

`libsqlite3-sys` builds SQLite from the source that it ships. SQLite is in the
public domain and has no licence text.

`diesel_attribute_parser` ships no licence text, so the file gives the text of
`diesel`, which comes from the same repository under the same licence.

After a change to `seira-wa/Cargo.lock`, write the file again and check the
licences:

```sh
node third_party/seira-wa/generate.mjs
cargo deny --manifest-path seira-wa/Cargo.toml --locked check licenses bans sources
node scripts/scan-seira-wa-licenses.mjs
```

The last command reads the source of each dependency and fails on a new mark of the
GPL family or of Signal Messenger (see [`docs/ci.md`](../../docs/ci.md#license-scan)).
