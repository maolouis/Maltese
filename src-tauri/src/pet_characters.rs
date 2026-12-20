//! Native port of the character/action selection config in `src/petCharacters.ts`.
//!
//! The asset pools live under `assets/pets` (`chars/xiaobai`, `chars/xiaojimao`,
//! `chars/shared`, plus the small `stickers` and `legacy` extras). Single-dog
//! characters only play their own pool; `shared` dual-dog frames are reserved for
//! the `duo` character (filtered by the T-18 emotion tables in
//! `src/petDuoEmotionTags.ts`). Missing actions fall back along the same chain as
//! the frontend and ultimately to Xiaobai's idle frames.
#![allow(dead_code)]
use crate::{geometry_authority::ActionBox, pet_asset_catalog::Catalog};
use std::{
    collections::{BTreeMap, HashSet},
    path::{Path, PathBuf},
    time::Duration,
};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PetCharacter {
    Xiaobai,
    Xiaojimao,
    Duo,
}

impl PetCharacter {
    pub fn parse(value: &str) -> Option<Self> {
        match value.trim() {
            "xiaobai" => Some(Self::Xiaobai),
            "xiaojimao" => Some(Self::Xiaojimao),
            "duo" => Some(Self::Duo),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Xiaobai => "xiaobai",
            Self::Xiaojimao => "xiaojimao",
            Self::Duo => "duo",
        }
    }
}

/// 界面状态 -> LineDogPet 动作目录名（与 `STATE_TO_ACTION` 一致）。
pub fn state_to_action(state: &str) -> &'static str {
    match state {
        "idle" => "idle",
        "resting" => "relax",
        "listening" => "peek",
        "working" => "work",
        "attention" => "paper",
        "pet" => "pet",
        "eating" => "eat",
        "pickup" => "pickup",
        "scared" => "scared",
        "sleeping" => "sleep",
        "celebrate" => "hop",
        "happy" => "happy",
        "relax" => "relax",
        "chin" => "chin",
        "spin" => "spin",
        "play" => "play",
        "hide" => "hide",
        "chase" => "chase",
        "peek" => "peek",
        "angry" => "angry",
        "cry" => "cry",
        "love" => "love",
        "ride" => "ride",
        "bath" => "bath",
        "costume" => "costume",
        _ => "idle",
    }
}

/// 动作缺素材时的视觉近似回退链（与 `ACTION_FALLBACK` 一致）。
pub fn action_fallback(action: &str) -> &'static [&'static str] {
    match action {
        "happy" => &["idle"],
        "pet" => &["happy", "idle"],
        "chin" => &["groom", "happy", "idle"],
        "pickup" => &["hop", "happy", "idle"],
        "spin" => &["play", "happy", "idle"],
        "hop" => &["happy", "idle"],
        "sleep" => &["idle"],
        "deep" => &["sleep", "idle"],
        "walk" => &["idle"],
        "chase" => &["walk", "idle"],
        "scared" => &["nervous", "idle"],
        "nervous" => &["scared", "idle"],
        "relax" => &["groom", "idle"],
        "groom" => &["relax", "idle"],
        "eat" => &["happy", "idle"],
        "paper" => &["work", "idle"],
        "work" => &["idle"],
        "peek" => &["play", "idle"],
        "play" => &["happy", "idle"],
        "hide" => &["scared", "idle"],
        "angry" => &["nervous", "scared", "idle"],
        "cry" => &["scared", "nervous", "idle"],
        "love" => &["pet", "happy", "idle"],
        "ride" => &["play", "walk", "idle"],
        "bath" => &["relax", "idle"],
        "costume" => &["happy", "idle"],
        "idle" => &[],
        _ => &[],
    }
}

/// 招牌动作固定播指定池里的那一张（与 `FIXED_SHARED_FILES` 一致；同框条目对单角色已停用）。
fn fixed_shared_entry(action: &str) -> Option<(&'static str, &'static str)> {
    match action {
        "pickup" => Some(("shared", "举起来.gif")),
        "spin" => Some(("shared", "转圈.gif")),
        "chase" => Some(("xiaojimao", "狂奔.gif")),
        _ => None,
    }
}

/// 双狗同框帧的情绪标签（与 `petDuoEmotionTags.ts` 的 `duoFrameEmotions` 一致）。
pub fn duo_frame_emotions(action: &str, file_name: &str) -> &'static [&'static str] {
    if let Some(overridden) = duo_frame_override(action, file_name) {
        return overridden;
    }
    if matches!(
        (action, file_name),
        ("angry", "p11-6.gif") | ("idle", "打你.gif") | ("idle", "瞪你.gif")
    ) {
        return &[];
    }
    duo_action_default_emotions(action)
}

