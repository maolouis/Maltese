//! 平台适配器：页面脚本与页面分类是唯一与页面结构耦合的地方。
//!
//! 脚本只读固定字段白名单，返回体积控制在 4 KB 以内。

use super::extract::{PageFacts, PageKind};
use super::model::Platform;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum InteractAction {
    Like,
    Favorite,
}

pub trait PlatformAdapter: Send + Sync {
    fn id(&self) -> Platform;
    fn feed_url(&self) -> &'static str;
    fn extract_script(&self) -> &'static str;
    /// 批量抓候选视频链接（不再用点击/滚动翻页）。
    fn candidate_script(&self) -> &'static str;
    /// Performs at most one bounded virtual-list nudge; other platforms remain read-only.
    fn candidate_nudge_script(&self) -> Option<&'static str> { None }
    fn interact_script(&self, action: InteractAction) -> Option<&'static str>;
    fn classify_page(&self, facts: &PageFacts) -> PageKind;
    /// 每个平台都必须提供只读探针，且只有明确的登录态才允许采集。
    fn login_probe_script(&self, read: &str) -> String {
        // 同一次 JS 执行先核验身份，再按需取数据，避免导航或退出登录后沿用旧结论。
        format!("({})('{}', () => ({}))", include_str!("login_probe.js"), self.id().as_str(), read)
    }
}

pub fn adapter_for(platform: Platform) -> &'static dyn PlatformAdapter {
    match platform {
        Platform::Bilibili => &BILIBILI,
        Platform::Douyin => &DOUYIN,
        Platform::Xiaohongshu => &XIAOHONGSHU,
    }
}

/// 分类优先级：验证码/风控 > 登录 > 推荐流 > 其他。
pub fn classify_hints(facts: &PageFacts) -> PageKind {
    if facts.hints.captcha_visible || facts.hints.risk_banner {
        return PageKind::RiskControl;
    }
    if facts.hints.login_visible {
        return PageKind::Login;
    }
    if facts.hints.on_feed || facts.platform.matches_url(facts.canonical_url.as_deref().unwrap_or("")) {
        return PageKind::Feed;
    }
    PageKind::Other
}

