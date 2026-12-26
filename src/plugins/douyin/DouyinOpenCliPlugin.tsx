// 「抖音运营」插件面板（T-32）。
//
// 数据来自官方 douyin-open-cli：账号资料、作品列表与互动计数、评论列表。
// 面板本身不保存 token；登录态由 CLI 保存在 Windows 注册表 + DPAPI。
// T-61：评论回复先落成「AI 回复提案」，只在确认卡里核对并确认后才由后端
// 唯一写路径发送并回读；评论区与桌宠聊天都不能直接发评论。

import { useCallback, useEffect, useRef, useState } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { supportsDouyinAutoInstall } from "../../platformCapabilities.ts";
import { describeDouyinError, douyinApi } from "./douyinApi";
import { formatCount, formatDateFromSeconds, formatExpiry } from "./douyinFormat";
import { DouyinAccountStrip } from "./DouyinAccountStrip";
import { DouyinCommentsDialog } from "./DouyinCommentsDialog";
import { DouyinReplyProposals } from "./DouyinReplyProposals";
import { ConfirmDialog, type ConfirmRequest } from "./DouyinConfirmDialog";
import {
  DOUYIN_OPEN_CLI_PLUGIN_ID,
  DouyinPluginSettingsCard,
  useDouyinPluginSettings,
} from "./DouyinPluginSettings";
import { consumePluginSettingsRequest, usePluginSettingsRequest } from "../pluginSettingsRequest";
import "./DouyinOpenCliPlugin.css";
import type {
  AccountRecord,
  AccountView,
  AuthStatus,
  CliEnv,
  LoginBegin,
  Profile,
  UpdateCheck,
  Video,
  VideoList,
} from "./types";

const GUIDE_URL =
  "https://lf-aihub.douyinpic.com/obj/developer/douyin-open-cli/douyin-open-cli-installation-guide.md";
const CLI_TERMS_URL =
  "https://lf3-cdn-tos.draftstatic.com/obj/ies-hotsoon-draft/microapp/86028a46-aa98-44d8-96eb-7b6add11cbe9.html";

type LoginState = {
  begin: LoginBegin;
  targetOpenId: string | null;
  targetName: string | null;
};

