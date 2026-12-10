import { describe, expect, it } from "vitest";

import { redact } from "./redact";

const INSTALL = "install-id-for-tests-0001";
const run = (text: string) => redact(text, { installId: INSTALL });

describe("AC-04 redact", () => {
  it("masks email addresses", () => {
    expect(run("write to alice.smith+tag@example.co.uk now")).toBe("write to «email» now");
  });

  it("masks home paths and the user name elsewhere", () => {
    const out = run("open /home/alice/app/main.ts and C:\\Users\\alice\\app\\main.ts, ask alice");
    expect(out).toBe("open ~/app/main.ts and ~\\app\\main.ts, ask «user»");
    expect(run("/Users/bobby/x /var/home/carol/y C:/Users/dave1/z")).toBe("~/x ~/y ~/z");
    expect(run("\"C:\\\\Users\\\\erin\\\\a\" by erin")).toBe("\"~\\\\a\" by «user»");
  });

  it("keeps shared profile folders as names that are not collected", () => {
    expect(run("C:\\Users\\Public\\x and Public docs")).toBe("~\\x and Public docs");
  });

  it("masks token shapes", () => {
    const out = run(
      [
        "ghp_abcdefghijklmnopqrstuvwxyz0123456789",
        "github_pat_abcdefghijklmnopqrstuvwxyz",
        "sk-ant-api03-abcdefghijklmnopqrstuv",
        "xoxb-1234567890-abcdef",
        "AKIAABCDEFGHIJKLMNOP",
        "AIzaSyA1234567890abcdefghijklmnopqrstuv",
        "ya29.a0AfH6SMBabcdefghij",
        "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmnop",
        "Zm9vYmFyQmF6MTIzNDU2Nzg5MEFiQ2RFZkdoSWpLbE1uT3A",
      ].join("\n"),
    );
    expect(out).toBe(Array(9).fill("«redacted token»").join("\n"));
  });

  it("keeps a plain hex run such as a git SHA", () => {
    const sha = "0123456789abcdef0123456789abcdef01234567";
    expect(run(`commit ${sha}`)).toBe(`commit ${sha}`);
  });

  it("masks header values, bearer tokens and key=value secrets", () => {
    expect(run("Authorization: Bearer abcdefgh12345678")).toBe("Authorization: «redacted»");
    expect(run("cookie: sid=abc; theme=dark")).toBe("cookie: «redacted»");
    expect(run("curl -H x Bearer abcdefgh12345678")).toBe("curl -H x Bearer «redacted»");
    expect(run("password=hunter2hunter2 next")).toBe("password=«redacted» next");
    expect(run('{"api_key": "abcdef123456"}')).toBe('{"api_key": "«redacted»"}');
    expect(run("client_secret: abcdefgh")).toBe("client_secret: «redacted»");
    expect(run("password=abc")).toBe("password=abc");
  });

  it("drops credentials and queries from URLs", () => {
    expect(run("see https://bob:pw123456@example.com/path/a?token=abc&x=1#frag now")).toBe(
      "see https://«redacted»@example.com/path/a?«redacted» now",
    );
    expect(run("https://example.com/docs#intro")).toBe("https://example.com/docs?«redacted»");
    expect(run("https://example.com/docs")).toBe("https://example.com/docs");
  });

  it("drops credentials and queries from URLs of every scheme", () => {
    expect(run("DATABASE_URL=postgres://seira_app:S3cr3tP4ss@10.213.7.3:5432/prod")).toBe(
      "DATABASE_URL=postgres://«redacted»@«private address»:5432/prod",
    );
    expect(run("REDIS_URL=redis://:S3cr3tP4ss@10.213.7.3:6379/0")).toBe("REDIS_URL=redis://«redacted»@«private address»:6379/0");
    expect(run("mongodb+srv://admin:S3cr3tP4ss@db.example.com/app?authSource=admin")).toBe(
      "mongodb+srv://«redacted»@db.example.com/app?«redacted»",
    );
    expect(run("HTTPS://bob:pw123456@example.com/a")).toBe("HTTPS://«redacted»@example.com/a");
    expect(run("ftp://files.example.com/pub/a.txt")).toBe("ftp://files.example.com/pub/a.txt");
    expect(run("x_https://u:pw123456@h/p?t=1")).toBe("x_https://«redacted»@h/p?«redacted»");
    expect(run("1https://u:pw123456@h/p")).toBe("1https://«redacted»@h/p");
    expect(run(`${"a.".repeat(40)}postgres://u:pw123456@h/p`)).toBe(`${"a.".repeat(40)}postgres://«redacted»@h/p`);
    expect(run("1-postgres://u:pw123456@h/p")).toBe("1-postgres://«redacted»@h/p");
    expect(run("0.redis://:p@ss123456@h")).toBe("0.redis://«redacted»@h");
    expect(run("http://example.com/a@b")).toBe("http://example.com/a@b");
  });

  it("masks the value of a name that ends in key", () => {
    expect(run("AZURE_OPENAI_KEY=Kq7Lm2Rt9Xv4Bz8Nw3Cy6Fp1Jd5Hs0Gb")).toBe("AZURE_OPENAI_KEY=«redacted»");
    expect(run("GEMINI_KEY=00000000abcdef0000000000abcdef00")).toBe("GEMINI_KEY=«redacted»");
    expect(run('{"deepseek_key": "abcdef123456"}')).toBe('{"deepseek_key": "«redacted»"}');
    expect(run("xai-key: abcdefgh next")).toBe("xai-key: «redacted» next");
    expect(run("service.keys='abcdefgh'")).toBe("service.keys='«redacted»'");
  });

  it("masks a password that holds &, comma or semicolon, and the value of a name that ends in pass", () => {
    expect(run("DB_PASSWORD=Qx&7vLp2#Rt next")).toBe("DB_PASSWORD=«redacted» next");
    expect(run("password: a,b;c&d!e1")).toBe("password: «redacted»");
    expect(run("SMTP_PASS=DummyPass9x")).toBe("SMTP_PASS=«redacted»");
    expect(run('{"smtp.pass": "Qx&7vLp2"}')).toBe('{"smtp.pass": "«redacted»"}');
    expect(run("auth: { user: 'bob', pass: 'hunter2hunter2' }")).toBe("auth: { user: 'bob', pass: '«redacted»' }");
  });

  it("keeps names that only contain pass", () => {
    const text = "bypass=enabled compass: northwest passed: 120/120 passport=AB1234567 pass=abc12";
    expect(run(text)).toBe(text);
  });

  it("keeps names that only contain key", () => {
    const text = "monkey=bananas hotkey=ctrl+k a_keyboard=qwertyuiop keyboard_layout=us cache_key=abc12";
    expect(run(text)).toBe(text);
  });

  it("does not mask a masked value again", () => {
    const once = run("AZURE_OPENAI_KEY=Kq7Lm2Rt9Xv4Bz8Nw3Cy6Fp1Jd5Hs0Gb postgres://u:pw123456@db/x");
    expect(once).toBe("AZURE_OPENAI_KEY=«redacted» postgres://«redacted»@db/x");
    expect(run(once)).toBe(once);
  });

  it("masks private key blocks", () => {
    const out = run("before\n-----BEGIN RSA PRIVATE KEY-----\nMIIEvQIBADAN\nabc\n-----END RSA PRIVATE KEY-----\nafter");
    expect(out).toBe("before\n«redacted private key»\nafter");
  });

  it("masks the install id", () => {
    expect(run(`id ${INSTALL} and ${INSTALL}`)).toBe("id «install» and «install»");
  });

  it.each(["+62 812-3456-7890", "0812 3456 7890", "081234567890", "(555) 123-4567", "+1 415 555 0100"])(
    "masks the phone number %s",
    (phone) => {
      expect(run(`call ${phone} now`)).toBe("call «phone» now");
      expect(run(`call ${phone}, then`)).toBe("call «phone», then");
      expect(run(`call ${phone}.`)).toBe("call «phone».");
    },
  );

  it("keeps dates, times, versions, addresses and plain numbers", () => {
    const text = "2026-11-19T10:00:00.000Z 1763520000000 v0.1.172 198.51.100.7 port 18799 pid 123456 12:5 1.2.3.4567890";
    expect(run(text)).toBe(text);
    expect(run("at 2026-11-19 10:00:00")).toBe("at 2026-11-19 10:00:00");
  });
});

