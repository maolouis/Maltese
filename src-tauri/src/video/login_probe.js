// Runs in the dedicated tab. Only the signed-in user's controls count, never an author's avatar.
(platform, read) => {
  const shown = (el) => {
    const box = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    return box.width > 0 && box.height > 0 && style.display !== "none" &&
      style.visibility !== "hidden" && Number(style.opacity || 1) > 0.05;
  };
  const visible = (selector) => Array.from(document.querySelectorAll(selector)).filter(shown);
  const any = (selector) => visible(selector).length > 0;
  const body = (document.body?.innerText || "").slice(0, 4000);
  const captchaVisible = any(
    '.geetest_panel,.geetest_holder,.verify-wrap,#captcha_container,[class*="captcha" i],iframe[src*="captcha" i],iframe[src*="geetest" i],iframe[src*="verify" i],iframe[src*="risk" i],iframe[src*="slider" i],.slider-verify,[class*="verify-slider" i],[class*="sliderCaptcha" i]',
  );
  const riskText = /账号存在异常|访问频繁|操作过于频繁|异常访问|安全限制|网络存在风险|风控验证|安全验证|滑块验证|请完成验证|完成验证后继续|risk control|verify you are human|too many requests/i;
  const xhsErrorPage = platform === "xiaohongshu" && /^(www\.|m\.)?xiaohongshu\.com$/i.test(location.hostname) &&
    /^\/website-login\/error\/?$/i.test(location.pathname);
  let errorMessage = "";
  if (xhsErrorPage) {
    try { errorMessage = decodeURIComponent((/[?&]error_msg=([^&]*)/i.exec(location.search)?.[1] || "").replace(/\+/g, " ")); } catch { /* Ignore malformed query values. */ }
  }
  const xhsRiskError = xhsErrorPage && (/(?:^|[?&])error_code=300012(?:&|$)/i.test(location.search) || riskText.test(errorMessage));
  const riskBanner = riskText.test(`${document.title || ""}\n${body}`) || xhsRiskError;
  if (captchaVisible || riskBanner) return { captchaVisible, riskBanner, loggedIn: false };

  const host = location.hostname;
  const redirected = /^(passport|login)\./i.test(host) ||
    /\/(login|passport|signin)\b|[?&](redirect_uri|redirectPath)=/i.test(location.pathname + location.search);
  const loginModal = any(
    '.login-panel,.bili-login-dialog,.bili-mini-login,.login-mask,.login-modal,[data-e2e="login-modal"],[class*="login-modal" i],.login-container .qrcode,.login-container input,.sign-container input,.login-container canvas,iframe[src*="passport" i]',
  );
  const loginButton = visible('button,a,[role="button"],.header-login-entry,[data-e2e="login-button"]')
    .some((el) => /^(登录|登\s*录|立即登录|扫码登录|登录\/注册|log in|sign in)$/i.test((el.textContent || "").trim()));
  const loginWall = redirected || loginModal || loginButton ||
    /登录后(查看|继续)|请先登录|扫码登录|登录后即可|log in to continue/i.test(body);
  const state = window.__INITIAL_STATE__ || {};
  let account = false;
  let nickname = "";
  if (location.protocol === "https:" && !loginWall) {
    if (platform === "bilibili" && /^(www\.|m\.)?bilibili\.com$/.test(host)) {
      const logged = window.__BILI_USER_INFO__?.isLogin ?? state.loginInfo?.isLogin;
      const personalSpace = visible('.bili-header .header-avatar-wrap a,.bili-header a.header-entry-avatar,.header-avatar-wrap a.header-avatar-wrap--container,.bili-header__bar a[href*="space.bilibili.com/"]')
        .some((el) => /^https:\/\/space\.bilibili\.com\/[1-9]\d*(?:[/?#]|$)/.test(el.href));
      account = logged === true || (logged == null && personalSpace);
    } else if (platform === "douyin" && /^(www\.|m\.)?douyin\.com$/.test(host)) {
      const logged = state.user?.isLogin ?? state.user?.isLoggedIn;
      const origin = location.origin || `${location.protocol}//${host}`;
      const headerSelfAvatar = visible(
        'header a[href*="/user/self"] img,#douyin-header a[href*="/user/self"] img,#douyin-header-menuCt a[href*="/user/self"] img,header a[href*="/user/self"] [data-e2e="live-avatar"],#douyin-header a[href*="/user/self"] [data-e2e="live-avatar"],#douyin-header-menuCt a[href*="/user/self"] [data-e2e="live-avatar"]',
      ).some((el) => {
        const link = typeof el.closest === "function" ? el.closest("a") : null;
        if (!link) return true;
        try {
          const url = new URL(link.getAttribute?.("href") || link.href || "", origin);
          return /^(www\.|m\.)?douyin\.com$/.test(url.hostname) && /^\/user\/self\/?$/.test(url.pathname);
        } catch {
          return false;
        }
      });
      account = logged === true || (logged == null && (headerSelfAvatar || any(
        '[data-e2e="top-user-info"] img,header [data-e2e="user-avatar"],#douyin-header [data-e2e="user-avatar"],[data-e2e="user-info"] a[href="/user/self"] img',
      )));
    } else if (platform === "xiaohongshu" && /^(www\.|m\.)?xiaohongshu\.com$/.test(host)) {
      const user = state.user || {};
      const info = user.userInfo?.value ?? user.userInfo ?? user;
      const logged = user.loggedIn ?? user.isLogin ?? info.isLogin;
      const id = String(info.userId || info.user_id || user.userId || "").trim();
      const personalSpace = any('.side-bar .user a[href*="/user/profile/"] img,.side-bar a[href*="/user/profile/"] .avatar,.side-bar .user .avatar img');
      account = !info.guest && !user.guest && (logged === true ||
        (logged == null && ((/^[a-z0-9_-]+$/i.test(id) && !/^(0+|guest|anonymous|null|undefined|-1)$/i.test(id)) || personalSpace)));
      if (account) nickname = String(info.nickname || info.nickName || "").slice(0, 64);
    }
  }
  const probe = { loggedIn: account, loginWall, loginModal, loginButton, redirected, captchaVisible, riskBanner, nickname, readyState: document.readyState, pageId: `${location.href}|${performance.timeOrigin}` };
  if (account && read && (document.readyState === "complete" || document.readyState === "interactive")) probe.value = read();
  return probe;
}
