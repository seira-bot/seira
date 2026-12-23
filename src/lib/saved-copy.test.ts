import { expect, it } from "vitest";
import { savedText } from "./saved-copy";

it.each([
  ["![A chart](https://example.test/a.png)", "A chart"],
  ["![x][r]", "[x][r]"],
  ["!![x][r]", "[x][r]"],
  ["!!![r]", "[r]"],
  ["!data:;base64,AAAA[x][r]", "[x][r]"],
  ["Look![ref]", "Look[ref]"],
  ["![logo](data:image/png;base64,AAAA)", "logo"],
  ["Done!! [a link](https://example.test)", "Done!! [a link](https://example.test)"],
])("a saved text keeps no picture: %s", (text, saved) => {
  expect(savedText(`${text}\n\n[r]: https://example.test/a.png`)).toBe(`${saved}\n\n[r]: https://example.test/a.png`);
});