export function DouyinOpenCliPanel({ onNotice }: { onNotice: (notice: string) => void }) {
  const [env, setEnv] = useState<CliEnv | null>(null);
  const [auth, setAuth] = useState<AuthStatus | null>(null);
  const [profile, setProfile] = useState<Profile | null>(null);
  const [videoList, setVideoList] = useState<VideoList | null>(null);
  const [accountView, setAccountView] = useState<AccountView | null>(null);
  const [update, setUpdate] = useState<UpdateCheck | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [login, setLogin] = useState<LoginState | null>(null);
  const [loginHint, setLoginHint] = useState("");
  const [loginChecking, setLoginChecking] = useState(false);
  const [commentsVideo, setCommentsVideo] = useState<Video | null>(null);
  const [focusProposalId, setFocusProposalId] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<ConfirmRequest | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsFocusNonce, setSettingsFocusNonce] = useState(0);
  const refreshInFlight = useRef(false);
  const settingsRef = useRef<HTMLDivElement | null>(null);
  const settingsRequest = usePluginSettingsRequest(DOUYIN_OPEN_CLI_PLUGIN_ID);
  const { settings: pluginSettings } = useDouyinPluginSettings();
  const videoLimitRef = useRef(pluginSettings.videoLimit);
  videoLimitRef.current = pluginSettings.videoLimit;
  const lastVideoLimit = useRef(pluginSettings.videoLimit);

  const toggleSettings = () => {
    setSettingsOpen((open) => !open);
    setSettingsFocusNonce((nonce) => nonce + 1);
  };

  useEffect(() => {
    if (!settingsRequest) return;
    setSettingsOpen(true);
    setSettingsFocusNonce(settingsRequest.nonce);
    consumePluginSettingsRequest(DOUYIN_OPEN_CLI_PLUGIN_ID, settingsRequest.nonce);
  }, [settingsRequest]);

  useEffect(() => {
    if (!settingsOpen || settingsFocusNonce === 0) return;
    const node = settingsRef.current;
    if (!node) return;
    node.scrollIntoView({ block: "nearest" });
    node.querySelector<HTMLElement>("button[aria-pressed]")?.focus();
  }, [settingsOpen, settingsFocusNonce]);

  const refresh = useCallback(async (quiet = false) => {
    // 自动刷新可能和手动刷新重叠；上一次未完成时直接跳过，避免并发 CLI 调用。
    if (refreshInFlight.current) return;
    refreshInFlight.current = true;
    if (!quiet) setLoading(true);
    setError(null);
    try {
      const envData = await douyinApi.env();
      setEnv(envData);
      if (!envData.installed) {
        setAuth(null);
        setProfile(null);
        setVideoList(null);
        setAccountView(null);
        return;
      }
      let status: AuthStatus | null = null;
      try {
        status = await douyinApi.authStatus();
        setAuth(status);
      } catch (unknown) {
        setAuth(null);
        setError(describeDouyinError(unknown));
      }
      if (status?.loggedIn) {
        try {
          const nextProfile = await douyinApi.profile();
          setProfile(nextProfile);
          try {
            await douyinApi.rememberAccount(false);
          } catch {
            // 记录公开资料失败不影响只读数据展示。
          }
        } catch (unknown) {
          setProfile(null);
          setError(describeDouyinError(unknown));
        }
        try {
          setVideoList(await douyinApi.videos(videoLimitRef.current));
        } catch (unknown) {
          setVideoList(null);
          setError(describeDouyinError(unknown));
        }
        try {
          setAccountView(await douyinApi.accounts());
        } catch {
          setAccountView(null);
        }
      } else {
        setProfile(null);
        setVideoList(null);
        setAccountView(null);
        try {
          setAccountView(await douyinApi.accounts());
        } catch {
          // 账号簿读不到时保持空列表。
        }
      }
    } catch (unknown) {
      setError(describeDouyinError(unknown));
    } finally {
      refreshInFlight.current = false;
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // 条数偏好变化后立即按新 limit 刷新作品列表。
  useEffect(() => {
    if (lastVideoLimit.current === pluginSettings.videoLimit) return;
    lastVideoLimit.current = pluginSettings.videoLimit;
    void refresh(true);
  }, [pluginSettings.videoLimit, refresh]);

  const runInstall = async (mode: "install" | "update", confirmed: boolean) => {
    setBusy(mode);
    setError(null);
    try {
      const result = await douyinApi.install(confirmed);
      if (!result.installed) {
        setError("安装脚本执行完成，但没有找到 douyin-open-cli，请打开安装指南按手动方式安装。");
        return;
      }
      setUpdate(null);
      onNotice(`抖音 CLI ${result.version ?? ""} 已就绪`);
      await refresh(true);
    } catch (unknown) {
      setError(describeDouyinError(unknown));
    } finally {
      setBusy(null);
    }
  };

  const requestInstall = (mode: "install" | "update") => {
    setConfirm({
      title: mode === "update" ? "更新抖音 CLI？" : "安装抖音 CLI？",
      message:
        "将从抖音官方 CDN 下载 install.ps1，先用内置固定 SHA-256 校验脚本完整性，再用当前用户权限执行。来源不符或哈希不匹配会直接拒绝，不会运行脚本；需要手动安装时可先看安装指南。",
      confirmLabel: mode === "update" ? "确认并更新" : "确认并安装",
      action: () => runInstall(mode, true),
    });
  };

  const checkUpdate = async () => {
    setBusy("update-check");
    setError(null);
    try {
      setUpdate(await douyinApi.checkUpdate());
    } catch (unknown) {
      setError(describeDouyinError(unknown));
    } finally {
      setBusy(null);
    }
  };

  const afterLogin = async (target: AccountRecord | null) => {
    try {
      await douyinApi.rememberAccount(true);
    } catch {
      // 账号簿写失败不阻断登录结果。
    }
    await refresh(true);
    if (target?.openId) {
      try {
        const status = await douyinApi.authStatus();
        if (status.openId && status.openId !== target.openId) {
          setNotice(
            `实际登录的账号与目标「${target.nickname}」不一致，已按实际登录账号更新。`,
          );
        } else {
          setNotice(`已切换到「${target.nickname}」。`);
        }
      } catch {
        // 比对失败时不再打扰用户。
      }
    }
  };

  const startLogin = async (target: AccountRecord | null = null) => {
    setBusy("login");
    setError(null);
    setLoginHint("");
    try {
      const begin = await douyinApi.authBegin(false);
      if (!begin.pending && begin.loggedIn) {
        setLogin(null);
        await afterLogin(target);
        return;
      }
      setLogin({
        begin,
        targetOpenId: target?.openId ?? null,
        targetName: target?.nickname ?? null,
      });
    } catch (unknown) {
      setError(describeDouyinError(unknown));
    } finally {
      setBusy(null);
    }
  };

  const refreshQr = async () => {
    if (!login) return;
    setLoginChecking(true);
    setError(null);
    try {
      const begin = await douyinApi.authBegin(true);
      setLogin({ ...login, begin });
      setLoginHint("二维码已刷新，请重新扫码。");
    } catch (unknown) {
      setError(describeDouyinError(unknown));
    } finally {
      setLoginChecking(false);
    }
  };

  const checkLogin = async () => {
    if (!login || loginChecking) return;
    setLoginChecking(true);
    setError(null);
    try {
      const result = await douyinApi.authComplete();
      if (result.loggedIn || result.status === "success") {
        const target =
          login.targetOpenId && login.targetName
            ? ({ openId: login.targetOpenId, nickname: login.targetName } as AccountRecord)
            : null;
        setLogin(null);
        setLoginHint("");
        onNotice("抖音登录成功");
        await afterLogin(target);
      } else {
        const wait = result.retryAfterSeconds > 0 ? `，约 ${result.retryAfterSeconds} 秒` : "";
        setLoginHint(`还没有确认（${result.status || "pending"}）${wait}。在抖音里点确认后再试。`);
      }
    } catch (unknown) {
      const message = describeDouyinError(unknown);
      setLoginHint(message);
    } finally {
      setLoginChecking(false);
    }
  };

  const requestLogout = () => {
    setConfirm({
      title: "退出当前抖音登录？",
      message: "退出后需要重新扫码才能读取运营数据。本地保存的账号资料不受影响。",
      confirmLabel: "退出登录",
      danger: true,
      action: async () => {
        await douyinApi.authLogout(true);
        setAuth(null);
        setProfile(null);
        setVideoList(null);
        await refresh(true);
        onNotice("已退出抖音登录");
      },
    });
  };

  const requestSwitch = (openId: string) => {
    const account = accountView?.accounts.find((item) => item.openId === openId);
    if (!account) return;
    setConfirm({
      title: `切换到「${account.nickname}」？`,
      message:
        "切换账号会先退出当前登录，然后用目标账号重新扫码。登录凭据由抖音 CLI 保存在 Windows 凭据保护里，本插件不保存 token。",
      confirmLabel: "退出并扫码",
      action: async () => {
        await douyinApi.authLogout(true);
        setAuth(null);
        setProfile(null);
        setVideoList(null);
        await startLogin(account);
      },
    });
  };

  const requestAdd = () => {
    if (!loggedIn) {
      void startLogin();
      return;
    }
    setConfirm({
      title: "添加另一个抖音账号？",
      message:
        "CLI 同一时间只保留一份登录态。添加账号会先退出当前登录，再扫码登录新账号；当前账号的公开资料仍会留在账号列表里。",
      confirmLabel: "退出并扫码",
      action: async () => {
        await douyinApi.authLogout(true);
        setAuth(null);
        setProfile(null);
        setVideoList(null);
        await startLogin();
      },
    });
  };

  const requestForget = (openId: string) => {
    const account = accountView?.accounts.find((item) => item.openId === openId);
    if (!account) return;
    setConfirm({
      title: `移除「${account.nickname}」的账号记录？`,
      message: "只删除本机保存的昵称、头像和抖音号记录，不影响抖音账号或当前登录态。",
      confirmLabel: "移除记录",
      danger: true,
      action: async () => {
        await douyinApi.forgetAccount(openId, true);
        setAccountView(await douyinApi.accounts());
        onNotice("已移除账号记录");
      },
    });
  };

  const openVideo = (shareUrl: string) => {
    void openUrl(shareUrl).catch(() => setError("无法打开作品链接。"));
  };

  const openGuide = () => {
    void openUrl(GUIDE_URL).catch(() => setError("无法打开安装指南。"));
  };

  const loggedIn = Boolean(auth?.loggedIn);

  // 自动刷新只在已登录且页面可见时跑；隐藏窗口不轮询，避免后台空转 CLI。
  useEffect(() => {
    const minutes = pluginSettings.autoRefreshMinutes;
    if (!loggedIn || minutes <= 0) return;
    const timer = window.setInterval(() => {
      if (document.hidden) return;
      void refresh(true);
    }, minutes * 60_000);
    return () => window.clearInterval(timer);
  }, [loggedIn, pluginSettings.autoRefreshMinutes, refresh]);

  return (
    <div className="douyin">
      <div className="douyin-toolbar">
        <div className="douyin-toolbar__status">
          <span className={`douyin-chip ${env?.installed ? "is-ok" : "is-warn"}`}>
            {env?.installed ? `CLI ${env.version ?? "已安装"}` : "CLI 未安装"}
          </span>
          <span className={`douyin-chip ${loggedIn ? "is-ok" : "is-idle"}`}>
            {loggedIn ? `已登录${profile ? ` · ${profile.nickname}` : ""}` : "未登录"}
          </span>
          {env?.installed && (
            <span className={`douyin-chip ${env.skillInstalled ? "is-ok" : "is-idle"}`}>
              {env.skillInstalled ? "Skill 已就绪" : "Skill 未检测到"}
            </span>
          )}
        </div>
        <div className="douyin-toolbar__actions">
          <button
            type="button"
            className={`douyin-button douyin-button--ghost${settingsOpen ? " is-active" : ""}`}
            aria-label="抖音运营设置"
            aria-expanded={settingsOpen}
            onClick={toggleSettings}
          >
            {settingsOpen ? "收起设置" : "设置"}
          </button>
          <button
            type="button"
            className="douyin-button douyin-button--ghost"
            onClick={() => void refresh()}
            disabled={loading || busy !== null}
          >
            {loading ? "正在读取…" : "刷新"}
          </button>
          {env?.installed && (
            <button
              type="button"
              className="douyin-button douyin-button--ghost"
              onClick={() => void checkUpdate()}
              disabled={busy === "update-check"}
            >
              {busy === "update-check" ? "检查中…" : "检查更新"}
            </button>
          )}
        </div>
      </div>

      {settingsOpen && (
        <div ref={settingsRef}>
          <DouyinPluginSettingsCard onClose={toggleSettings} />
        </div>
      )}

      {error && (
        <div className="douyin-banner douyin-banner--error" role="alert">
          <span>{error}</span>
          <button type="button" className="douyin-link" onClick={() => setError(null)}>
            知道了
          </button>
        </div>
      )}
      {notice && (
        <div className="douyin-banner douyin-banner--notice" role="status">
          <span>{notice}</span>
          <button type="button" className="douyin-link" onClick={() => setNotice(null)}>
            关闭
          </button>
        </div>
      )}
      {update?.updateAvailable && (
        <div className="douyin-banner douyin-banner--update">
          <span>
            发现新版本 {update.latestVersion}（当前 {update.currentVersion}）。Windows 暂不支持
            CLI 自升级，需要用官方安装脚本覆盖安装。
          </span>
          <button
            type="button"
            className="douyin-button"
            onClick={() => requestInstall("update")}
            disabled={busy === "update"}
          >
            {busy === "update" ? "更新中…" : "更新 CLI"}
          </button>
        </div>
      )}

      {!env && loading && <p className="douyin-loading">正在检测抖音 CLI…</p>}

      {env && !env.installed && (
        <section className="douyin-card douyin-install">
          <div className="douyin-install__body">
            <h2>安装抖音开放 CLI</h2>
            <p>
              用官方安装脚本装到当前用户目录：CLI 进 <code>%LOCALAPPDATA%</code>，配套 Skill 进
              <code>%USERPROFILE%\.agents\skills</code>。不需要管理员权限，也不需要 Node.js。
            </p>
            <ul className="douyin-points">
              <li>扫码登录后读取账号资料、作品与互动数据</li>
              <li>回复评论前必须二次确认，不静默执行写操作</li>
              <li>登录凭据由 CLI 保存在 Windows 注册表 + DPAPI，本插件只存公开资料</li>
            </ul>
          </div>
          <div className="douyin-install__actions">
            {supportsDouyinAutoInstall && (
            <button
              type="button"
              className="douyin-button douyin-button--primary"
              onClick={() => requestInstall("install")}
              disabled={busy === "install"}
            >
              {busy === "install" ? "正在安装…" : "安装 CLI"}
            </button>
            )}
            {!supportsDouyinAutoInstall && (
              <span className="douyin-muted">
                macOS 首版请按官方安装指南在终端手动安装 CLI 到 PATH 或 ~/.local/bin/douyin-open-cli，完成后重启或刷新检测；一键安装脚本仅支持 Windows。
              </span>
            )}
            <button type="button" className="douyin-button douyin-button--ghost" onClick={openGuide}>
              查看安装指南
            </button>
            <span className="douyin-muted">
              安装前会确认来源并校验脚本 SHA-256；来源或哈希不符时拒绝执行。
            </span>
          </div>
        </section>
      )}

      {env?.installed && !loggedIn && (
        <section className="douyin-card douyin-login-card">
          <div>
            <h2>登录抖音账号</h2>
            <p>
              用要运营的抖音账号扫码授权。登录后可以读取这个账号的资料、作品和评论；不会读取其他人的数据。
            </p>
            <p className="douyin-muted">
              登录凭据由抖音 CLI 保存（Windows 注册表 + DPAPI），本插件不保存 token。
            </p>
          </div>
          <div className="douyin-login-card__actions">
            <button
              type="button"
              className="douyin-button douyin-button--primary"
              onClick={() => void startLogin()}
              disabled={busy === "login"}
            >
              {busy === "login" ? "正在准备二维码…" : "扫码登录"}
            </button>
            {auth?.tokenExpired && <span className="douyin-warning">本地票据已过期，重新扫码即可。</span>}
          </div>
        </section>
      )}

      {loggedIn && profile && (
        <section className="douyin-card douyin-profile">
          <div className="douyin-profile__identity">
            <div className="douyin-avatar douyin-avatar--large">
              {profile.avatarUrl ? (
                <img src={profile.avatarUrl} alt="" referrerPolicy="no-referrer" />
              ) : (
                <span>{profile.nickname.slice(0, 1)}</span>
              )}
            </div>
            <div className="douyin-profile__text">
              <h2>{profile.nickname}</h2>
              <p className="douyin-muted">
                {profile.uniqueId ? `抖音号 ${profile.uniqueId}` : `短 ID ${profile.shortId ?? "未知"}`}
                {" · "}
                open_id {shorten(profile.openId)}
              </p>
              {profile.signature && <p className="douyin-profile__signature">{profile.signature}</p>}
              <p className="douyin-muted">登录有效期至 {formatExpiry(auth?.expiresAt ?? null)}</p>
            </div>
          </div>
          <div className="douyin-profile__stats">
            <Stat label="粉丝" value={profile.followerCount} />
            <Stat label="关注" value={profile.followingCount} />
            <Stat label="作品" value={profile.awemeCount} />
            <Stat label="获赞" value={profile.totalFavorited} />
          </div>
          <div className="douyin-profile__actions">
            <button type="button" className="douyin-button douyin-button--ghost" onClick={requestLogout}>
              退出登录
            </button>
          </div>
        </section>
      )}

      {env?.installed && (
        <DouyinAccountStrip
          view={accountView}
          busy={busy}
          onAdd={requestAdd}
          onSwitch={requestSwitch}
          onForget={requestForget}
        />
      )}

      {loggedIn && (
        <section className="douyin-card douyin-videos">
          <header className="douyin-card__head">
            <div>
              <h2>作品数据</h2>
              <p className="douyin-muted">
                点赞、评论、分享、收藏为 CLI 实际返回值；播放量官方未返回，面板不做估算。
              </p>
            </div>
            <button
              type="button"
              className="douyin-button douyin-button--ghost"
              onClick={() => void refresh()}
              disabled={loading}
            >
              刷新作品
            </button>
          </header>

          {videoList?.warning && <p className="douyin-warning">{videoList.warning}</p>}

          {!videoList ? (
            <p className="douyin-empty">正在读取作品…</p>
          ) : videoList.videos.length === 0 ? (
            <p className="douyin-empty">这个账号还没有可读取的作品。</p>
          ) : (
            <div className="douyin-video-list">
              {videoList.videos.map((video) => (
                <VideoRow
                  key={video.id}
                  video={video}
                  onComments={() => setCommentsVideo(video)}
                  onOpen={video.shareUrl ? () => openVideo(video.shareUrl as string) : null}
                />
              ))}
            </div>
          )}
        </section>
      )}

      {env?.installed && (
        <DouyinReplyProposals
          focusProposalId={focusProposalId}
          onFocusHandled={() => setFocusProposalId(null)}
          refreshKey={`${env.version ?? ""}:${loggedIn ? (profile?.openId ?? auth?.openId ?? "logged-in") : "out"}`}
          onNotice={(text) => {
            setNotice(text);
            onNotice(text);
          }}
          onError={(message) => setError(message)}
        />
      )}

      <p className="douyin-footnote">
        本插件通过官方 douyin-open-cli 读取数据；写操作只走「AI 回复提案」确认卡：必须由你在
        确认卡里核对账号、目标评论与回复全文并手动确认，后端才会发送并尝试回读；AI 只能读取或
        生成提案，不能确认或发送。登录凭据不在本插件中保存。
      </p>

      {login && (
        <div className="douyin-modal" role="presentation">
          <div className="douyin-modal__panel douyin-login" role="dialog" aria-modal="true">
            <h3>
              扫码登录抖音
              {login.targetName ? ` · 目标「${login.targetName}」` : ""}
            </h3>
            <p className="douyin-muted">
              请用抖音「扫一扫」扫描下方二维码，完成登录。在使用前请阅读{" "}
              <button
                type="button"
                className="douyin-link"
                onClick={() => void openUrl(CLI_TERMS_URL).catch(() => undefined)}
              >
                CLI 使用说明
              </button>
              ，完成后点下方「我已扫码，检查登录」。
            </p>
            {login.begin.qrDataUrl ? (
              <img className="douyin-qr" src={login.begin.qrDataUrl} alt="抖音登录二维码" />
            ) : (
              <p className="douyin-warning">
                二维码图片读取失败。可重新生成，或打开抖音 App 后重试。
              </p>
            )}
            {loginHint && <p className="douyin-login__hint">{loginHint}</p>}
            <p className="douyin-muted">
              {login.begin.expiresAt ? `二维码有效期至 ${formatExpiry(login.begin.expiresAt)}。` : ""}
              {login.begin.retryAfterSeconds > 0
                ? `如果仍提示等待，约 ${login.begin.retryAfterSeconds} 秒后再查。`
                : ""}
            </p>
            <div className="douyin-modal__actions">
              <button type="button" className="douyin-button" onClick={() => setLogin(null)}>
                取消
              </button>
              <button
                type="button"
                className="douyin-button douyin-button--ghost"
                onClick={() => void refreshQr()}
                disabled={loginChecking}
              >
                刷新二维码
              </button>
              <button
                type="button"
                className="douyin-button douyin-button--primary"
                onClick={() => void checkLogin()}
                disabled={loginChecking}
              >
                {loginChecking ? "正在检查…" : "我已扫码，检查登录"}
              </button>
            </div>
          </div>
        </div>
      )}

      {commentsVideo && (
        <DouyinCommentsDialog
          video={commentsVideo}
          onClose={() => setCommentsVideo(null)}
          onProposed={(proposal) => {
            setCommentsVideo(null);
            setFocusProposalId(proposal.id);
          }}
          onNotice={(text) => {
            setNotice(text);
            onNotice(text);
          }}
          onError={(message) => setError(message)}
        />
      )}

      {confirm && (
        <ConfirmDialog
          request={confirm}
          onCancel={() => setConfirm(null)}
          onError={(unknown) => setError(describeDouyinError(unknown))}
        />
      )}
    </div>
  );
}

function Stat({ label, value }: { label: string; value: number }) {
  return (
    <div className="douyin-stat">
      <strong>{formatCount(value)}</strong>
      <span>{label}</span>
    </div>
  );
}

function VideoRow({
  video,
  onComments,
  onOpen,
}: {
  video: Video;
  onComments: () => void;
  onOpen: (() => void) | null;
}) {
  return (
    <article className="douyin-video">
      <div className="douyin-video__cover">
        {video.coverUrl ? (
          <img src={video.coverUrl} alt="" referrerPolicy="no-referrer" />
        ) : (
          <span>🎬</span>
        )}
      </div>
      <div className="douyin-video__body">
        <h3>{video.title}</h3>
        <p className="douyin-muted">
          {formatDateFromSeconds(video.createTime)} · 作品 ID {video.id}
        </p>
        <div className="douyin-stats">
          <span>赞 {formatCount(video.diggCount)}</span>
          <span>评 {formatCount(video.commentCount)}</span>
          <span>分享 {formatCount(video.shareCount)}</span>
          <span>收藏 {formatCount(video.collectCount)}</span>
          <span title="抖音 CLI 当前没有返回播放量">播放 —</span>
        </div>
      </div>
      <div className="douyin-video__actions">
        <button type="button" className="douyin-button" onClick={onComments}>
          评论 {formatCount(video.commentCount)}
        </button>
        {onOpen && (
          <button type="button" className="douyin-button douyin-button--ghost" onClick={onOpen}>
            打开作品
          </button>
        )}
      </div>
    </article>
  );
}

function shorten(openId: string): string {
  if (openId.length <= 12) return openId;
  return `${openId.slice(0, 6)}…${openId.slice(-4)}`;
}