fn duo_action_default_emotions(action: &str) -> &'static [&'static str] {
    match action {
        "angry" | "idle" => &[],
        "deep" => &["comfort", "calm"],
        "eat" | "happy" | "love" => &["happy"],
        "hide" => &["playful"],
        "hop" => &["happy", "playful"],
        "nervous" | "pet" | "pickup" => &["comfort"],
        "play" => &["playful", "calm"],
        "relax" | "sleep" => &["calm"],
        "ride" => &["playful", "happy"],
        "scared" => &["scared"],
        "spin" => &["playful"],
        "walk" => &["playful"],
        _ => &[],
    }
}

fn duo_frame_override(action: &str, file_name: &str) -> Option<&'static [&'static str]> {
    Some(match (action, file_name) {
        // idle：35 张混放，逐张标注。
        ("idle", "normal1.gif") => &["happy"],
        ("idle", "normal2.gif") => &["happy", "playful"],
        ("idle", "normal6.gif") => &["comfort"],
        ("idle", "ok.gif") => &["calm"],
        ("idle", "p2-5.gif") => &["playful"],
        ("idle", "p23-8.gif") => &["comfort"],
        ("idle", "p31-8.gif") => &["comfort"],
        ("idle", "p32-5.gif") => &["playful"],
        ("idle", "p7-7.gif") => &["calm"],
        ("idle", "p7-8.gif") => &["happy"],
        ("idle", "sp-supp-202301-1.gif") => &["comfort"],
        ("idle", "会好的.gif") => &["comfort", "sad"],
        ("idle", "吃药.gif") => &["comfort", "sad"],
        ("idle", "吹风.gif") => &["calm"],
        ("idle", "吹风_2.gif") => &["calm", "comfort"],
        ("idle", "干杯.gif") => &["happy"],
        ("idle", "好朋友.gif") => &["comfort"],
        ("idle", "欢呼.gif") => &["happy"],
        ("idle", "扯扯脸.gif") => &["playful"],
        ("idle", "打你.gif") => &[],
        ("idle", "摸头.gif") => &["comfort"],
        ("idle", "摸摸.gif") => &["comfort"],
        ("idle", "摸摸_2.gif") => &["comfort"],
        ("idle", "摸肚肚.gif") => &["comfort"],
        ("idle", "理我.gif") => &["comfort"],
        ("idle", "瞪你.gif") => &[],
        ("idle", "蹭蹭.gif") => &["happy"],
        ("idle", "蹭蹭_2.gif") => &["comfort"],
        ("idle", "郁闷_2.gif") => &["sad", "comfort"],
        ("idle", "烟花.gif") => &["happy"],
        ("idle", "飞机.gif") => &["playful", "happy"],
        ("idle", "咬你.gif") => &["comfort", "calm"],
        ("idle", "咬你_2.gif") => &["playful"],
        ("idle", "咬咬.gif") => &["playful"],
        ("idle", "拽你.gif") => &["playful"],
        // happy 目录里夹着几张「受伤 / 陪伴 / 玩闹」画面。
        ("happy", "normal2.gif") => &["happy", "playful"],
        ("happy", "normal6.gif") => &["comfort", "playful"],
        ("happy", "p14-8.gif") => &["sad"],
        ("happy", "p30-8.gif") => &["comfort"],
        ("happy", "p31-6.gif") => &["comfort"],
        ("happy", "sp-xinchun-6.gif") => &["happy", "playful"],
        ("happy", "嘿嘿.gif") => &["happy", "playful"],
        ("happy", "牵手.gif") => &["comfort"],
        ("happy", "耶.gif") => &["happy", "playful"],
        // hide 里 `别看_2` 按「害怕」单一标注。
        ("hide", "别看_2.gif") => &["scared"],
        // pet 里带爱心的帧只归 happy；抱抱 / 戳戳 / 揉脸保留 comfort。
        ("pet", "love2.gif") => &["happy"],
        ("pet", "love3.gif") => &["happy"],
        ("pet", "normal3.gif") => &["happy"],
        ("pet", "p16-5.gif") => &["happy"],
        ("pet", "p19-8.gif") => &["playful"],
        ("pet", "p24-2.gif") => &["happy"],
        ("pet", "p25-4.gif") => &["happy"],
        ("pet", "p26-27-5.gif") => &["happy", "playful"],
        ("pet", "p30-5.gif") => &["happy"],
        ("pet", "p31-4.gif") => &["happy"],
        ("pet", "sp-comic-1.gif") => &["happy"],
        ("pet", "sp-comic-2.gif") => &["playful"],
        ("pet", "sp-supp-202301-8.gif") => &["comfort"],
        ("pet", "戳戳.gif") => &["comfort", "playful"],
        ("pet", "戳戳_2.gif") => &["comfort", "playful"],
        ("pet", "揉揉脸.gif") => &["comfort", "playful"],
        ("pet", "贴贴_3.gif") => &["comfort", "calm"],
        ("pet", "贴贴_4.gif") => &["happy"],
        ("pet", "贴贴_6.gif") => &["happy"],
        // pickup / relax / walk 里的动作语义和目录不完全一致。
        ("pickup", "拉耳朵.gif") => &["playful"],
        ("pickup", "起飞.gif") => &["playful", "happy"],
        ("relax", "kiss2.gif") => &["comfort"],
        ("relax", "p33-8.gif") => &["calm", "comfort"],
        ("relax", "sp-xinchun-8.gif") => &["happy"],
        ("relax", "撑住.gif") => &["comfort"],
        ("relax", "趴趴_2.gif") => &["happy"],
        ("relax", "躺躺.gif") => &["comfort", "calm"],
        ("walk", "normal5.gif") => &["playful", "happy"],
        ("walk", "啦啦啦.gif") => &["playful", "happy"],
        ("walk", "一起走.gif") => &["playful", "happy"],
        _ => return None,
    })
}

