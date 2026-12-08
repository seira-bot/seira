# Whiteboard server

Verify the whiteboard store, write checks, live frames and routes against an
isolated fixture. Never use the app that you run every day.

## Launch

```sh
node --experimental-strip-types scripts/control-seira.ts launch
```

Note the printed URL. Call it `$URL` below. Use the token of the fixture for
`$TOKEN` when the fixture asks for one.

## Create a board and write to it

```sh
curl -s -X POST "$URL/api/whiteboards" -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' -d '{"threadId":"<thread id>"}'
curl -s -X POST "$URL/api/whiteboards/<board id>/write" -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"ops":[{"op":"add","element":{"type":"sticky","x":0,"y":0,"w":160,"h":100,"text":"hello"}}]}'
curl -s "$URL/api/whiteboards/<board id>" -H "authorization: Bearer $TOKEN"
curl -s "$URL/api/whiteboards/<board id>/changes?since=0" -H "authorization: Bearer $TOKEN"
```

Expect:

- The write returns `seq`, `revs`, `added` and `writeId`.
- The board lists the sticky with `rev` 1.
- The changes call lists the sticky with the same `seq`.

## Refusals

Send a write with an image `attachment` of `../x.png`, a `sticky` with `w` of `0`, and an arrow that ends at
a missing element. Expect status 409, `code` and a `refused` list with one entry for each bad op. Read the board
again: it must not have changed.

## Undo, svg and read-only

```sh
curl -s -X POST "$URL/api/whiteboards/writes/<write id>/undo" -H "authorization: Bearer $TOKEN"
curl -s -D - "$URL/api/whiteboards/<board id>/pages/<page id>/svg" -H "authorization: Bearer $TOKEN" -o /dev/null
```

Expect the undo to return `restored` and `skipped`. Expect the svg answer to carry `image/svg+xml`, `nosniff`
and a `content-security-policy` with `sandbox`. Send the same request with the `etag` as `if-none-match`: expect 304.
A person with only view access to the bot gets 403 on a write and 404 when the thread is not visible.

## Tests and benchmark

Run on the build host, with a memory cap:

```sh
pnpm vitest run server/whiteboards server/host/whiteboard-host.test.ts server/host/whiteboard-wiring.test.ts server/routes/whiteboards.test.ts --maxWorkers=4
pnpm bench:whiteboard
```

The benchmark seeds a board with 20,000 elements and times 200 writes of 200 ops. Its p95 must stay at or under 50 ms.
