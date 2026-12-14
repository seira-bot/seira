import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const API = "https://api.github.com";
const AVATAR_HOST = "avatars.githubusercontent.com";
export const BASE_COMMIT = "c175749a8becc545bf29f4ec40c8fd1eeab8cf41";
export const BRANCH = "assets/contributors";
export const FILES = ["people.svg", "bots-light.svg", "bots-dark.svg"];
const COMMIT_MESSAGE = "Update the contributor pictures";

const MAX_PEOPLE = 100;
const PERSON_SIZE = 64;
const PERSON_GAP = 10;
const PEOPLE_PER_ROW = 12;
const BOT_SIZE = 56;
const BOT_CELL = 72;
const BOT_GAP = 12;
const BOT_PER_ROW = 8;
const BOT_LABEL_OFFSET = 21;
const BOT_ROW_HEIGHT = BOT_SIZE + BOT_LABEL_OFFSET + 5;
const RING = `stroke="#808080" stroke-opacity="0.35"`;
const FONT = "-apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif";

export function xmlEscape(text) {
  return String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}

export function botDisplayName(login) {
  const bare = String(login).replace(/\[bot\]$/, "").replace(/^seira-/, "");
  const spaced = bare.replace(/([A-Za-z])(\d)/g, "$1-$2");
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

function byCountThenLogin(a, b) {
  return b.count - a.count || a.login.toLowerCase().localeCompare(b.login.toLowerCase());
}

export function tally(commits) {
  const accounts = new Map();
  for (const commit of commits) {
    const author = commit.author;
    if (!author || !author.login) continue;
    const found = accounts.get(author.login);
    if (found) found.count += 1;
    else accounts.set(author.login, { login: author.login, type: author.type, avatarUrl: author.avatar_url, count: 1 });
  }
  const all = [...accounts.values()];
  return {
    people: all.filter((each) => each.type === "User").sort(byCountThenLogin).slice(0, MAX_PEOPLE),
    bots: all.filter((each) => each.type === "Bot" && each.login.startsWith("seira-")).sort(byCountThenLogin),
  };
}

function frame(width, height, label, body) {
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="${xmlEscape(label)}">\n` +
    `${body}</svg>\n`
  );
}

function avatar(entry, index, x, y, size, title) {
  const half = size / 2;
  return (
    `<g><title>${xmlEscape(title)}</title>` +
    `<clipPath id="c${index}"><circle cx="${x + half}" cy="${y + half}" r="${half}"/></clipPath>` +
    `<image x="${x}" y="${y}" width="${size}" height="${size}" clip-path="url(#c${index})" xlink:href="${entry.dataUri}"/>` +
    `<circle cx="${x + half}" cy="${y + half}" r="${half - 0.5}" fill="none" ${RING} stroke-width="1"/></g>\n`
  );
}

export function buildPeopleSvg(people) {
  const columns = Math.max(1, Math.min(people.length, PEOPLE_PER_ROW));
  const rows = Math.max(1, Math.ceil(people.length / PEOPLE_PER_ROW));
  const width = columns * PERSON_SIZE + (columns - 1) * PERSON_GAP;
  const height = rows * PERSON_SIZE + (rows - 1) * PERSON_GAP;
  let body = "";
  people.forEach((person, index) => {
    const x = (index % PEOPLE_PER_ROW) * (PERSON_SIZE + PERSON_GAP);
    const y = Math.floor(index / PEOPLE_PER_ROW) * (PERSON_SIZE + PERSON_GAP);
    body += avatar(person, index, x, y, PERSON_SIZE, person.login);
  });
  return frame(width, height, "Avatars of the people who contribute to Seira", body);
}

export function buildBotsSvg(bots, theme) {
  const fill = theme === "dark" ? "#f0f6fc" : "#1f2328";
  const columns = Math.max(1, Math.min(bots.length, BOT_PER_ROW));
  const rows = Math.max(1, Math.ceil(bots.length / BOT_PER_ROW));
  const width = columns * BOT_CELL + (columns - 1) * BOT_GAP;
  const height = rows * BOT_ROW_HEIGHT + (rows - 1) * BOT_GAP;
  let body = "";
  bots.forEach((bot, index) => {
    const cellX = (index % BOT_PER_ROW) * (BOT_CELL + BOT_GAP);
    const y = Math.floor(index / BOT_PER_ROW) * (BOT_ROW_HEIGHT + BOT_GAP);
    const name = botDisplayName(bot.login);
    body += avatar(bot, index, cellX + (BOT_CELL - BOT_SIZE) / 2, y, BOT_SIZE, bot.login);
    body += `<text x="${cellX + BOT_CELL / 2}" y="${y + BOT_SIZE + BOT_LABEL_OFFSET - 8}" text-anchor="middle" font-family="${FONT}" font-size="13" fill="${fill}">${xmlEscape(name)}</text>\n`;
  });
  return frame(width, height, "Avatars and names of the Seira bots that contribute code", body);
}

export function createApi({ token, repository, fetch: fetchImpl = globalThis.fetch }) {
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "seira-contributors",
  };

  async function call(method, path, body) {
    const response = await fetchImpl(`${API}${path}`, {
      method,
      headers: body === undefined ? headers : { ...headers, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!response.ok) {
      const error = new Error(`GitHub API ${method} ${path} failed with HTTP ${response.status}`);
      error.status = response.status;
      throw error;
    }
    return response.json();
  }

  return { repository, rest: call, fetch: fetchImpl };
}

export async function readCommits(api) {
  const ref = await api.rest("GET", `/repos/${api.repository}/git/ref/heads/main`);
  const sha = ref?.object?.sha;
  if (typeof sha !== "string" || !/^[0-9a-f]{40}$/.test(sha)) throw new Error("Cannot identify the main commit.");
  const path = (page) => `/repos/${api.repository}/compare/${BASE_COMMIT}...${sha}?per_page=100&page=${page}`;
  const first = await api.rest("GET", path(1));
  const total = first.total_commits;
  const commits = [...first.commits];
  for (let page = 2; commits.length < total; page += 1) {
    const next = await api.rest("GET", path(page));
    if (next.commits.length === 0) break;
    commits.push(...next.commits);
  }
  if (commits.length !== total) throw new Error(`Read ${commits.length} commits, but GitHub reports ${total}.`);
  return commits;
}

// An SVG shown through <img> cannot load a file, so each avatar travels inside the picture.
export async function downloadAvatar(api, entry) {
  const url = new URL(entry.avatarUrl ?? "");
  if (url.protocol !== "https:" || url.hostname !== AVATAR_HOST) throw new Error(`Avatar for ${entry.login} is not on ${AVATAR_HOST}.`);
  url.searchParams.set("s", "128");
  const response = await api.fetch(url.href);
  if (!response.ok) throw new Error(`Avatar download for ${entry.login} failed with HTTP ${response.status}`);
  const type = response.headers.get("content-type") ?? "";
  if (!type.startsWith("image/")) throw new Error(`Avatar for ${entry.login} is not an image (${type || "no content type"}).`);
  const bytes = Buffer.from(await response.arrayBuffer());
  return { ...entry, dataUri: `data:${type};base64,${bytes.toString("base64")}` };
}

export async function buildPictures(api) {
  const { people, bots } = tally(await readCommits(api));
  const withAvatars = (list) => Promise.all(list.map((entry) => downloadAvatar(api, entry)));
  const [shownPeople, shownBots] = [await withAvatars(people), await withAvatars(bots)];
  return {
    "people.svg": buildPeopleSvg(shownPeople),
    "bots-light.svg": buildBotsSvg(shownBots, "light"),
    "bots-dark.svg": buildBotsSvg(shownBots, "dark"),
  };
}

export async function publish(api, pictures, log = () => {}) {
  const { repository } = api;
  let current = null;
  try {
    current = await api.rest("GET", `/repos/${repository}/git/ref/heads/${BRANCH}`);
  } catch (error) {
    if (error.status !== 404) throw error;
  }
  let currentTree = null;
  if (current) {
    currentTree = (await api.rest("GET", `/repos/${repository}/git/commits/${current.object.sha}`)).tree.sha;
  }
  const entries = [];
  for (const name of FILES) {
    const blob = await api.rest("POST", `/repos/${repository}/git/blobs`, {
      content: Buffer.from(pictures[name], "utf8").toString("base64"),
      encoding: "base64",
    });
    entries.push({ path: name, mode: "100644", type: "blob", sha: blob.sha });
  }
  const tree = await api.rest("POST", `/repos/${repository}/git/trees`, { tree: entries });
  if (tree.sha === currentTree) {
    log("The contributor pictures are up to date.");
    return false;
  }
  const commit = await api.rest("POST", `/repos/${repository}/git/commits`, { message: COMMIT_MESSAGE, tree: tree.sha, parents: [] });
  if (current) await api.rest("PATCH", `/repos/${repository}/git/refs/heads/${BRANCH}`, { sha: commit.sha, force: true });
  else await api.rest("POST", `/repos/${repository}/git/refs`, { ref: `refs/heads/${BRANCH}`, sha: commit.sha });
  log(`Published the contributor pictures to ${BRANCH}.`);
  return true;
}

export async function main(env = process.env, argv = process.argv.slice(2), fetchImpl = globalThis.fetch) {
  try {
    for (const key of ["GH_TOKEN", "GITHUB_REPOSITORY"]) {
      if (!env[key]) throw new Error(`Missing environment variable ${key}.`);
    }
    const outIndex = argv.indexOf("--out");
    if (outIndex !== -1 && !argv[outIndex + 1]) throw new Error("The --out flag needs a folder.");
    const api = createApi({ token: env.GH_TOKEN, repository: env.GITHUB_REPOSITORY, fetch: fetchImpl });
    const pictures = await buildPictures(api);
    if (outIndex !== -1) {
      const folder = argv[outIndex + 1];
      mkdirSync(folder, { recursive: true });
      for (const name of FILES) writeFileSync(join(folder, name), pictures[name]);
      console.log(`Wrote ${FILES.length} pictures to ${folder}.`);
    } else {
      await publish(api, pictures, (line) => console.log(line));
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