/// 界面状态 -> 同框情绪（与 `STATE_DUO_EMOTIONS` 一致；`None` 表示回退单角色帧）。
pub fn duo_emotion_for_state(state: &str) -> Option<&'static str> {
    match state {
        "idle" | "resting" | "listening" | "working" | "attention" | "sleeping" | "relax"
        | "bath" => Some("calm"),
        "pet" | "pickup" | "chin" => Some("comfort"),
        "eating" | "celebrate" | "happy" | "love" | "costume" => Some("happy"),
        "scared" => Some("scared"),
        "spin" | "play" | "hide" | "chase" | "peek" | "ride" => Some("playful"),
        "cry" => Some("sad"),
        "angry" => None,
        _ => None,
    }
}

/// A selected frame: its asset pool, action bucket (for the action-wide union)
/// and concrete source file.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FrameRef {
    pub pool: String,
    pub action: String,
    pub path: PathBuf,
}

impl FrameRef {
    /// `DogSlot.action_box_key` for this pool action.
    pub fn box_key(&self) -> String {
        action_box_key(&self.pool, &self.action)
    }
}

pub fn action_box_key(pool: &str, action: &str) -> String {
    fn clean(value: &str) -> String {
        let mut out = String::new();
        for character in value.chars() {
            let lowered = character.to_ascii_lowercase();
            if lowered.is_ascii_lowercase()
                || lowered.is_ascii_digit()
                || lowered == '_'
                || lowered == '-'
            {
                out.push(lowered);
            } else {
                out.push('_');
            }
        }
        let trimmed = out.trim_matches('_').to_string();
        if trimmed.is_empty() {
            "idle".to_string()
        } else {
            trimmed
        }
    }
    format!("{}:{}", clean(pool), clean(action))
}

/// Decoded clip for one selected action frame, with its stable action box.
pub struct LoadedClip {
    pub frames: Vec<crate::pet_asset_catalog::Frame>,
    pub delays: Vec<Duration>,
    /// Union mapped into decoded frame space.
    pub source_bounds: crate::geometry_authority::Rect,
    /// Action-wide union in DIP relative to the pet canvas anchor.
    pub action_box: ActionBox,
    pub box_key: String,
    pub pool: String,
    pub action: String,
}

pub struct PetLibrary {
    pub pools: BTreeMap<String, Catalog>,
    #[cfg(test)]
    pub(crate) test_gate: Option<std::sync::Arc<TestGate>>,
}

#[cfg(test)]
pub struct TestGate {
    state: std::sync::Mutex<(usize, bool)>,
    cv: std::sync::Condvar,
}