const BILIBILI_EXTRACT: &str = r#"
(() => {
  const pick = (sel) => document.querySelector(sel);
  const text = (sel) => (pick(sel)?.textContent || '').trim();
  const meta = (name) => (document.querySelector(`meta[property="${name}"], meta[name="${name}"]`)?.content || '').trim();
  // 标题优先 og:title / h1，避免把「_哔哩哔哩bilibili / _哔哩哔哩_bilibili」站点后缀当成视频标题（会被当成伪条目丢弃）。
  const clean = (value) => (value || '')
    .replace(/\s*[-_–—]\s*哔哩哔哩.*$/i, '')
    .replace(/\s*[-_–—]\s*bilibili.*$/i, '')
    .trim();
  const title = clean(text('h1.video-title') || meta('og:title') || text('.video-title') || document.title);
  const description = text('.desc-info') || text('.video-desc') || meta('og:description') || meta('description');
  const author = text('.up-name') || text('.username') || meta('author');
  const tags = Array.from(document.querySelectorAll('.tag, .video-tag, a[href*="/search?keyword="]'))
    .map((node) => (node.textContent || '').trim())
    .filter(Boolean).slice(0, 10);
  const video = document.querySelector('video');
  const duration = Number.isFinite(video?.duration) ? Math.round(video.duration) : 0;
  const position = Number.isFinite(video?.currentTime) ? Math.round(video.currentTime) : 0;
  return {
    itemId: location.pathname.match(/\/video\/([^/?#]+)/)?.[1] || '',
    title, description, author, durationSeconds: duration, positionSeconds: position,
    playing: !!video && !video.paused && !video.ended,
    visible: document.visibilityState === 'visible',
    tags, liked: !!pick('.video-like.video-like--active, .like.active'),
    favorited: !!pick('.video-fav.video-fav--active, .collect.active'),
    coinOrShare: !!pick('.video-coin.video-coin--active, .coin.active'),
    commentSeconds: 0, authorClicked: false, seekBack: false, visits: 0,
    url: location.href,
    onFeed: /^\/($|index|recommend|popular)/.test(location.pathname)
  };
})()
"#;

/// 批量候选：`__INITIAL_STATE__` 的 bvid 优先，DOM 里的视频链接兜底。
/// 返回 `{state:[bvid…], hrefs:[…]}`；Rust 侧去重并按优先级入队。
const BILIBILI_CANDIDATES: &str = r#"
(() => {
  const out = { state: [], hrefs: [] };
  const pushState = (value) => {
    if (typeof value !== 'string') return;
    const id = value.trim();
    if (!/^(BV[0-9A-Za-z]{8,}|av[0-9]{4,})$/.test(id)) return;
    if (out.state.length < 60 && !out.state.includes(id)) out.state.push(id);
  };
  try {
    const state = window.__INITIAL_STATE__ || {};
    const lists = [state.recommendList, state.related, state.relatedList, state.bangumi, state.seasonList];
    for (const list of lists) {
      if (!Array.isArray(list)) continue;
      for (const item of list.slice(0, 40)) {
        if (!item || typeof item !== 'object') continue;
        pushState(item.bvid || item.bvid_str || (item.videoData && item.videoData.bvid) || '');
      }
    }
    const videoData = state.videoData || {};
    if (videoData.bvid) pushState(videoData.bvid);
  } catch (e) {}
  try {
    const links = document.querySelectorAll('a[href*="/video/BV"], a[href*="/video/av"]');
    for (const link of links) {
      if (out.hrefs.length >= 60) break;
      const href = link.getAttribute('href') || '';
      if (!href) continue;
      try {
        const url = new URL(href, location.origin);
        if (url.protocol !== 'https:' || !/^(?:www\.|m\.)?bilibili\.com$/i.test(url.hostname)) continue;
        if (!/^\/video\/(?:BV[0-9A-Za-z]{6,}|av\d+)\/?$/i.test(url.pathname)) continue;
        url.hash = '';
        const clean = url.toString();
        if (!out.hrefs.includes(clean)) out.hrefs.push(clean);
      } catch (e) {}
    }
  } catch (e) {}
  return out;
})()
"#;

const BILIBILI_LIKE: &str = r#"
(() => {
  const button = document.querySelector('.video-like, .like');
  if (!button || !/点赞|like/i.test(button.getAttribute('aria-label') || button.textContent || '点赞')) return false;
  button.click();
  return true;
})()
"#;

const BILIBILI_FAVORITE: &str = r#"
(() => {
  const button = document.querySelector('.video-fav, .collect');
  if (!button || !/收藏|favorite|collect/i.test(button.getAttribute('aria-label') || button.textContent || '收藏')) return false;
  button.click();
  return true;
})()
"#;

const DOUYIN_EXTRACT: &str = r#"(() => {
  const q=(s)=>document.querySelector(s), t=(s)=>(q(s)?.textContent||'').trim(), m=(n)=>(q(`meta[property="${n}"], meta[name="${n}"]`)?.content||'').trim();
  const title=t('[data-e2e="video-desc"]')||t('.video-desc')||document.title;
  const description=t('[data-e2e="note-content"]')||t('.note-content')||t('[data-e2e="video-desc"]')||m('og:description')||m('description');
  const v=q('video'), pm=location.pathname.match(/\/(video|note)\/(\d+)/);
  const sh=(n)=>{try{const b=n.getBoundingClientRect(),s=getComputedStyle(n);return b.width>0&&b.height>0&&s.display!=='none'&&s.visibility!=='hidden'}catch(e){return false}};
  const pc=(r)=>{const s=(r||'').replace(/[,+＋\s]/g,'').trim();if(!s||!/\d/.test(s))return 0;const n=parseFloat(s);if(!Number.isFinite(n)||n<0)return 0;if(/[wW万]/.test(s))return Math.round(n*1e4);if(/[kK千]/.test(s))return Math.round(n*1e3);if(/亿/.test(s))return Math.round(n*1e8);return Math.round(n)};
  const an=Array.from(document.querySelectorAll('[data-e2e="user-info"] a[href*="/user/"], [data-e2e="detail-video-info"] a[href*="/user/"]')).find((el)=>sh(el)&&!/^(作者|关注|)$/.test((el.textContent||'').trim()));
  const author=t('[data-e2e="video-author"]')||t('[data-e2e="note-author"]')||t('.author-name')||(an?.textContent||'').trim()||((description.match(/\s-\s([^-\n]{1,30}?)于\d{8}发布在抖音/)||[])[1]||'').trim();
  const dvi=(()=>{const sp=Array.from(document.querySelectorAll('[data-e2e="detail-video-info"] span.hIpNkUXt'));return sp.length?sp:Array.from(document.querySelectorAll('[data-e2e="detail-video-info"] div.o2tLobnl')).filter((el)=>!el.closest('[data-e2e="video-share-icon-container"]'))})();
  const likeCount=pc(t('[data-e2e="video-player-digg"]')||t('[data-e2e="video-like"]')||dvi[0]?.textContent||(description.match(/已经收获了([0-9.]+[万w千k]?)\s*个喜欢/)||[])[1]||'');
  const collectCount=pc(t('[data-e2e="video-player-collect"]')||t('[data-e2e="video-collect"]')||dvi[2]?.textContent||'');
  const ui=/(avatar|aweme-avatar|icon|logo|sprite|placeholder|twemoji|emblem|weakbtn|btnbg|download-guide|declaration|douyin-pc-web\/ies\/douyin_web\/media)/i;
  const images=Array.from(document.querySelectorAll('img[src], img[data-src], source[srcset]')).filter((n)=>!(n.tagName==='IMG'&&n.complete&&n.naturalWidth>0&&(n.naturalWidth<120||n.naturalHeight<120))).map((n)=>n.currentSrc||n.src||n.getAttribute('data-src')||(n.getAttribute('srcset')||'').split(',')[0].trim().split(/\s+/)[0]||'').filter((u)=>/^https?:/i.test(u)&&!ui.test(u)).slice(0,18);
  const rp=v?.poster||m('og:image')||m('lark:url:video_cover_image_url')||m('twitter:image')||'';
  const poster=(rp&&!ui.test(rp)?rp:'')||images[0]||'';
  return {itemId:pm?.[2]||'',title,description,author,durationSeconds:Number.isFinite(v?.duration)?Math.round(v.duration):0,positionSeconds:Number.isFinite(v?.currentTime)?Math.round(v.currentTime):0,playing:!!v&&!v.paused&&!v.ended,visible:document.visibilityState==='visible',tags:Array.from(document.querySelectorAll('[data-e2e="video-tag"], [data-e2e="note-tag"], .tag')).map((n)=>(n.textContent||'').trim()).filter(Boolean).slice(0,10),imageUrls:images,coverUrl:poster,noteType:pm?.[1]==='note'?(v?'video':'image'):'',liked:!!q('[data-e2e="video-like"].active'),favorited:!!q('[data-e2e="video-collect"].active'),likeCount,collectCount,coinOrShare:false,commentSeconds:0,authorClicked:false,seekBack:false,visits:0,url:location.href,detailKind:pm?.[1]||'',onFeed:/^\/$|^\/discover(?:\/|$)|^\/jingxuan(?:\/|$)/.test(location.pathname)};
})()"#;

const DOUYIN_CANDIDATES: &str = r#"
(() => { const out={state:[],urls:[],hrefs:[]}; const add=(raw)=>{if(out.urls.length>=50||typeof raw!=='string'||!raw)return;try{const url=new URL(raw,location.origin);url.hash='';if(!/^(?:www|m)\.douyin\.com$|^douyin\.com$/i.test(url.hostname)||!/^\/(video|note)\/\d+\/?$/.test(url.pathname))return;const full=url.toString();if(!out.urls.includes(full))out.urls.push(full)}catch(e){}}; const visible=(n)=>{try{const b=n.getBoundingClientRect(),s=getComputedStyle(n);return b.width>2&&b.height>2&&b.bottom>=0&&b.top<=innerHeight&&s.display!=='none'&&s.visibility!=='hidden'}catch(e){return false}}; try{for(const link of document.querySelectorAll('a[href*="/video/"],a[href*="/note/"],[href*="/video/"],[href*="/note/"]')){if(out.urls.length>=50)break;if(visible(link))add(link.getAttribute('href')||'')}}catch(e){} try{const state=window.__INITIAL_STATE__||window.__NEXT_DATA__||{};const walk=(node,d)=>{if(!node||d>6||out.urls.length>=50)return;if(typeof node==='string'){if(node.includes('/video/')||node.includes('/note/'))add(node);return}if(Array.isArray(node)){for(const item of node.slice(0,80))walk(item,d+1);return}if(typeof node!=='object')return;for(const key of ['url','href','detailUrl','detail_url','videoUrl','noteUrl'])add(String(node[key]||''));for(const key of ['videoId','video_id','awemeId','aweme_id']){const id=String(node[key]||'');if(/^\d{5,32}$/.test(id))add('/video/'+id)}for(const key of ['noteId','note_id']){const id=String(node[key]||'');if(/^\d{5,32}$/.test(id))add('/note/'+id)}for(const key of Object.keys(node))if(/^(video|note|aweme|item|feed|recommend|list|card|data|props|page)/i.test(key))walk(node[key],d+1)};walk(state,0)}catch(e){} out.hrefs=out.urls.slice();return out })()
"#;

const DOUYIN_CANDIDATE_NUDGE: &str = r#"(() => { if (!/^(www|m)\.douyin\.com$|^douyin\.com$/i.test(location.hostname)) return false; if (document.hidden || !(/^\/$/.test(location.pathname) || /^\/discover(?:\/|$)/.test(location.pathname) || /^\/jingxuan(?:\/|$)/.test(location.pathname))) return false; const isScrollable = (el) => { try { if (!el || el === document.body || el === document.documentElement) return false; const s = getComputedStyle(el); return /(auto|scroll|overlay)/i.test(s.overflowY) && el.scrollHeight > el.clientHeight + 20; } catch (e) { return false; } }; let target = null; for (const card of document.querySelectorAll('[href*="/video/"],[href*="/note/"]')) { let cur = card.parentElement; while (cur && cur !== document.body && cur !== document.documentElement) { if (isScrollable(cur)) { target = cur; break; } cur = cur.parentElement; } if (target) break; } if (!target) { for (const el of document.querySelectorAll('main,[role="main"],[class*="feed" i],[class*="waterfall" i],div')) { if (isScrollable(el) && el.clientWidth > innerWidth * 0.4) { target = el; break; } } } if (target) { const d = Math.min(Math.max((target.clientHeight || innerHeight) * 0.65, 240), 520); const b = target.scrollTop || 0; if (typeof target.scrollBy === 'function') target.scrollBy({ top: d, left: 0, behavior: 'instant' }); if ((target.scrollTop || 0) === b) target.scrollTop = b + d; return true; } window.scrollBy({ top: Math.min(Math.max(innerHeight * 0.55, 240), 520), left: 0, behavior: 'instant' }); return true; })()"#;

/// 小红书笔记详情页：标题/作者/正文/标签/图片/互动数/发布时间/xsec_token。
/// 注意：图片只记录直链，不下载、不转存（防盗链与版权见 docs/video-plugin-xiaohongshu.md）。
const XIAOHONGSHU_EXTRACT: &str = r#"
(() => {
  const pick = (sel) => document.querySelector(sel);
  const text = (sel) => (pick(sel)?.textContent || '').trim();
  const firstText = (selectors) => {
    for (const sel of selectors) {
      const value = text(sel);
      if (value) return value;
    }
    return '';
  };
  const meta = (name) => (document.querySelector('meta[property="' + name + '"], meta[name="' + name + '"]')?.content || '').trim();
  const stripSite = (value) => {
    const cleaned = (value || '').replace(/\s*[-_]\s*小红书.*$/, '').trim();
    if (!cleaned || /^小红书/.test(cleaned) || /生活兴趣社区/.test(cleaned)) return '';
    return cleaned;
  };
  let title = stripSite(text('#detail-title'))
    || stripSite(text('.note-content .title'))
    || stripSite(text('h1'))
    || stripSite(meta('og:title'))
    || stripSite(text('[class*="noteTitle"], [class*="note-title"]'))
    || '';
  if (!title) {
    const noteText = ((document.querySelector('#detail-desc, .note-content') || {}).innerText || '').trim();
    title = noteText.split('\n').map((line) => line.trim()).find((line) => line.length >= 4) || '';
    title = stripSite(title.slice(0, 40));
  }
  if (!title) title = stripSite(document.title);

  const description = (
    firstText(['#detail-desc', '.note-content .desc', '.desc', '[class*="desc"]'])
    || meta('og:description')
    || meta('description')
  ).trim();
  const author = (
    firstText(['.author-wrapper .username', '.author .name', '.author-container .name', '.username'])
    || meta('author')
  ).trim();

  // 标签：正文里的 # 开头链接 / search_result 链接。
  const tagKeys = new Set();
  const tags = [];
  const tagNodes = Array.from(document.querySelectorAll('#detail-desc a, .note-content a, .desc a, a[href*="search_result"], a[href*="keyword="]'));
  for (const node of tagNodes) {
    const raw = (node.textContent || '').trim();
    if (!raw.startsWith('#')) continue;
    const tag = '#' + raw.replace(/^#+/, '');
    if (tag.length < 2 || tagKeys.has(tag)) continue;
    tagKeys.add(tag);
    tags.push(tag);
    if (tags.length >= 10) break;
  }

  // 图片：src / data-src / srcset 第一项；按去 query 的路径去重。
  const imageKeys = new Set();
  const imageUrls = [];
  const isPlaceholderUrl = (url) => /^(data|blob):/i.test(url) || /placeholder|spacer|blank\.(gif|png)/i.test(url);
  const looksLikeIcon = (url) => /(avatar|emoji|icon|feeds\/|comment|static|fe-platform|guide|logo|sprite|watermark)/i.test(url);
  const resolveImage = (image) => {
    const src = image.currentSrc || image.src || '';
    const data = image.getAttribute('data-src') || '';
    const srcset = image.getAttribute('srcset') || '';
    const first = ((srcset.split(',')[0] || '').trim().split(/\s+/)[0] || '');
    return [src, data, first].find((value) => /^https?:/.test(value) && !isPlaceholderUrl(value)) || '';
  };
  const isTinyPlaceholder = (image) => {
    try {
      if (!image.complete) return false; // 还没加载完：保留 URL，交给上层判断
      return image.naturalWidth <= 1 || image.naturalHeight <= 1;
    } catch (e) {
      return false;
    }
  };
  const collectImage = (image) => {
    if (!image) return;
    const url = resolveImage(image);
    if (!url || looksLikeIcon(url)) return;
    if (isTinyPlaceholder(image)) return;
    const key = url.split('?')[0].split('#')[0];
    if (imageKeys.has(key)) return;
    imageKeys.add(key);
    imageUrls.push(url);
  };
  for (const image of document.querySelectorAll('.note-slider img, .swiper-slide img, .media-container img, #noteContainer img, .note-content img, picture source')) {
    if (image.tagName === 'SOURCE') {
      const srcset = image.getAttribute('srcset') || '';
      const first = ((srcset.split(',')[0] || '').trim().split(/\s+/)[0] || '');
      if (/^https?:/.test(first) && !isPlaceholderUrl(first) && !looksLikeIcon(first)) {
        const key = first.split('?')[0].split('#')[0];
        if (!imageKeys.has(key)) {
          imageKeys.add(key);
          imageUrls.push(first);
        }
      }
    } else {
      collectImage(image);
    }
    if (imageUrls.length >= 18) break;
  }
  if (imageUrls.length === 0) {
    for (const image of document.querySelectorAll('img')) {
      const src = image.currentSrc || image.src || image.getAttribute('data-src') || '';
      if (/(sns-webpic|sns-img|xhscdn)/i.test(src) && !isPlaceholderUrl(src)) collectImage(image);
      if (imageUrls.length >= 18) break;
    }
  }
  if (imageUrls.length === 0) {
    const og = meta('og:image');
    if (/^https?:/.test(og) && !isPlaceholderUrl(og)) imageUrls.push(og);
  }

  const video = document.querySelector('video');
  const bodyText = (document.body?.innerText || '').slice(0, 4000);

  const parseCount = (value) => {
    if (!value) return 0;
    const cleaned = value.replace(/[+＋\s]/g, '');
    const number = parseFloat(cleaned);
    if (!Number.isFinite(number)) return 0;
    if (/[wW万]/.test(cleaned)) return Math.round(number * 10000);
    if (/[kK千]/.test(cleaned)) return Math.round(number * 1000);
    return Math.round(number);
  };
  const likeText = firstText([
    '.like-wrapper .count',
    '.interact-container .count',
    '[class*="like"] .count',
    '[data-testid*="like"] .count',
    '.like .count',
  ]);
  const collectText = firstText([
    '.collect-wrapper .count',
    '.interact-container .count',
    '[class*="collect"] .count',
    '[class*="star"] .count',
    '.collect .count',
  ]);

  const pad = (value) => String(value).padStart(2, '0');
  const parseDateText = (raw) => {
    const value = (raw || '').trim();
    if (!value) return 0;
    const now = Date.now();
    if (/刚刚/.test(value)) return Math.floor(now / 1000);
    let match = value.match(/(\d+)\s*分钟前/);
    if (match) return Math.floor((now - Number(match[1]) * 60000) / 1000);
    match = value.match(/(\d+)\s*小时前/);
    if (match) return Math.floor((now - Number(match[1]) * 3600000) / 1000);
    if (/昨天/.test(value)) {
      const date = new Date();
      date.setDate(date.getDate() - 1);
      date.setHours(0, 0, 0, 0);
      return Math.floor(date.getTime() / 1000);
    }
    match = value.match(/(20\d{2})[-/.年](\d{1,2})[-/.月](\d{1,2})/);
    if (match) {
      const date = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
      return Math.floor(date.getTime() / 1000);
    }
    match = value.match(/(\d{1,2})[-/.月](\d{1,2})/);
    if (match) {
      const nowDate = new Date();
      const date = new Date(nowDate.getFullYear(), Number(match[1]) - 1, Number(match[2]));
      if (date.getTime() > now + 86400000) date.setFullYear(date.getFullYear() - 1);
      return Math.floor(date.getTime() / 1000);
    }
    return 0;
  };
  const dateText = firstText(['.date', '.bottom-container .date', 'time', '[class*="date"]']);
  const publishedAt = parseDateText(dateText) || parseDateText(bodyText);
  const tokenMatch = location.search.match(/[?&]xsec_token=([^&#]+)/);

  return {
    itemId: (location.pathname.match(/\/explore\/([0-9a-zA-Z]+)/) || location.pathname.match(/\/discovery\/item\/([0-9a-zA-Z]+)/) || [])[1] || '',
    title, description, author,
    durationSeconds: Number.isFinite(video?.duration) ? Math.round(video.duration) : 0,
    positionSeconds: Number.isFinite(video?.currentTime) ? Math.round(video.currentTime) : 0,
    playing: !!video && !video.paused && !video.ended,
    visible: document.visibilityState === 'visible',
    tags, liked: false, favorited: false, coinOrShare: false,
    commentSeconds: 0, authorClicked: false, seekBack: false, visits: 0,
    url: location.href,
    imageUrls, noteType: video ? 'video' : 'image',
    likeCount: parseCount(likeText), collectCount: parseCount(collectText),
    publishedAt,
    xsecToken: tokenMatch ? decodeURIComponent(tokenMatch[1]) : '',
    coverUrl: imageUrls[0] || (/^https?:/.test(meta('og:image')) ? meta('og:image') : ''),
    onFeed: /^\/(explore|discovery)?\/?$/.test(location.pathname)
  };
})()
"#;

/// 小红书 feed 候选：**必须带 xsec_token 的 /explore/<id> 链接**（裸链接会 403）。
/// 返回 {urls:[完整链接…]}，Rust 侧按 noteId 去重后逐条 Page.navigate。
const XIAOHONGSHU_CANDIDATES: &str = r#"
(() => {
  const out = { urls: [] };
  const add = (raw) => {
    if (!raw) return;
    try {
      const url = new URL(raw, location.origin);
      if (url.protocol !== 'https:' || !/^(?:www\.|m\.)?xiaohongshu\.com$/i.test(url.hostname)) return;
      if (!/\/explore\/[0-9a-zA-Z]{20,32}/.test(url.pathname) && !/\/discovery\/item\/[0-9a-zA-Z]{20,32}/.test(url.pathname)) return;
      if (!/[?&]xsec_token=/.test(url.search)) return; // 没 token 的裸链接会 403，直接丢
      url.hash = '';
      const full = url.toString();
      if (!out.urls.includes(full) && out.urls.length < 60) out.urls.push(full);
    } catch (e) {}
  };
  const feedUrl = (id, token) => '/explore/' + id + '?xsec_token=' + encodeURIComponent(token) + '&xsec_source=pc_feed';
  try {
    const state = window.__INITIAL_STATE__ || {};
    const feeds = (state.feed && (state.feed.feeds || state.feed.value)) || state.feeds || [];
    if (Array.isArray(feeds)) {
      for (const item of feeds.slice(0, 80)) {
        const note = item?.noteCard || item?.note || item;
        const id = note?.noteId || note?.note_id || item?.id;
        const token = item?.xsecToken || item?.xsec_token || note?.xsecToken || note?.xsec_token;
        if (typeof id === 'string' && /^[0-9a-zA-Z]{20,32}$/.test(id) && typeof token === 'string' && token) {
          add(feedUrl(id, token));
        }
      }
    }
    // 深度兜底：state 里任意对象同时带 noteId + xsecToken 就收
    const visited = new Set();
    let budget = 3000;
    (function walk(node, depth) {
      if (!node || typeof node !== 'object' || depth > 6 || budget <= 0) return;
      if (visited.has(node)) return;
      visited.add(node);
      budget -= 1;
      const id = node.noteId || node.note_id;
      const token = node.xsecToken || node.xsec_token;
      if (typeof id === 'string' && /^[0-9a-zA-Z]{20,32}$/.test(id) && typeof token === 'string' && token) {
        add(feedUrl(id, token));
      }
      for (const key in node) {
        if (key === 'noteCard' || key === 'note' || Array.isArray(node[key]) || typeof node[key] === 'object') {
          walk(node[key], depth + 1);
        }
      }
    })(state, 0);
  } catch (e) {}
  for (const link of document.querySelectorAll('a[href*="/explore/"], a[href*="/discovery/item/"]')) {
    if (out.urls.length >= 60) break;
    add(link.getAttribute('href') || '');
  }
  return out;
})()
"#;


pub struct BilibiliAdapter;
pub struct XiaohongshuAdapter;
pub struct DouyinAdapter;

pub static BILIBILI: BilibiliAdapter = BilibiliAdapter;
pub static DOUYIN: DouyinAdapter = DouyinAdapter;
pub static XIAOHONGSHU: XiaohongshuAdapter = XiaohongshuAdapter;

impl PlatformAdapter for BilibiliAdapter {

    fn id(&self) -> Platform {
        Platform::Bilibili
    }

    fn feed_url(&self) -> &'static str {
        Platform::Bilibili.feed_url()
    }

    fn extract_script(&self) -> &'static str {
        BILIBILI_EXTRACT
    }

    fn candidate_script(&self) -> &'static str {
        BILIBILI_CANDIDATES
    }

    fn interact_script(&self, action: InteractAction) -> Option<&'static str> {
        match action {
            InteractAction::Like => Some(BILIBILI_LIKE),
            InteractAction::Favorite => Some(BILIBILI_FAVORITE),
        }
    }

    fn classify_page(&self, facts: &PageFacts) -> PageKind {
        classify_hints(facts)
    }
}

impl PlatformAdapter for DouyinAdapter {
    fn id(&self) -> Platform {
        Platform::Douyin
    }

    fn feed_url(&self) -> &'static str {
        Platform::Douyin.feed_url()
    }

    fn extract_script(&self) -> &'static str {
        DOUYIN_EXTRACT
    }

    fn candidate_script(&self) -> &'static str {
        DOUYIN_CANDIDATES
    }

    fn candidate_nudge_script(&self) -> Option<&'static str> { Some(DOUYIN_CANDIDATE_NUDGE) }


    fn interact_script(&self, action: InteractAction) -> Option<&'static str> {
        // 抖音本期只做采集，不提供自动互动脚本。
        let _ = action;
        None
    }

    fn classify_page(&self, facts: &PageFacts) -> PageKind {
        classify_hints(facts)
    }
}


