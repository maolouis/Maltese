import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import test from "node:test";

const root = new URL("../", import.meta.url);
const read = (path) => readFileSync(new URL(path, root), "utf8");
const adapterRs = read("src-tauri/src/video/adapter.rs");
const commentRs = read("src-tauri/src/video/comment.rs");

function extractRustRawString(source, name) {
  const re = new RegExp(`const ${name}:\\s*&str\\s*=\\s*r#"\\s*([\\s\\S]*?)\\s*"#;`);
  const match = source.match(re);
  assert.ok(match, `Missing ${name}`);
  return match[1];
}

const DOUYIN_EXTRACT = extractRustRawString(adapterRs, "DOUYIN_EXTRACT");
const DOUYIN_CANDIDATE_NUDGE = extractRustRawString(adapterRs, "DOUYIN_CANDIDATE_NUDGE");
const DOUYIN_COMMENT_TEMPLATE = extractRustRawString(commentRs, "DOUYIN_COMMENT_TEMPLATE");
const sessionRs = read("src-tauri/src/video/session.rs");
const COMMENT_SUBMIT_PROBE_JS = extractRustRawString(sessionRs, "COMMENT_SUBMIT_PROBE_JS");

test("DOUYIN_CANDIDATE_NUDGE scrolls inner feed container carrying cards instead of sidebar", () => {
  const sidebar = {
    clientHeight: 669,
    clientWidth: 160,
    scrollHeight: 1600,
    scrollTop: 0,
    scrollBy({ top }) { this.scrollTop += top; },
    _style: { overflowY: "scroll" },
  };
  const feedContainer = {
    clientHeight: 677,
    clientWidth: 1080,
    scrollHeight: 3065,
    scrollTop: 0,
    parentElement: null,
    scrollBy({ top }) { this.scrollTop += top; },
    _style: { overflowY: "auto" },
  };
  const card = {
    parentElement: feedContainer,
    getAttribute: () => "//www.douyin.com/video/7712460892672621989",
  };
  const context = {
    location: { hostname: "www.douyin.com", pathname: "/jingxuan" },
    innerHeight: 785,
    innerWidth: 1264,
    document: {
      hidden: false,
      body: {},
      documentElement: {},
      querySelectorAll: (sel) => {
        if (sel.includes('/video/')) return [card];
        if (sel.includes("div")) return [sidebar, feedContainer];
        return [];
      },
    },
    getComputedStyle: (el) => el._style || {},
    window: {
      scrollY: 0,
      scrollBy({ top }) { this.scrollY += top; },
    },
  };
  context.window.scrollBy = context.window.scrollBy.bind(context.window);
  const nudged = runInNewContext(DOUYIN_CANDIDATE_NUDGE, context);
  assert.equal(nudged, true);
  assert.equal(sidebar.scrollTop, 0, "must not scroll left sidebar");
  assert.ok(feedContainer.scrollTop >= 240, `expected feedContainer.scrollTop >= 240, got ${feedContainer.scrollTop}`);
  assert.equal(context.window.scrollY, 0);
});

