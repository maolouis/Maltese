//! All reads in the collection loop use the same tab and the same login deadline.
use super::*;
use serde_json::Value;

const LOGIN_TIMEOUT: Duration = Duration::from_secs(120);
const LOGIN_POLL: Duration = Duration::from_secs(1);
const RISK_SETTLE: Duration = Duration::from_secs(3);
const RISK_POLL: Duration = Duration::from_millis(250);
pub(super) const LOGIN_MESSAGE: &str =
    "当前平台需先登录账号后再开始刷视频，请在专用浏览器完成扫码登录后重试。";
pub(super) const RISK_MESSAGE: &str =
    "检测到验证码、滑块或平台风控，已停止采集，请人工处理后重试。";

#[derive(Debug, PartialEq, Eq)]
pub(super) enum Decision {
    Allow,
    Wait,
    Stop(StopReason),
}

/// A missing/malformed result is never evidence of a signed-in user.
pub(super) fn decision(probe: &Value, elapsed: Duration) -> Decision {
    let hints = &probe["value"];
    let flag = |name: &str| probe[name] == true || hints[name] == true;
    if flag("captchaVisible") || flag("riskBanner") {
        return Decision::Stop(StopReason::RiskControl);
    }
    if elapsed >= LOGIN_TIMEOUT {
        return Decision::Stop(StopReason::LoginRequired);
    }
    if probe["loggedIn"] != true
        || hints["loggedIn"] == false
        || ["loginWall", "loginModal", "loginVisible", "loginButton", "redirected"]
            .iter()
            .any(|key| flag(key))
    {
        return Decision::Wait;
    }
    Decision::Allow
}

fn page_ready_state(probe: &Value) -> bool {
    matches!(probe["readyState"].as_str(), Some("complete") | Some("interactive"))
}

fn ready_for_read(probe: &Value, settled: &mut Option<(String, Instant)>, now: Instant) -> bool {
    let page = probe["pageId"].as_str().unwrap_or("");
    if decision(probe, Duration::ZERO) != Decision::Allow || !page_ready_state(probe) || page.is_empty() {
        *settled = None;
        return false;
    }
    if settled.as_ref().map_or(true, |(id, _)| id != page) {
        *settled = Some((page.to_owned(), now));
        return false;
    }
    settled.as_ref().is_some_and(|(_, since)| now.duration_since(*since) >= RISK_SETTLE)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn risk_banner_stops_immediately_and_login_walls_wait() {
        for platform in ["xiaohongshu", "douyin", "bilibili"] {
            let waiting = serde_json::json!({"loggedIn": false, "loginWall": true, "riskBanner": false});
            assert_eq!(decision(&waiting, Duration::ZERO), Decision::Wait, "{platform}");
            assert_eq!(decision(&waiting, LOGIN_TIMEOUT), Decision::Stop(StopReason::LoginRequired), "{platform}");
            let risk = serde_json::json!({"loggedIn": false, "loginWall": true, "riskBanner": true});
            assert_eq!(decision(&risk, Duration::ZERO), Decision::Stop(StopReason::RiskControl), "{platform}");
        }
    }

    #[test]
    fn douyin_probe_contract_checks_header_self_avatar_and_gate_decisions() {
        let script = crate::video::adapter::adapter_for(Platform::Douyin).login_probe_script("null");
        assert!(script.contains("Only the signed-in user's controls count, never an author's avatar."));
        assert!(script.contains("#douyin-header a[href*=\"/user/self\"] img"));
        assert!(script.contains("[data-e2e=\"live-avatar\"]"));

        // 未登录（无登录墙但探针未看到本人头像）必须保持 Wait，不得放行。
        let guest_no_wall = serde_json::json!({
            "loggedIn": false,
            "loginWall": false,
            "loginButton": false,
            "captchaVisible": false,
            "riskBanner": false,
            "readyState": "complete",
            "pageId": "https://www.douyin.com/jingxuan|1"
        });
        assert_eq!(decision(&guest_no_wall, Duration::ZERO), Decision::Wait);

        // 已登录探针（无登录墙、无风控）允许进入就绪等待并放行。
        let signed_in = serde_json::json!({
            "loggedIn": true,
            "loginWall": false,
            "loginButton": false,
            "captchaVisible": false,
            "riskBanner": false,
            "readyState": "complete",
            "pageId": "https://www.douyin.com/jingxuan|1"
        });
        assert_eq!(decision(&signed_in, Duration::ZERO), Decision::Allow);
    }

    #[test]
    fn delayed_risk_prevents_read_and_navigation() {
        let start = Instant::now();
        let mut settled = None;
        let mut probe = serde_json::json!({"loggedIn":true,"readyState":"loading","pageId":"feed|1"});
        assert!(!ready_for_read(&probe, &mut settled, start));
        probe["readyState"] = "complete".into();
        assert!(!ready_for_read(&probe, &mut settled, start + Duration::from_millis(500)));
        assert!(!ready_for_read(&probe, &mut settled, start + Duration::from_millis(2500)));
        probe["captchaVisible"] = true.into();
        assert_eq!(decision(&probe, Duration::from_millis(2500)), Decision::Stop(StopReason::RiskControl));
        probe["captchaVisible"] = false.into();
        probe["pageId"] = "detail|2".into();
        assert!(!ready_for_read(&probe, &mut settled, start + Duration::from_secs(4)));
        assert!(ready_for_read(&probe, &mut settled, start + Duration::from_secs(7)));
    }

    #[test]
    fn interactive_ready_state_allows_signed_in_after_settle_and_blocks_unsafe_states() {
        let start = Instant::now();
        let mut settled = None;
        let mut probe = serde_json::json!({
            "loggedIn": true,
            "loginWall": false,
            "captchaVisible": false,
            "riskBanner": false,
            "readyState": "interactive",
            "pageId": "https://www.douyin.com/jingxuan|100"
        });
        assert!(!ready_for_read(&probe, &mut settled, start));
        assert!(settled.is_some());
        assert!(!ready_for_read(&probe, &mut settled, start + Duration::from_secs(2)));
        assert!(ready_for_read(&probe, &mut settled, start + Duration::from_secs(3)));

        // interactive -> complete on the same pageId keeps the settle window without resetting.
        probe["readyState"] = "complete".into();
        assert!(ready_for_read(&probe, &mut settled, start + Duration::from_secs(3)));

        // Unsafe states must reset settled and never pass ready_for_read even at interactive/complete.
        for (field, value) in [
            ("loggedIn", serde_json::json!(false)),
            ("loginWall", serde_json::json!(true)),
            ("captchaVisible", serde_json::json!(true)),
            ("riskBanner", serde_json::json!(true)),
            ("readyState", serde_json::json!("loading")),
        ] {
            let mut s = Some(("https://www.douyin.com/jingxuan|100".to_string(), start));
            let mut bad = probe.clone();
            bad["readyState"] = "interactive".into();
            bad[field] = value;
            assert!(!ready_for_read(&bad, &mut s, start + Duration::from_secs(5)), "{field}");
            assert!(s.is_none(), "{field} must clear settle state");
        }
    }
}