#[cfg(test)]
impl TestGate {
    pub fn closed() -> std::sync::Arc<Self> {
        std::sync::Arc::new(Self {
            state: std::sync::Mutex::new((0, false)),
            cv: std::sync::Condvar::new(),
        })
    }
    /// Called on the loader thread: announce entry once and block until opened.
    pub fn pass(&self) {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        state.0 += 1;
        self.cv.notify_all();
        while !state.1 {
            state = self.cv.wait(state).unwrap_or_else(|e| e.into_inner());
        }
    }
    pub fn wait_entered(&self, timeout: Duration) -> bool {
        let deadline = std::time::Instant::now() + timeout;
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        while state.0 == 0 {
            let now = std::time::Instant::now();
            if now >= deadline {
                return false;
            }
            let (guard, _) = self
                .cv
                .wait_timeout(state, deadline.saturating_duration_since(now))
                .unwrap_or_else(|e| e.into_inner());
            state = guard;
        }
        true
    }
    pub fn open(&self) {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        state.1 = true;
        self.cv.notify_all();
    }
}

fn file_name_of(path: &Path) -> String {
    path.file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default()
}

impl PetLibrary {
    pub fn load(root: &Path) -> Result<Self, String> {
        let mut pools = BTreeMap::new();
        let chars = root.join("chars");
        for name in ["xiaobai", "xiaojimao", "shared"] {
            let catalog = Catalog::load(&chars.join(name)).map_err(|e| format!("{name}: {e}"))?;
            pools.insert(name.to_string(), catalog);
        }
        // Extra pools exactly mirror the generated `petCharacterAssets.generated.*.ts`
        // manifests (only the content-unique sticker files and the legacy rest.gif).
        let sticker_entries: &[(&str, &[&str])] = &[
            ("eating", &["stickers/weibo/eat/p16-3.gif"]),
            (
                "happy",
                &[
                    "stickers/weibo/happy/p15-9.gif",
                    "stickers/weibo/happy/p16-8.gif",
                    "stickers/weibo/happy/p28-7.gif",
                    "stickers/weibo/happy/sp-xinchun-1.gif",
                ],
            ),
            ("pet", &["stickers/weibo/pet/p11-7.gif"]),
            (
                "scared",
                &[
                    "stickers/weibo/nervous/p15-2.gif",
                    "stickers/weibo/scared/p2-teaser-7.gif",
                ],
            ),
            ("sleeping", &["stickers/weibo/sleep/p21-1.gif"]),
        ];
        let mut stickers = BTreeMap::new();
        for (action, relatives) in sticker_entries {
            let paths: Vec<PathBuf> = relatives
                .iter()
                .map(|relative| root.join(relative))
                .filter(|path| path.is_file())
                .collect();
            if !paths.is_empty() {
                stickers.insert((*action).to_string(), paths);
            }
        }
        pools.insert("stickers".to_string(), Catalog::from_actions(stickers));
        let mut legacy = BTreeMap::new();
        let rest = root.join("rest.gif");
        if rest.is_file() {
            legacy.insert("relax".to_string(), vec![rest]);
        }
        pools.insert("legacy".to_string(), Catalog::from_actions(legacy));
        Ok(Self {
            pools,
            #[cfg(test)]
            test_gate: None,
        })
    }

    fn frames_for_pool_action(&self, pool: &str, action: &str) -> Vec<FrameRef> {
        let Some(catalog) = self.pools.get(pool) else {
            return Vec::new();
        };
        let Some(paths) = catalog.actions.get(action) else {
            return Vec::new();
        };
        paths
            .iter()
            .map(|path| FrameRef {
                pool: pool.to_string(),
                action: action.to_string(),
                path: path.clone(),
            })
            .collect()
    }

    fn fixed_shared_frame(&self, action: &str, character: PetCharacter) -> Option<FrameRef> {
        let (entry_character, file_name) = fixed_shared_entry(action)?;
        // 双狗同框的招牌图（举起来/转圈）不再给单角色用，只保留角色专属招牌图。
        if entry_character == "shared" || entry_character != character.as_str() {
            return None;
        }
        let frames = self.frames_for_pool_action(entry_character, action);
        frames
            .into_iter()
            .find(|frame| file_name_of(&frame.path) == file_name)
    }