impl PlatformAdapter for XiaohongshuAdapter {
    fn id(&self) -> Platform {
        Platform::Xiaohongshu
    }

    fn feed_url(&self) -> &'static str {
        Platform::Xiaohongshu.feed_url()
    }

    fn extract_script(&self) -> &'static str {
        XIAOHONGSHU_EXTRACT
    }

    fn candidate_script(&self) -> &'static str {
        XIAOHONGSHU_CANDIDATES
    }

    fn interact_script(&self, action: InteractAction) -> Option<&'static str> {
        // 小红书本期只读采集，不做点赞/收藏。
        let _ = action;
        None
    }

    fn classify_page(&self, facts: &PageFacts) -> PageKind {
        classify_hints(facts)
    }

}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::video::extract::{normalize_facts, RawFacts};

    fn facts(hints: crate::video::extract::PageHints) -> PageFacts {
        let raw = RawFacts {
            title: "标题".to_string(),
            url: "https://www.bilibili.com/video/BV1Q541167Qg".to_string(),
            on_feed: hints.on_feed,
            login_visible: hints.login_visible,
            captcha_visible: hints.captcha_visible,
            risk_banner: hints.risk_banner,
            ..RawFacts::default()
        };
        let mut facts = normalize_facts(raw, Platform::Bilibili, 1.0).expect("facts");
        facts.hints = hints;
        facts
    }

    #[test]
    fn classifies_four_page_kinds() {
        let adapter = adapter_for(Platform::Bilibili);
        assert_eq!(
            adapter.classify_page(&facts(Default::default())),
            PageKind::Feed
        );
        assert_eq!(
            adapter.classify_page(&facts(crate::video::extract::PageHints {
                login_visible: true,
                ..Default::default()
            })),
            PageKind::Login
        );
        assert_eq!(
            adapter.classify_page(&facts(crate::video::extract::PageHints {
                captcha_visible: true,
                ..Default::default()
            })),
            PageKind::RiskControl
        );
        let mut other = facts(Default::default());
        other.canonical_url = Some("https://example.com/x".to_string());
        other.hints.on_feed = false;
        assert_eq!(adapter.classify_page(&other), PageKind::Other);
    }

    #[test]
    fn scripts_stay_within_budget() {
        for adapter in [adapter_for(Platform::Bilibili), adapter_for(Platform::Douyin)] {
            assert!(adapter.extract_script().len() < 4096);
            assert!(adapter.candidate_script().len() < 4096);
            assert!(adapter.extract_script().contains("description"));
            // 稳定性改造后不再点击卡片/滚轮翻页，候选脚本只抓链接。
            assert!(!adapter.candidate_script().contains(".click("));
            assert!(!adapter.candidate_script().contains("scrollBy"));
            assert!(adapter.candidate_script().contains("hrefs"));
        }
        let xhs = adapter_for(Platform::Xiaohongshu);
        assert!(xhs.extract_script().contains("imageUrls"));
        assert!(xhs.extract_script().contains("xsecToken"));
        assert!(xhs.candidate_script().contains("xsec_token"));
        assert!(xhs.candidate_script().len() < 4096);
        assert!(!xhs.candidate_script().contains(".click("));
    }

    #[test]
    fn bilibili_candidate_script_reads_initial_state_first() {
        let script = adapter_for(Platform::Bilibili).candidate_script();
        assert!(script.contains("__INITIAL_STATE__"));
        assert!(script.contains("recommendList"));
        assert!(script.contains("a[href*=\"/video/BV\"]"));
    }

    #[test]
    fn douyin_has_no_interact_scripts() {
        // 老板拍板：抖音继续关闭自动点赞与收藏，只保留采集/小结/预演/确认后评论。
        let adapter = adapter_for(Platform::Douyin);
        assert!(adapter.interact_script(InteractAction::Like).is_none());
        assert!(adapter.interact_script(InteractAction::Favorite).is_none());
    }

    #[test]
    fn douyin_scripts_cover_video_and_note_details() {
        let adapter = adapter_for(Platform::Douyin);
        let extract = adapter.extract_script();
        // 详情类型必须来自路径，并被采集脚本带出来（video/note 两种形态）。
        assert!(extract.contains("(video|note)"));
        assert!(extract.contains("detailKind"));
        let candidates = adapter.candidate_script();
        assert!(candidates.contains("a[href*=\"/video/\"]"));
        assert!(candidates.contains("a[href*=\"/note/\"]"));
        assert!(extract.contains("note-content"));
        assert!(extract.contains("imageUrls"));
        assert!(extract.contains("coverUrl"));
    }

    #[test]
    fn douyin_feed_scripts_cover_jingxuan_redirect() {
        let adapter = adapter_for(Platform::Douyin);
        let extract = adapter.extract_script();
        assert!(extract.contains("jingxuan"));
        assert!(extract.contains("likeCount"));
        assert!(extract.contains("collectCount"));
        assert!(extract.contains("user-info"));
        assert!(extract.contains("video_cover_image_url"));
        assert!(extract.contains("weakbtn"));
        let nudge = adapter.candidate_nudge_script().unwrap();
        assert!(nudge.contains("jingxuan"));
        assert!(nudge.contains("scrollHeight"));
        assert!(nudge.contains("scrollTop"));
        // 精选页卡片容器使用 <div href="//www.douyin.com/video/..."> 而非 <a>，候选脚本必须兼容。
        let candidates = adapter.candidate_script();
        assert!(candidates.contains("[href*=\"/video/\"]"));
        assert!(candidates.contains("[href*=\"/note/\"]"));
    }
}