test("DOUYIN_EXTRACT parses author, likeCount, collectCount, and ignores UI button png cover", () => {
  const mkNode = ({
    tag = "DIV",
    textContent = "",
    rect = { width: 100, height: 30 },
    style = { display: "block", visibility: "visible" },
    src = "",
    content = "",
    naturalWidth = 0,
    naturalHeight = 0,
    complete = true,
    closestFn = () => null,
  } = {}) => ({
    tagName: tag,
    textContent,
    src,
    currentSrc: src,
    content,
    naturalWidth,
    naturalHeight,
    complete,
    getAttribute: (name) => (name === "src" ? src : name === "content" ? content : ""),
    getBoundingClientRect: () => rect,
    closest: closestFn,
    _style: style,
  });

  const uiBtnImg = mkNode({
    tag: "IMG",
    src: "https://lf-douyin-pc-web.douyinstatic.com/obj/douyin-pc-web/ies/douyin_web/media/jxWeakBtnBg.b27e25d68aab9de7.png",
    naturalWidth: 274,
    naturalHeight: 90,
  });
  const tinyEmblem = mkNode({
    tag: "IMG",
    src: "https://p-pc-weboff.byteimg.com/tos-cn-i-9r5gewecjs/emblem-new.png",
    naturalWidth: 62,
    naturalHeight: 67,
  });
  const realCoverImg = mkNode({
    tag: "IMG",
    src: "https://p3-pc-sign.douyinpic.com/tos-cn-p-0015/cover~tplv-dy-360p.jpeg",
    naturalWidth: 360,
    naturalHeight: 640,
  });
  const coverMeta = mkNode({
    tag: "META",
    content: "https://p3-pc-sign.douyinpic.com/image-cut-tos-priv/53ba55ea0d1ca018542d99240ce9bbef.jpeg",
  });
  const descMeta = mkNode({
    tag: "META",
    content: "就让小狗演这些！ - 小白爱吃梅花肉于20261126发布在抖音，已经收获了38.2万个喜欢",
  });
  const authorLink = mkNode({ tag: "A", textContent: "小白爱吃梅花肉", rect: { width: 124, height: 28 } });
  const diggEl = mkNode({ textContent: "1041", rect: { width: 0, height: 0 } });
  const collectEl = mkNode({ textContent: "103", rect: { width: 0, height: 0 } });

  const selectorMap = {
    'meta[property="lark:url:video_cover_image_url"], meta[name="lark:url:video_cover_image_url"]': coverMeta,
    'meta[property="description"], meta[name="description"]': descMeta,
    '[data-e2e="video-player-digg"]': diggEl,
    '[data-e2e="video-player-collect"]': collectEl,
  };

  const context = {
    location: { pathname: "/video/7712460892672621989", href: "https://www.douyin.com/video/7712460892672621989" },
    document: {
      title: "就让小狗演这些！ - 抖音",
      visibilityState: "visible",
      body: { innerText: "" },
      querySelector: (sel) => {
        if (sel === "video") return { duration: 24, currentTime: 4, paused: false, ended: false, poster: "" };
        return selectorMap[sel] || null;
      },
      querySelectorAll: (sel) => {
        if (sel.includes('[data-e2e="user-info"]')) return [authorLink];
        if (sel.includes("img[src]")) return [uiBtnImg, tinyEmblem, realCoverImg];
        return [];
      },
    },
    getComputedStyle: (el) => el._style || { display: "block", visibility: "visible" },
  };

  const result = runInNewContext(DOUYIN_EXTRACT, context);
  assert.equal(result.itemId, "7712460892672621989");
  assert.equal(result.author, "小白爱吃梅花肉");
  assert.equal(result.likeCount, 1041);
  assert.equal(result.collectCount, 103);
  assert.equal(result.coverUrl, coverMeta.content);
  assert.equal(result.imageUrls.length, 1);
  assert.equal(result.imageUrls[0], realCoverImg.src);
});