    fn collect_frames(&self, character: PetCharacter, action: &str) -> Vec<FrameRef> {
        if character == PetCharacter::Duo {
            return Vec::new();
        }
        let pool = character.as_str();
        let Some(catalog) = self.pools.get(pool) else {
            return Vec::new();
        };
        for candidate in std::iter::once(action).chain(action_fallback(action).iter().copied()) {
            if catalog
                .actions
                .get(candidate)
                .is_some_and(|paths| !paths.is_empty())
            {
                return self.frames_for_pool_action(pool, candidate);
            }
        }
        Vec::new()
    }

    fn extra_pool_frames(&self, character: PetCharacter, action: &str) -> Vec<FrameRef> {
        if character == PetCharacter::Duo {
            return Vec::new();
        }
        let mut frames = Vec::new();
        for pool in ["stickers", "legacy"] {
            frames.extend(self.frames_for_pool_action(pool, action));
        }
        frames
    }

    fn shared_frames_for_emotion(&self, emotion: &str, preferred: Option<&str>) -> Vec<FrameRef> {
        let frames_in_action = |action: &str| -> Vec<FrameRef> {
            let Some(catalog) = self.pools.get("shared") else {
                return Vec::new();
            };
            let Some(paths) = catalog.actions.get(action) else {
                return Vec::new();
            };
            paths
                .iter()
                .filter(|path| {
                    duo_frame_emotions(action, &file_name_of(path)).contains(&emotion)
                })
                .map(|path| FrameRef {
                    pool: "shared".to_string(),
                    action: action.to_string(),
                    path: path.clone(),
                })
                .collect()
        };
        if let Some(preferred) = preferred {
            let found = frames_in_action(preferred);
            if !found.is_empty() {
                return found;
            }
        }
        let actions: Vec<String> = self
            .pools
            .get("shared")
            .map(|catalog| catalog.actions.keys().cloned().collect())
            .unwrap_or_default();
        let mut picked = Vec::new();
        let mut seen = HashSet::new();
        for action in actions {
            for frame in frames_in_action(&action) {
                if seen.insert(frame.path.clone()) {
                    picked.push(frame);
                }
            }
        }
        picked
    }

    fn safe_default_frames(&self) -> Vec<FrameRef> {
        let calm = self.shared_frames_for_emotion("calm", None);
        if !calm.is_empty() {
            return calm;
        }
        let xiaobai_idle = self.frames_for_pool_action("xiaobai", "idle");
        if !xiaobai_idle.is_empty() {
            return xiaobai_idle;
        }
        self.frames_for_pool_action("xiaojimao", "idle")
    }

    fn select_duo_frames(&self, action: &str, emotion: Option<&str>) -> Vec<FrameRef> {
        if let Some(emotion) = emotion {
            let shared = self.shared_frames_for_emotion(emotion, Some(action));
            if !shared.is_empty() {
                return shared;
            }
        }
        for pool in ["xiaobai", "xiaojimao"] {
            let frames = self.frames_for_pool_action(pool, action);
            if !frames.is_empty() {
                return frames;
            }
        }
        self.safe_default_frames()
    }

    /// Ordered candidate frames for a character and UI state, mirroring
    /// `characterFramePaths` before sampling.
    pub fn select_frames(&self, character: PetCharacter, state: &str) -> Vec<FrameRef> {
        let action = state_to_action(state);
        if let Some(fixed) = self.fixed_shared_frame(action, character) {
            let mut frames = vec![fixed];
            frames.extend(self.collect_frames(character, action).into_iter().take(2));
            return frames;
        }
        if character == PetCharacter::Duo {
            return self.select_duo_frames(action, duo_emotion_for_state(state));
        }
        let mut own = self.collect_frames(character, action);
        own.extend(self.extra_pool_frames(character, action));
        let mut seen = HashSet::new();
        let mut deduped = Vec::with_capacity(own.len());
        for frame in own {
            if seen.insert(frame.path.clone()) {
                deduped.push(frame);
            }
        }
        if !deduped.is_empty() {
            return deduped;
        }
        let xiaobai = self.collect_frames(PetCharacter::Xiaobai, action);
        if !xiaobai.is_empty() {
            return xiaobai;
        }
        self.collect_frames(PetCharacter::Xiaobai, "idle")
    }

    pub fn select_primary(&self, character: PetCharacter, state: &str) -> Result<FrameRef, String> {
        self.select_frames(character, state)
            .into_iter()
            .next()
            .ok_or_else(|| format!("no frames selected for {} / {state}", character.as_str()))
    }