describe("private network addresses", () => {
  it.each(["10.77.130.9", "172.16.77.9", "172.31.255.1", "192.168.213.7", [100, 101, 4, 9].join("."), "169.254.213.7", "127.0.0.1"])(
    "masks the IPv4 address %s",
    (address) => {
      expect(run(`connect to ${address}:8080, then ${address}.`)).toBe("connect to «private address»:8080, then «private address».");
    },
  );

  it.each(["172.15.0.1", "172.32.0.1", "100.63.0.1", "100.128.0.1", "192.167.1.1", "169.253.1.1", "192.0.2.10", "198.51.100.7", "203.0.113.9", "256.1.1.1", "10.213.7.1.5"])(
    "keeps the address %s",
    (address) => {
      expect(run(`host ${address} up`)).toBe(`host ${address} up`);
    },
  );

  it.each(["fd12:3456:789a::1", "fc00::1", "fe80::1ff:fe23:4567:890a", "fe80::1%eth0", "FD00:1:2:3:4:5:6:7"])("masks the IPv6 address %s", (address) => {
    expect(run(`peer ${address} lost`)).toBe("peer «private address» lost");
    expect(run(`peer [${address}]:443`)).toBe("peer [«private address»]:443");
  });

  it("keeps public IPv6 addresses and plain words", () => {
    const text = "peer 2001:db8::1 fed:beef and fade::";
    expect(run(text)).toBe(text);
  });
});

describe("redact speed", () => {
  const texts: Array<[string, string]> = [
    ["dots", "a.".repeat(100_000)],
    ["JWT starts", "eyJ".repeat(66_000)],
    ["token starts", "sk-".repeat(66_000)],
    ["key block starts", "-----BEGIN PRIVATE KEY-----".repeat(7000)],
    ["at signs", "a@".repeat(100_000)],
    ["key words", "token ".repeat(33_000)],
    ["key names", "a_key ".repeat(33_000)],
    ["key assignments", "ab.key=".repeat(28_000)],
    ["dashes", "x-".repeat(100_000)],
    ["schemes", "a://".repeat(50_000)],
    ["scheme letters", `${"a.".repeat(99_999)}a:`],
    ["userinfo starts", "://a:".repeat(40_000)],
    ["pass names", "a_pass ".repeat(28_000)],
    ["pass assignments", "a_pass=".repeat(28_000)],
    ["address starts", "10.1.1.".repeat(28_000)],
    ["IPv6 starts", "fd00:".repeat(40_000)],
    ["IPv6 colons", `fd00${":0".repeat(66_000)}`],
    ["password values of ampersands", `password=${"&".repeat(199_990)}`],
  ];
  it.each(texts)("redacts 200,000 characters of %s in under 500 ms", (_name, text) => {
    const start = performance.now();
    run(text);
    expect(performance.now() - start).toBeLessThan(500);
  });
});
