import { parseSkillMd } from "../../shared/skill-md.ts";
import { MAX_SKILL_REFERENCES, referenceLimitError, STAGED_SKILL_FILE_MAX_BYTES, STAGED_SKILL_REFERENCE_MAX_BYTES } from "../skill-storage.ts";
import type { Snapshot } from "./ledger.ts";

export const LONG_SKILL_CHARS = 12_000;
type Proposal = Pick<Snapshot, "skillMd" | "references"> | { error: string };

function proposal(skillMd: string, references: Snapshot["references"]): Proposal {
  if (Buffer.byteLength(skillMd) > STAGED_SKILL_FILE_MAX_BYTES) return { error: "The combined skill is too large." };
  const error = referenceLimitError(references);
  return error ? { error } : { skillMd, references };
}

export function merge(target: Snapshot, other: Snapshot): Proposal {
  if (target.name === other.name) return { error: "Choose two different skills." };
  if (target.shared || other.shared) return { error: "Only private skills can be combined." };
  const parsed = parseSkillMd(other.skillMd);
  if ("error" in parsed) return parsed;
  const references = [...target.references];
  for (const file of other.references) {
    const existing = references.find((candidate) => candidate.path === file.path);
    if (!existing) references.push(file);
    else if (existing.content !== file.content) return { error: "These skills use the same reference path for different files." };
  }
  return proposal(target.skillMd + "\n\n## " + parsed.description + "\n\n" + parsed.body, references);
}

function sections(body: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let fence = "";
  for (const line of body.matchAll(/^.*$/gm)) {
    const value = line[0]!;
    const marker = /^ {0,3}(\x60{3,}|~{3,})(.*)$/.exec(value);
    if (marker) {
      if (!fence) fence = marker[1]!;
      else if (marker[1]!.startsWith(fence) && !marker[2]!.trim()) fence = "";
    }
    if (!fence && /^#{2,3} +\S/.test(value)) {
      parts.push(body.slice(start, line.index));
      start = line.index;
    }
  }
  if (fence) return [];
  parts.push(body.slice(start));
  return parts;
}

function splitReference(text: string): string[] {
  if (Buffer.byteLength(text) <= STAGED_SKILL_REFERENCE_MAX_BYTES) return [text];
  if (/^ {0,3}(?:\x60{3,}|~{3,})/m.test(text)) return [];
  const chunks: string[] = [];
  let chunk = "";
  let bytes = 0;
  for (const paragraph of text.split(/(?<=\n)(?=\r?\n)/)) {
    const size = Buffer.byteLength(paragraph);
    if (size > STAGED_SKILL_REFERENCE_MAX_BYTES) return [];
    if (bytes + size > STAGED_SKILL_REFERENCE_MAX_BYTES) {
      chunks.push(chunk);
      chunk = "";
      bytes = 0;
    }
    chunk += paragraph;
    bytes += size;
  }
  if (chunk) chunks.push(chunk);
  return chunks;
}

export function compact(skill: Snapshot): Proposal {
  if (skill.shared) return { error: "Only private skills can use references." };
  const parsed = parseSkillMd(skill.skillMd);
  if ("error" in parsed) return parsed;
  const parts = sections(parsed.body);
  const references = [...skill.references];
  const originalCount = references.length;
  const header = skill.skillMd.slice(0, skill.skillMd.length - parsed.body.length);
  let length = skill.skillMd.length;
  const candidates = parts.map((text, index) => ({ text, index }))
    .filter(({ text }) => text.length > 256 && !/\]\s*\(|references\/|^ *\[[^\]]+\]:/m.test(text))
    .sort((a, b) => b.text.length - a.text.length);
  for (const { text, index } of candidates) {
    if (index === 0 && parts.length > 1) continue;
    if (/^## (?:when to use|procedure|verification|pitfalls)\s*$/im.test(text)) continue;
    const chunks = splitReference(text);
    if (!chunks.length || references.length + chunks.length > MAX_SKILL_REFERENCES) continue;
    let number = 1;
    const files = chunks.map((content) => {
      while (references.some((file) => file.path === "references/detail-" + number + ".md")) number++;
      return { path: "references/detail-" + number++ + ".md", content };
    });
    const heading = text.match(/^#{2,3} +[^\r\n]+/)?.[0] ?? "## Required instructions";
    const links = files.map(({ path }) => "[" + path + "](" + path + ")").join(", ");
    const link = heading + "\n\nRead these files in order before you continue.\n" + links + "\n\nApply all their rules.\n\n";
    if (link.length >= text.length) continue;
    references.push(...files);
    parts[index] = link;
    length -= text.length - link.length;
    if (length <= LONG_SKILL_CHARS) break;
  }
  if (references.length === originalCount) return { error: "No complete section can move safely. Split the skill manually." };
  return proposal(header + parts.join(""), references);
}

const words = (text: string) => text.normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}]+/gu)?.join(" ") ?? "";

function instructions(body: string): Map<string, string> {
  const rules = new Map<string, string>();
  for (const line of body.split(/\r?\n/)) {
    if (/^\s*#/.test(line)) continue;
    const rule = words(line.replace(/^\s*\d+[.)]\s*/, ""));
    if (!rule) continue;
    const negative = /\b(?:never|not|jangan|tidak)\b/.test(rule);
    const topic = rule.replace(/\b(?:always|must|never|do not|not|jangan|tidak|selalu|harus)\b/g, "").replace(/\d+/g, "#").trim().replace(/\s+/g, " ");
    if (topic) rules.set(topic, (negative ? "-" : "+") + (rule.match(/\d+/g) ?? []).join(","));
  }
  return rules;
}

export function relatedSkills(skills: Snapshot[]): Map<string, { names: Set<string>; conflict: boolean; duplicate: boolean }> {
  const profiles = skills.map((skill) => {
    const parsed = parseSkillMd(skill.skillMd);
    if ("error" in parsed) return null;
    const purpose = [...new Set(words(parsed.description).split(" "))].sort().join(" ");
    const body = [parsed.body, ...skill.references.map((file) => file.content)].join("\n");
    return { name: skill.name, purpose, body: words(body), rules: instructions(body) };
  });
  const result = new Map<string, { names: Set<string>; conflict: boolean; duplicate: boolean }>();
  for (let i = 0; i < profiles.length; i++) {
    const a = profiles[i];
    if (!a) continue;
    for (let j = 0; j < i; j++) {
      const b = profiles[j];
      if (!b || a.name === b.name) continue;
      const duplicate = Boolean(a.body && a.body === b.body);
      if (!duplicate && (!a.purpose || a.purpose !== b.purpose)) continue;
      let conflict = false;
      if (!duplicate) {
        for (const [key, value] of a.rules) {
          if (b.rules.has(key) && b.rules.get(key) !== value) {
            conflict = true;
            break;
          }
        }
      }
      for (const [name, other] of [[a.name, b.name], [b.name, a.name]] as const) {
        const item = result.get(name) ?? { names: new Set<string>(), conflict: false, duplicate: false };
        item.names.add(other);
        item.conflict ||= conflict;
        item.duplicate ||= !conflict;
        result.set(name, item);
      }
    }
  }
  return result;
}