test("DOUYIN_COMMENT_TEMPLATE clicks placeholder first and handles both direct editor and Draft.js handoff", async () => {
  function runScript(script, context) {
    return runInNewContext(script, {
      ...context,
      setTimeout,
      clearTimeout,
      Event: class { constructor(t, o) { this.type = t; Object.assign(this, o); } },
      InputEvent: class { constructor(t, o) { this.type = t; Object.assign(this, o); } },
      MouseEvent: class { constructor(t, o) { this.type = t; Object.assign(this, o); } },
      PointerEvent: class { constructor(t, o) { this.type = t; Object.assign(this, o); } },
    });
  }

  // Case 1: Placeholder mounts a standard contenteditable + active send icon -> sends and clears
  let mounted1 = false;
  let clickedSend1 = false;
  const editor1 = {
    tagName: "DIV",
    className: "comment-input",
    classList: { contains: () => false },
    textContent: "",
    innerText: "",
    focus() {},
    closest: () => null,
    dispatchEvent() {},
    getBoundingClientRect: () => ({ left: 200, top: 400, width: 400, height: 30 }),
  };
  const sendIcon1 = {
    tagName: "SPAN",
    className: "wchsYBpK jfGCpJo0",
    textContent: "",
    getAttribute: () => "",
    scrollIntoView() {},
    dispatchEvent() {},
    click() {
      clickedSend1 = true;
      editor1.textContent = "";
      editor1.innerText = "";
    },
    getBoundingClientRect: () => ({ left: 900, top: 402, width: 36, height: 36 }),
  };
  const ph1 = {
    tagName: "DIV",
    className: "comment-input-inner-container",
    textContent: "留下你的精彩评论吧",
    scrollIntoView() {},
    dispatchEvent() {},
    click() { mounted1 = true; },
    getBoundingClientRect: () => ({ left: 200, top: 730, width: 700, height: 46 }),
  };
  const script1 = DOUYIN_COMMENT_TEMPLATE.replace("__TEXT__", JSON.stringify("小狗看得很认真呀～"));
  const res1 = JSON.parse(await runScript(script1, {
    getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1" }),
    document: {
      body: { innerText: "" },
      execCommand: () => false,
      querySelector: (sel) => (sel === ".commentInput-right-ct" ? { querySelector: () => sendIcon1, querySelectorAll: () => [sendIcon1] } : null),
      querySelectorAll: (sel) => {
        if (sel.includes(".comment-input-inner-container") && sel.includes("comment-input-container")) return [ph1];
        if (sel.includes("comment-input") && mounted1) return [editor1];
        return [];
      },
    },
  }));
  assert.equal(mounted1, true);
  assert.equal(clickedSend1, true);
  assert.equal(res1.ok, true);
  assert.equal(res1.reason, "sent");
  assert.equal(res1.detail.editorCleared, true);

  // Case 2: Placeholder mounts Draft.js (.public-DraftEditor-content) -> returns needs-trusted-input without corrupting DOM
  let mounted2 = false;
  const draftEditor = {
    tagName: "DIV",
    className: "notranslate public-DraftEditor-content",
    classList: { contains: (cls) => cls === "public-DraftEditor-content" },
    textContent: "",
    innerText: "",
    closest: () => null,
    getBoundingClientRect: () => ({ left: 228, top: 409, width: 625, height: 22 }),
  };
  const ph2 = {
    tagName: "DIV",
    className: "comment-input-inner-container",
    textContent: "留下你的精彩评论吧",
    scrollIntoView() {},
    dispatchEvent() {},
    click() { mounted2 = true; },
    getBoundingClientRect: () => ({ left: 214, top: 400, width: 736, height: 46 }),
  };
  const res2 = JSON.parse(await runScript(script1, {
    getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1" }),
    document: {
      body: { innerText: "" },
      querySelector: () => null,
      querySelectorAll: (sel) => {
        if (sel.includes(".comment-input-inner-container") && sel.includes("comment-input-container")) return [ph2];
        if (sel.includes("public-DraftEditor-content") && mounted2) return [draftEditor];
        return [];
      },
    },
  }));
  assert.equal(mounted2, true);
  assert.equal(res2.ok, false);
  assert.equal(res2.reason, "needs-trusted-input");
  assert.equal(draftEditor.textContent, "", "Draft.js DOM must not be mutated");
  assert.ok(res2.detail.editorPoint.x > 0 && res2.detail.placeholderPoint.x > 0);
});

