import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import test from "node:test";

const root = new URL("../", import.meta.url);
const read = (path) => readFileSync(new URL(path, root), "utf8");
const probe = read("src-tauri/src/video/login_probe.js");

test("all platform probes refuse to read guest data and prioritize risk", () => {
  for (const [platform, host] of [["bilibili", "www.bilibili.com"], ["douyin", "www.douyin.com"], ["xiaohongshu", "www.xiaohongshu.com"]]) {
    let reads = 0;
    const context = { performance: { timeOrigin: 1 }, location: { protocol: "https:", hostname: host, pathname: "/", search: "" }, document: { readyState: "complete", body: { innerText: "" }, querySelectorAll: () => [] }, window: {} };
    const fn = runInNewContext(`(${probe})`, context);
    const result = fn(platform, () => { reads++; return "private"; });
    assert.equal(result.loggedIn, false);
    assert.equal(reads, 0);
    context.document.body.innerText = "访问频繁";
    assert.equal(fn(platform, () => { reads++; }).riskBanner, true);
    assert.equal(reads, 0);
  }
});

test("each platform reads only after a positive account signal", () => {
  const fixtures = [
    ["bilibili", "www.bilibili.com", { loginInfo: { isLogin: true } }],
    ["douyin", "www.douyin.com", { user: { isLogin: true } }],
    ["xiaohongshu", "www.xiaohongshu.com", { user: { isLogin: true, userInfo: { userId: "abc123" } } }],
  ];
  for (const [platform, hostname, state] of fixtures) {
    const context = { performance: { timeOrigin: 1 }, location: { protocol: "https:", hostname, pathname: "/", search: "" }, document: { readyState: "complete", body: { innerText: "" }, querySelectorAll: () => [] }, window: { __INITIAL_STATE__: state } };
    const result = runInNewContext(`(${probe})`, context)(platform, () => 42);
    assert.equal(result.loggedIn, true);
    assert.equal(result.value, 42);
    context.document.body.innerText = "请先登录";
    assert.equal(runInNewContext(`(${probe})`, context)(platform, () => 42).loggedIn, false);
  }
});

test("loading document never reads candidates and visible delayed risk takes precedence", () => {
  let reads = 0;
  const context = { performance: { timeOrigin: 1 }, location: { protocol: "https:", hostname: "www.douyin.com", href: "https://www.douyin.com/", pathname: "/", search: "" }, document: { readyState: "loading", body: { innerText: "" }, querySelectorAll: () => [] }, window: { __INITIAL_STATE__: { user: { isLogin: true } } } };
  const fn = runInNewContext(`(${probe})`, context);
  assert.equal(fn("douyin", () => { reads++; }).readyState, "loading");
  assert.equal(reads, 0);
  context.document.readyState = "complete";
  context.document.body.innerText = "请完成验证";
  assert.equal(fn("douyin", () => { reads++; }).riskBanner, true);
  assert.equal(reads, 0);
});

test("video panel makes login mandatory and offers a dedicated browser", () => {
  const panel = read("src/plugins/video/VideoAutomationPlugin.tsx");
  assert.doesNotMatch(panel, /临时观看/);
  assert.match(panel, /登录要求：需账号登录/);
  assert.match(panel, /登录、验证码与风控需人工处理/);
  assert.match(panel, /打开专用浏览器登录/);
});