pub(super) fn profile_id(value: Option<&str>) -> Option<&str> {
    value.map(str::trim).filter(|id| {
        !id.is_empty() && !id.eq_ignore_ascii_case("guest") && !id.eq_ignore_ascii_case("temp")
    })
}

pub(super) struct LoginGate<'a> {
    pub engine: &'a Arc<SessionEngine>,
    pub app: &'a AppHandle,
    pub adapter: &'static dyn PlatformAdapter,
    pub run_id: u64,
    pub session_id: &'a str,
}

impl LoginGate<'_> {
    pub fn active(&self) -> bool {
        !self.engine.stop.load(Ordering::SeqCst)
            && self.engine.run_id.load(Ordering::SeqCst) == self.run_id
    }

    fn update(&self, logged_in: bool, nickname: &str) -> Result<(), ()> {
        let account_id = {
            let mut state = lock_state(&self.engine.state);
            if !self.active() || state.session_id != self.session_id {
                return Err(());
            }
            if state.logged_in == Some(logged_in) {
                return Ok(());
            }
            let phase = if logged_in { Phase::Collecting } else { Phase::AwaitingLogin };
            if state.phase != phase && !try_transition(&mut state.phase, phase, &mut 0) {
                return Err(());
            }
            state.logged_in = Some(logged_in);
            state.waiting_for_browser = false;
            if state.platform == Platform::Xiaohongshu {
                state.xhs_login_known = true;
                state.xhs_login_ok = logged_in;
                state.xhs_login_name = if logged_in { nickname.to_owned() } else { String::new() };
            }
            state.account_id.clone()
        };
        if let Some(id) = account_id {
            if let Ok(mut accounts) = self.engine.accounts.lock() {
                if logged_in {
                    let _ = accounts.mark_ready(&id);
                } else {
                    let _ = accounts.mark_login_started(&id);
                }
            }
        }
        self.engine.log_event(
            Some(self.session_id),
            Some(ChannelType::Cdp),
            "info",
            if logged_in { "LOGIN_CONFIRMED" } else { "AWAITING_LOGIN" },
            format!("platform={} loggedIn={logged_in}", self.adapter.id().as_str()),
        );
        let _ = self.app.emit("video-session-updated", self.engine.snapshot());
        Ok(())
    }

    /// 仅探测一次当前访问态（供跳走/超时分支先仲裁风控或登录墙，避免被误计成普通失败）。
    pub async fn probe_access(&self, cdp: &mut CdpSession) -> Result<(), ()> {
        if !self.active() {
            return Err(());
        }
        let observation = self.adapter.login_probe_script("null");
        let probe = cdp
            .evaluate(&observation, EVALUATE_TIMEOUT)
            .await
            .unwrap_or(Value::Null);
        if !self.active() {
            return Err(());
        }
        match decision(&probe, Duration::ZERO) {
            Decision::Stop(reason) => {
                self.engine.stop_for_access(self.app, self.run_id, reason);
                Err(())
            }
            Decision::Wait => {
                self.update(false, "")?;
                Ok(())
            }
            Decision::Allow => Ok(()),
        }
    }

    /// Only the probe runs while waiting. Do not navigate, scroll, or consume candidates.
    pub async fn read(&self, cdp: &mut CdpSession, script: &str) -> Result<Value, ()> {
        let observation = self.adapter.login_probe_script("null");
        let started = Instant::now();
        let mut settled: Option<(String, Instant)> = None;
        loop {
            if !self.active() {
                return Err(());
            }
            if !self.engine.browser_alive_for_run(self.run_id) {
                self.engine.terminate_run_with_reason(
                    self.app,
                    self.run_id,
                    StopReason::BrowserClosed,
                    "BROWSER_CLOSED",
                    "小狗专用浏览器已关闭，本轮已经停止。",
                    false,
                );
                return Err(());
            }
            let remaining = LOGIN_TIMEOUT.saturating_sub(started.elapsed());
            let mut probe = if remaining.is_zero() {
                Value::Null
            } else {
                cdp.evaluate(&observation, EVALUATE_TIMEOUT.min(remaining))
                    .await
                    .unwrap_or(Value::Null)
            };
            if !self.active() {
                return Err(());
            }
            match decision(&probe, started.elapsed()) {
                Decision::Allow => {
                    let page = probe["pageId"].as_str().unwrap_or("").to_owned();
                    if ready_for_read(&probe, &mut settled, Instant::now()) {
                        // Recheck risk and document identity in the same evaluation as the read.
                        let expected = serde_json::to_string(&page).unwrap_or_default();
                        let guarded = format!("(`${{location.href}}|${{performance.timeOrigin}}` === {expected} ? ({script}) : null)");
                        let expression = self.adapter.login_probe_script(&guarded);
                        probe = cdp.evaluate(&expression, EVALUATE_TIMEOUT.min(remaining)).await.unwrap_or(Value::Null);
                        if !self.active() { return Err(()); }
                        if let Decision::Stop(reason) = decision(&probe, started.elapsed()) {
                            self.engine.stop_for_access(self.app, self.run_id, reason);
                            return Err(());
                        }
                        if decision(&probe, started.elapsed()) == Decision::Allow
                            && page_ready_state(&probe)
                            && probe["pageId"].as_str() == Some(page.as_str())
                        {
                            self.update(true, probe["nickname"].as_str().unwrap_or(""))?;
                            return Ok(probe["value"].take());
                        }
                        settled = None;
                    }
                    tokio::time::sleep(RISK_POLL).await;
                }
                Decision::Wait => {
                    settled = None;
                    self.update(false, "")?;
                    tokio::time::sleep(LOGIN_POLL.min(LOGIN_TIMEOUT.saturating_sub(started.elapsed()))).await;
                }
                Decision::Stop(reason) => {
                    self.engine.stop_for_access(self.app, self.run_id, reason);
                    return Err(());
                }
            }
        }
    }
}

impl SessionEngine {
    pub(super) fn stop_for_access(self: &Arc<Self>, app: &AppHandle, run_id: u64, reason: StopReason) {
        let (code, message) = if reason == StopReason::RiskControl {
            ("RISK_CONTROL", RISK_MESSAGE)
        } else {
            ("LOGIN_REQUIRED", LOGIN_MESSAGE)
        };
        self.terminate_run_with_reason(app, run_id, reason, code, message, false);
    }
}