test("COMMENT_SUBMIT_PROBE_JS collects all visible [data-e2e=comment-item] items including index 6", () => {
  const mkItem = (text, { width = 790, height = 100, inInput = false, display = "block" } = {}) => ({
    innerText: text,
    textContent: text,
    getBoundingClientRect: () => ({ width, height }),
    closest: (sel) => (inInput && sel.includes("comment-input-container") ? {} : null),
    _style: { display, visibility: "visible" },
  });
  const items = [
    mkItem("CT.Ryan 21小时前"),
    mkItem("尘 厉害的"),
    mkItem("古雨 怎么解决"),
    mkItem("路人甲 收藏了"),
    mkItem("路人乙 学到了"),
    mkItem("路人丙 打卡"),
    mkItem("一只小鸡毛\n我趴在脚边看到现在，其实好多都没看懂，但尾巴一直摇～感觉好厉害呀！"),
    mkItem("隐藏占位", { width: 0, height: 0 }),
    mkItem("输入框草稿误匹配", { inInput: true }),
  ];
  const probeOut = runInNewContext(COMMENT_SUBMIT_PROBE_JS, {
    getComputedStyle: (el) => el._style || { display: "block", visibility: "visible" },
    document: {
      innerText: "",
      querySelectorAll: (sel) => {
        if (sel.includes("comment-item")) return items;
        return [];
      },
    },
  });
  assert.equal(probeOut.totalItems, 7);
  assert.equal(probeOut.replyCount, 7);
  assert.equal(probeOut.replyItems.length, 7);
  assert.equal(probeOut.replyItems[6].index, 6);
  assert.match(probeOut.replyItems[6].text, /一只小鸡毛/);
  assert.match(probeOut.replyItems[6].text, /我趴在脚边看到现在/);
  assert.equal(probeOut.editorFound, false);
  assert.equal("bodyText" in probeOut, false);
});

test("DOUYIN_COMMENT_TEMPLATE preserves existing draft and ignores out-of-scope buttons", async () => {
  function runScript(script, context) {
    return runInNewContext(script, {
      ...context,
      setTimeout,
      clearTimeout,
      Event: class { constructor(t, o) { this.type = t; Object.assign(this, o); } },
      InputEvent: class { constructor(t, o) { this.type = t; Object.assign(this, o); } },
      MouseEvent: class { constructor(t, o) { this.type = t; Object.assign(this, o); } },
      PointerEvent: class { constructor(t, o) { this.type = t; Object.assign(this, o); } },
    });
  }
  const script = DOUYIN_COMMENT_TEMPLATE.replace("__TEXT__", JSON.stringify("这是要发的新评论"));

  // Case A: Existing user draft inside editor -> refuse overwrite with draft-present
  const draftNode = {
    tagName: "TEXTAREA",
    value: "用户尚未发送的草稿",
    textContent: "用户尚未发送的草稿",
    innerText: "用户尚未发送的草稿",
    closest: () => null,
    getBoundingClientRect: () => ({ left: 100, top: 400, width: 500, height: 40 }),
  };
  const draftRes = JSON.parse(await runScript(script, {
    getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1" }),
    document: {
      body: { innerText: "" },
      querySelector: () => null,
      querySelectorAll: (sel) => (sel.includes("comment-input") ? [draftNode] : []),
    },
  }));
  assert.equal(draftRes.ok, false);
  assert.equal(draftRes.reason, "draft-present");
  assert.equal(draftNode.value, "用户尚未发送的草稿");

  // Case B: Editor inside container without submit button must NOT click unrelated page buttons
  let unrelatedClicked = false;
  const editorB = {
    tagName: "TEXTAREA",
    value: "",
    textContent: "",
    innerText: "",
    focus() {},
    click() {},
    dispatchEvent() {},
    closest: (sel) => (sel.includes("comment-input-inner-container") ? containerB : null),
    parentElement: null,
    getBoundingClientRect: () => ({ left: 100, top: 400, width: 500, height: 40 }),
  };
  const containerB = {
    querySelector: () => null,
    querySelectorAll: () => [],
  };
  editorB.parentElement = containerB;
  const unrelatedBtn = {
    tagName: "BUTTON",
    textContent: "发送",
    disabled: false,
    getAttribute: () => null,
    click() { unrelatedClicked = true; },
    getBoundingClientRect: () => ({ left: 10, top: 10, width: 60, height: 30 }),
  };
  const scopeRes = JSON.parse(await runScript(script, {
    getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1" }),
    document: {
      body: { innerText: "" },
      querySelector: () => null,
      querySelectorAll: (sel) => {
        if (sel.includes("comment-input")) return [editorB];
        if (sel.includes("button")) return [unrelatedBtn];
        return [];
      },
    },
  }));
  assert.equal(unrelatedClicked, false, "must never click buttons outside editor container");
  assert.equal(scopeRes.ok, false);
  assert.equal(scopeRes.reason, "no-button");
});