    /// Scan/transfer the selected frame's animation and its action-wide union box.
    pub fn load_clip(&mut self, frame: &FrameRef) -> Result<LoadedClip, String> {
        #[cfg(test)]
        if let Some(gate) = self.test_gate.clone() {
            gate.pass();
        }
        let pool = self
            .pools
            .get_mut(&frame.pool)
            .ok_or_else(|| format!("unknown asset pool {}", frame.pool))?;
        let (source_bounds, animation) = pool.take_for_action(&frame.action, &frame.path)?;
        let bounds = pool.action_bounds(&frame.action)?;
        let action_box = ActionBox::new(
            f64::from(bounds.x),
            f64::from(bounds.y),
            f64::from(bounds.width),
            f64::from(bounds.height),
        )
        .ok_or("invalid action box")?;
        let delays = animation
            .frames
            .iter()
            .map(|f| Duration::from_millis(u64::from(f.delay_ms.max(10))))
            .collect();
        Ok(LoadedClip {
            frames: animation.frames,
            delays,
            source_bounds,
            action_box,
            box_key: frame.box_key(),
            pool: frame.pool.clone(),
            action: frame.action.clone(),
        })
    }
}

#[cfg(test)]
pub(crate) mod test_support {
    use super::*;

    pub fn write_png(
        path: &Path,
        width: u32,
        height: u32,
        opaque: Option<(u32, u32, u32, u32)>,
    ) -> Result<(), String> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        let mut image = image::RgbaImage::from_pixel(width, height, image::Rgba([0, 0, 0, 0]));
        if let Some((x, y, w, h)) = opaque {
            for yy in y..(y + h).min(height) {
                for xx in x..(x + w).min(width) {
                    image.put_pixel(xx, yy, image::Rgba([255, 255, 255, 255]));
                }
            }
        }
        image.save(path).map_err(|e| e.to_string())
    }

    /// Tiny multi-character fixture used by the native window loader tests.
    /// Every action box is at least `MIN_SLOT_EDGE` (8px) on both axes.
    pub fn fixture_library(root: &Path) -> Result<PetLibrary, String> {
        write_png(&root.join("chars/xiaobai/idle/idle.png"), 10, 10, Some((0, 0, 10, 10)))?;
        write_png(&root.join("chars/xiaobai/happy/happy.png"), 20, 20, Some((6, 6, 10, 10)))?;
        write_png(&root.join("chars/xiaobai/pet/pet.png"), 12, 12, Some((0, 0, 12, 12)))?;
        write_png(&root.join("chars/xiaojimao/idle/ji.png"), 14, 14, Some((2, 3, 10, 10)))?;
        write_png(&root.join("chars/xiaojimao/sleep/zz.png"), 14, 14, Some((4, 4, 10, 10)))?;
        write_png(&root.join("chars/shared/idle/s1.png"), 14, 14, Some((2, 2, 10, 10)))?;
        write_png(&root.join("chars/shared/sleep/s2.png"), 14, 14, Some((1, 1, 10, 10)))?;
        PetLibrary::load(root)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const ALL_STATES: &[&str] = &[
        "idle",
        "resting",
        "listening",
        "working",
        "attention",
        "pet",
        "eating",
        "pickup",
        "scared",
        "sleeping",
        "celebrate",
        "happy",
        "relax",
        "chin",
        "spin",
        "play",
        "hide",
        "chase",
        "peek",
        "angry",
        "cry",
        "love",
        "ride",
        "bath",
        "costume",
    ];

    fn real_assets_root() -> PathBuf {
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../assets/pets")
    }

    fn real_library() -> PetLibrary {
        PetLibrary::load(&real_assets_root()).expect("real pet assets load")
    }

    fn temp_fixture_root(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "maltese-pet-characters-{tag}-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("fixture root");
        dir
    }

    #[test]
    fn state_action_fallback_tables_match_character_config() {
        let expected = [
            ("idle", "idle"),
            ("resting", "relax"),
            ("listening", "peek"),
            ("working", "work"),
            ("attention", "paper"),
            ("pet", "pet"),
            ("eating", "eat"),
            ("pickup", "pickup"),
            ("scared", "scared"),
            ("sleeping", "sleep"),
            ("celebrate", "hop"),
            ("happy", "happy"),
            ("relax", "relax"),
            ("chin", "chin"),
            ("spin", "spin"),
            ("play", "play"),
            ("hide", "hide"),
            ("chase", "chase"),
            ("peek", "peek"),
            ("angry", "angry"),
            ("cry", "cry"),
            ("love", "love"),
            ("ride", "ride"),
            ("bath", "bath"),
            ("costume", "costume"),
            ("not-a-state", "idle"),
        ];
        for (state, action) in expected {
            assert_eq!(state_to_action(state), action, "state {state}");
        }
        assert_eq!(action_fallback("pet"), &["happy", "idle"]);
        assert_eq!(action_fallback("chin"), &["groom", "happy", "idle"]);
        assert_eq!(action_fallback("ride"), &["play", "walk", "idle"]);
        assert_eq!(action_fallback("bath"), &["relax", "idle"]);
        assert!(action_fallback("idle").is_empty());
        assert!(action_fallback("unknown").is_empty());
        assert_eq!(action_box_key("xiaobai", "idle"), "xiaobai:idle");
        assert_eq!(action_box_key("shared", "carry"), "shared:carry");
    }

    #[test]
    fn real_assets_select_characters_actions_and_shared() {
        let library = real_library();
        let xiaobai_idle = library
            .select_primary(PetCharacter::Xiaobai, "idle")
            .expect("xiaobai idle");
        assert_eq!(xiaobai_idle.pool, "xiaobai");
        assert_eq!(xiaobai_idle.action, "idle");
        assert!(xiaobai_idle.path.is_file());
        assert_eq!(xiaobai_idle.box_key(), "xiaobai:idle");

        let xiaojimao_sleep = library
            .select_primary(PetCharacter::Xiaojimao, "sleeping")
            .expect("xiaojimao sleep");
        assert_eq!(xiaojimao_sleep.pool, "xiaojimao");
        assert_eq!(xiaojimao_sleep.action, "sleep");
        assert!(xiaojimao_sleep.path.is_file());

        // Action switch stays inside the selected character pool.
        let xiaobai_pet = library
            .select_primary(PetCharacter::Xiaobai, "pet")
            .expect("xiaobai pet");
        assert_eq!((xiaobai_pet.pool.as_str(), xiaobai_pet.action.as_str()), ("xiaobai", "pet"));
        assert_ne!(xiaobai_pet.path, xiaobai_idle.path);

        // Xiaojimao's chase is pinned to its signature frame first.
        let chase = library.select_frames(PetCharacter::Xiaojimao, "chase");
        assert!(!chase.is_empty());
        assert_eq!(chase[0].pool, "xiaojimao");
        assert_eq!(chase[0].action, "chase");
        assert_eq!(
            chase[0].path.file_name().unwrap().to_string_lossy(),
            "狂奔.gif"
        );

        // Extra pools mirror the generated manifests (stickers after own frames, legacy rest.gif).
        let happy = library.select_frames(PetCharacter::Xiaobai, "happy");
        assert_eq!(happy[0].pool, "xiaobai");
        assert!(happy.iter().any(|frame| frame.pool == "stickers"));
        let relax = library.select_frames(PetCharacter::Xiaobai, "relax");
        assert_eq!(relax[0].pool, "xiaobai");
        let legacy = relax
            .iter()
            .find(|frame| frame.pool == "legacy")
            .expect("legacy rest.gif appended");
        assert_eq!(legacy.action, "relax");
        assert_eq!(legacy.path.file_name().unwrap().to_string_lossy(), "rest.gif");

        // Every UI state resolves for both single-dog characters.
        for state in ALL_STATES {
            for character in [PetCharacter::Xiaobai, PetCharacter::Xiaojimao] {
                let frame = library
                    .select_primary(character, state)
                    .unwrap_or_else(|e| panic!("{} {state}: {e}", character.as_str()));
                assert!(frame.path.is_file(), "{state} -> {:?}", frame.path);
                let catalog = &library.pools[&frame.pool];
                assert!(
                    catalog.actions[&frame.action].contains(&frame.path),
                    "{state} frame not in catalog action bucket"
                );
            }
        }

        // Duo uses the shared dual-dog pool; emotionless states fall back to a single dog.
        let duo_sleep = library
            .select_primary(PetCharacter::Duo, "sleeping")
            .expect("duo sleeping");
        assert_eq!(duo_sleep.pool, "shared");
        assert_eq!(duo_sleep.action, "sleep");
        assert!(duo_frame_emotions("sleep", &duo_sleep.path.file_name().unwrap().to_string_lossy())
            .contains(&"calm"));

        let duo_idle = library
            .select_primary(PetCharacter::Duo, "idle")
            .expect("duo idle");
        assert_eq!(duo_idle.pool, "shared");
        assert_eq!(duo_idle.action, "idle");
        assert!(duo_frame_emotions(
            "idle",
            &duo_idle.path.file_name().unwrap().to_string_lossy()
        )
        .contains(&"calm"));

        let duo_cry = library
            .select_primary(PetCharacter::Duo, "cry")
            .expect("duo cry");
        assert_eq!(duo_cry.pool, "shared");
        assert_eq!(duo_cry.action, "happy");
        assert_eq!(duo_cry.path.file_name().unwrap().to_string_lossy(), "p14-8.gif");

        let duo_angry = library
            .select_primary(PetCharacter::Duo, "angry")
            .expect("duo angry");
        assert_eq!(duo_angry.pool, "xiaobai");
        assert_eq!(duo_angry.action, "angry");
    }

    #[test]
    fn missing_actions_fall_back_through_chain_and_report_missing() {
        let mut library = real_library();
        let xiaojimao = library.pools.get_mut("xiaojimao").unwrap();
        xiaojimao.actions.remove("bath");
        xiaojimao.actions.remove("relax");
        xiaojimao.actions.remove("idle");

        let fallback = library
            .select_primary(PetCharacter::Xiaojimao, "bath")
            .expect("cross-character fallback");
        assert_eq!(fallback.pool, "xiaobai");
        assert_eq!(fallback.action, "relax");

        library.pools.get_mut("xiaobai").unwrap().actions.remove("relax");
        let idle_fallback = library
            .select_primary(PetCharacter::Xiaojimao, "bath")
            .expect("xiaobai idle fallback");
        assert_eq!(idle_fallback.pool, "xiaobai");
        assert_eq!(idle_fallback.action, "idle");

        library.pools.get_mut("xiaobai").unwrap().actions.remove("idle");
        assert!(library
            .select_primary(PetCharacter::Xiaojimao, "bath")
            .is_err());
    }

    #[test]
    fn duo_emotion_tags_and_selection_match_config() {
        assert_eq!(duo_frame_emotions("idle", "normal1.gif"), &["happy"]);
        assert_eq!(duo_frame_emotions("idle", "normal2.gif"), &["happy", "playful"]);
        assert_eq!(duo_frame_emotions("idle", "random.gif"), &[] as &[&str]);
        assert!(duo_frame_emotions("idle", "打你.gif").is_empty());
        assert!(duo_frame_emotions("idle", "瞪你.gif").is_empty());
        assert_eq!(duo_frame_emotions("happy", "p14-8.gif"), &["sad"]);
        assert_eq!(duo_frame_emotions("happy", "normal1.gif"), &["happy"]);
        assert_eq!(duo_frame_emotions("pet", "love2.gif"), &["happy"]);
        assert_eq!(duo_frame_emotions("relax", "趴趴_2.gif"), &["happy"]);
        assert_eq!(duo_frame_emotions("sleep", "anything.gif"), &["calm"]);
        assert!(duo_frame_emotions("angry", "p11-6.gif").is_empty());
        assert_eq!(duo_emotion_for_state("sleeping"), Some("calm"));
        assert_eq!(duo_emotion_for_state("pet"), Some("comfort"));
        assert_eq!(duo_emotion_for_state("cry"), Some("sad"));
        assert_eq!(duo_emotion_for_state("angry"), None);
        assert_eq!(duo_emotion_for_state("not-a-state"), None);
    }

    #[test]
    fn load_clip_returns_full_action_union_box_and_source_bounds() {
        let root = temp_fixture_root("clip");
        let mut library = test_support::fixture_library(&root).expect("fixture library");
        let frame = library
            .select_primary(PetCharacter::Xiaobai, "happy")
            .expect("fixture happy");
        let clip = library.load_clip(&frame).expect("clip loads");
        assert_eq!(clip.box_key, "xiaobai:happy");
        assert_eq!(clip.pool, "xiaobai");
        assert_eq!(clip.action, "happy");
        assert_eq!(clip.frames.len(), 1);
        assert_eq!(clip.delays.len(), 1);
        assert!(clip.delays[0] >= Duration::from_millis(10));
        assert_eq!(clip.source_bounds, crate::geometry_authority::Rect::new(6, 6, 10, 10));
        let box_px = clip
            .action_box
            .to_rect((0, 0), 96)
            .expect("action box at 96 dpi");
        assert_eq!(box_px, crate::geometry_authority::Rect::new(6, 6, 10, 10));
        let _ = std::fs::remove_dir_all(&root);
    }
}