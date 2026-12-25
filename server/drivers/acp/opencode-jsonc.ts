/** OpenCode's configuration format: JSON with comments and trailing commas. Undefined when it is neither. */
export function parseJsonc(text: string): unknown {
  let plain = "";
  let inString = false;
  for (let index = text.startsWith("\uFEFF") ? 1 : 0; index < text.length; index += 1) {
    const character = text[index]!;
    if (inString) {
      plain += character;
      if (character === "\\") plain += text[++index] ?? "";
      else if (character === '"') inString = false;
    } else if (character === '"') {
      inString = true;
      plain += character;
    } else if (character === "/" && text[index + 1] === "/") {
      while (index < text.length && text[index] !== "\n") index += 1;
      plain += "\n";
    } else if (character === "/" && text[index + 1] === "*") {
      index += 2;
      while (index < text.length && !(text[index] === "*" && text[index + 1] === "/")) index += 1;
      index += 1;
    } else if (character === "}" || character === "]") {
      const before = plain.trimEnd();
      plain = (before.endsWith(",") ? before.slice(0, -1) : plain) + character;
    } else plain += character;
  }
  try {
    return JSON.parse(plain);
  } catch {
    return undefined;
  }
}
