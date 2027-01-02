import { describe, expect, it } from "vitest";
import { codeAddress } from "./code-address";

describe("codeAddress", () => {
  it.each([
    "https://example.com",
    "HTTP://Example.com/a?b=c&d=[1]#e",
    "http://localhost:3000/app",
    "http://[::1]:8080/",
    "https://web.archive.org/web/2020/https://example.com/",
    "https://例え.jp/ページ",
  ])("reads %s as one address", (address) => {
    expect(codeAddress(address)).toBe(address);
    expect(codeAddress(` ${address} `)).toBe(address);
  });

  it.each([
    "curl https://example.com",
    "https://a.example https://b.example",
    "https://a.example,https://b.example",
    "https://a.example;http://b.example",
    "https://a.example/x，https://b.example/y",
    "https://a.example、https://b.example",
    "https://",
    "https://...",
    "https://*.example.com/*",
    "https://<your-domain>/hook",
    "https://api.example.com/{id}",
    "https://user:secret@example.com/repo.git",
    "https://token@example.com/",
    "https://:secret@example.com/",
    "https://example.com/\u202Egnp.exe",
    "ftp://example.com/a",
    "javascript:alert(1)",
    "file:///etc/hosts",
    "example.com",
    "/home/me/file.txt",
    "",
  ])("leaves %j as code", (text) => {
    expect(codeAddress(text)).toBeNull();
  });
});
