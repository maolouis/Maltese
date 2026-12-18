//! Lazy catalog and byte-bounded decoded-frame cache for original pet assets.
#![allow(dead_code)]
use crate::geometry_authority::{ActionBox, ActionBoxTable, Rect};
use image::AnimationDecoder;
use std::{
    collections::BTreeMap,
    fs,
    io::BufReader,
    path::{Path, PathBuf},
};

pub const FRAME_CACHE_LIMIT: usize = 12 * 1024 * 1024;
pub struct Frame {
    pub width: u32,
    pub height: u32,
    pub bgra: Vec<u8>,
    pub alpha: Vec<u8>,
    pub delay_ms: u32,
    pub bounds: Option<Rect>,
}
pub struct Animation {
    pub path: PathBuf,
    pub frames: Vec<Frame>,
    pub source_size: (u32, u32),
}
impl Animation {
    /// Map a source-canvas union to the decoded canvas, including filter fringes.
    pub fn mapped_bounds(&self, source: Rect) -> Result<Rect, String> {
        let f = self.frames.first().ok_or("empty animation")?;
        let (sw, sh) = self.source_size;
        if sw == 0 || sh == 0 {
            return Err("empty source canvas".into());
        }
        let floor = |v: i64, to: u32, from: u32| (v * i64::from(to)).div_euclid(i64::from(from));
        let ceil = |v: i64, to: u32, from: u32| -floor(-v, to, from);
        let left = floor(i64::from(source.x), f.width, sw);
        let top = floor(i64::from(source.y), f.height, sh);
        let right = ceil(source.right(), f.width, sw);
        let bottom = ceil(source.bottom(), f.height, sh);
        let x = i32::try_from(left).map_err(|_| "mapped bounds overflow")?;
        let y = i32::try_from(top).map_err(|_| "mapped bounds overflow")?;
        let w = u32::try_from(right - left).map_err(|_| "mapped bounds overflow")?;
        let h = u32::try_from(bottom - top).map_err(|_| "mapped bounds overflow")?;
        let mut bounds = Rect::new(x, y, w, h);
        for frame in &self.frames {
            if let Some(b) = frame.bounds {
                bounds = union(Some(bounds), b);
            }
        }
        Ok(bounds)
    }
    fn bytes(&self) -> usize {
        self.frames
            .iter()
            .map(|f| f.bgra.len() + f.alpha.len())
            .sum()
    }
}
struct Entry {
    animation: Animation,
    used: u64,
}
pub struct Catalog {
    pub actions: BTreeMap<String, Vec<PathBuf>>,
    bounds: BTreeMap<String, Rect>,
    cache: BTreeMap<PathBuf, Entry>,
    bytes: usize,
    clock: u64,
    limit: usize,
}

fn frame(image: image::RgbaImage, delay_ms: u32) -> Frame {
    let (width, height) = image.dimensions();
    let mut bgra = Vec::with_capacity(image.as_raw().len());
    let mut alpha = Vec::with_capacity(width as usize * height as usize);
    let (mut l, mut t, mut r, mut b) = (width, height, 0, 0);
    for (x, y, p) in image.enumerate_pixels() {
        let [red, green, blue, a] = p.0;
        let mul = |v: u8| ((u16::from(v) * u16::from(a) + 127) / 255) as u8;
        bgra.extend_from_slice(&[mul(blue), mul(green), mul(red), a]);
        alpha.push(a);
        if a != 0 {
            l = l.min(x);
            t = t.min(y);
            r = r.max(x + 1);
            b = b.max(y + 1);
        }
    }
    Frame {
        width,
        height,
        bgra,
        alpha,
        delay_ms: delay_ms.max(10),
        bounds: (r > l && b > t).then(|| Rect::new(l as i32, t as i32, r - l, b - t)),
    }
}
fn visit(
    path: &Path,
    mut consume: impl FnMut(image::RgbaImage, u32) -> Result<(), String>,
) -> Result<(), String> {
    let ext = path.extension().and_then(|x| x.to_str()).unwrap_or("");
    if ext.eq_ignore_ascii_case("gif") {
        let decoder = image::codecs::gif::GifDecoder::new(BufReader::new(
            fs::File::open(path).map_err(|e| e.to_string())?,
        ))
        .map_err(|e| e.to_string())?;
        for result in decoder.into_frames() {
            let f = result.map_err(|e| e.to_string())?;
            let (n, d) = f.delay().numer_denom_ms();
            consume(f.into_buffer(), if d == 0 { 100 } else { n / d })?;
        }
    } else {
        consume(
            image::open(path).map_err(|e| e.to_string())?.to_rgba8(),
            100,
        )?;
    }
    Ok(())
}
fn union(a: Option<Rect>, b: Rect) -> Rect {
    match a {
        None => b,
        Some(a) => {
            let l = a.x.min(b.x);
            let t = a.y.min(b.y);
            let r = a.right().max(b.right());
            let d = a.bottom().max(b.bottom());
            Rect::new(l, t, (r - i64::from(l)) as u32, (d - i64::from(t)) as u32)
        }
    }
}
fn pixel_bounds(image: &image::RgbaImage) -> Option<Rect> {
    let (w, h) = image.dimensions();
    let (mut l, mut t, mut r, mut b) = (w, h, 0, 0);
    for (x, y, p) in image.enumerate_pixels() {
        if p.0[3] != 0 {
            l = l.min(x);
            t = t.min(y);
            r = r.max(x + 1);
            b = b.max(y + 1);
        }
    }
    (r > l && b > t).then(|| Rect::new(l as i32, t as i32, r - l, b - t))
}
impl Catalog {
    pub fn load(dir: &Path) -> Result<Self, String> {
        let mut actions = BTreeMap::new();
        for d in fs::read_dir(dir).map_err(|e| e.to_string())? {
            let d = d.map_err(|e| e.to_string())?;
            if !d.file_type().map_err(|e| e.to_string())?.is_dir() {
                continue;
            }
            let mut paths = Vec::new();
            for p in fs::read_dir(d.path()).map_err(|e| e.to_string())? {
                let p = p.map_err(|e| e.to_string())?.path();
                if p.extension()
                    .and_then(|x| x.to_str())
                    .map(|x| x.eq_ignore_ascii_case("gif") || x.eq_ignore_ascii_case("png"))
                    .unwrap_or(false)
                {
                    paths.push(p);
                }
            }
            paths.sort();
            if !paths.is_empty() {
                actions.insert(d.file_name().to_string_lossy().into_owned(), paths);
            }
        }
        Ok(Self {
            actions,
            bounds: BTreeMap::new(),
            cache: BTreeMap::new(),
            bytes: 0,
            clock: 0,
            limit: FRAME_CACHE_LIMIT,
        })
    }
    /// Build a catalog over explicit action buckets (used by small extra pools).
    pub fn from_actions(mut actions: BTreeMap<String, Vec<PathBuf>>) -> Self {
        for paths in actions.values_mut() {
            paths.sort();
        }
        Self {
            actions,
            bounds: BTreeMap::new(),
            cache: BTreeMap::new(),
            bytes: 0,
            clock: 0,
            limit: FRAME_CACHE_LIMIT,
        }
    }
    /// Computes the union lazily, retaining only bounds, never decoded frames.
    pub fn action_bounds(&mut self, key: &str) -> Result<Rect, String> {
        if let Some(b) = self.bounds.get(key) {
            return Ok(*b);
        }
        let paths = self
            .actions
            .get(key)
            .ok_or_else(|| format!("unknown action {key}"))?;
        let mut bounds = None;
        for path in paths {
            visit(path, |image, _| {
                if let Some(b) = pixel_bounds(&image) {
                    bounds = Some(union(bounds, b));
                }
                Ok(())
            })
            .map_err(|e| format!("{}: {e}", path.display()))?;
        }
        let bounds = bounds.ok_or_else(|| format!("empty action {key}"))?;
        self.bounds.insert(key.to_owned(), bounds);
        Ok(bounds)
    }
    pub fn action_box_table(&mut self, key: &str) -> Result<ActionBoxTable, String> {
        let r = self.action_bounds(key)?;
        let b = ActionBox::new(
            f64::from(r.x),
            f64::from(r.y),
            f64::from(r.width),
            f64::from(r.height),
        )
        .ok_or("invalid bounds")?;
        let mut table = ActionBoxTable::new(b);
        if !table.insert(key, b) {
            return Err("invalid action key".into());
        }
        Ok(table)
    }
    pub fn get(&mut self, path: &Path) -> Result<&Animation, String> {
        self.clock = self.clock.saturating_add(1);
        if !self.cache.contains_key(path) {
            if !self.actions.values().any(|v| v.iter().any(|p| p == path)) {
                return Err("asset outside catalog".into());
            }
            // Retry at progressively smaller render sizes if the entire animation
            // does not fit. Only a single source frame and bounded output are live.
            let mut max_edge = u32::MAX;
            let (frames, bytes, source_size) = loop {
                let mut frames = Vec::new();
                let mut bytes = 0usize;
                let mut source_size = None;
                let result = visit(path, |image, delay| {
                    let dimensions = image.dimensions();
                    if source_size.is_some_and(|s| s != dimensions) {
                        return Err("inconsistent frame canvas".into());
                    }
                    source_size = Some(dimensions);
                    let image = if image.width().max(image.height()) > max_edge {
                        image::DynamicImage::ImageRgba8(image)
                            .thumbnail(max_edge, max_edge)
                            .to_rgba8()
                    } else {
                        image
                    };
                    let size = (image.width() as usize)
                        .checked_mul(image.height() as usize)
                        .and_then(|n| n.checked_mul(5))
                        .ok_or("frame too large")?;
                    bytes = bytes.checked_add(size).ok_or("animation too large")?;
                    if bytes > self.limit {
                        return Err("animation exceeds frame cache limit".into());
                    }
                    while self.bytes + bytes > self.limit {
                        let victim = self
                            .cache
                            .iter()
                            .min_by_key(|(_, e)| e.used)
                            .map(|(p, _)| p.clone())
                            .ok_or("cache capacity")?;
                        self.bytes -= self.cache.remove(&victim).unwrap().animation.bytes();
                    }
                    frames.push(frame(image, delay));
                    Ok(())
                });
                match result {
                    Ok(()) => break (frames, bytes, source_size.ok_or("empty animation")?),
                    Err(error)
                        if error == "animation exceeds frame cache limit" && max_edge > 1 =>
                    {
                        max_edge = if max_edge == u32::MAX {
                            256
                        } else {
                            max_edge / 2
                        };
                    }
                    Err(error) => return Err(error),
                }
            };
            if frames.is_empty() {
                return Err("empty animation".into());
            }
            while self.bytes + bytes > self.limit {
                let victim = self
                    .cache
                    .iter()
                    .min_by_key(|(_, e)| e.used)
                    .map(|(p, _)| p.clone())
                    .ok_or("cache capacity")?;
                self.bytes -= self.cache.remove(&victim).unwrap().animation.bytes();
            }
            self.bytes += bytes;
            self.cache.insert(
                path.to_owned(),
                Entry {
                    animation: Animation {
                        path: path.to_owned(),
                        frames,
                        source_size,
                    },
                    used: self.clock,
                },
            );
        }
        let entry = self.cache.get_mut(path).unwrap();
        entry.used = self.clock;
        Ok(&entry.animation)
    }
    /// Return the frame set and the matching decoded-space action union together.
    pub fn get_for_action(&mut self, key: &str, path: &Path) -> Result<(Rect, &Animation), String> {
        if !self
            .actions
            .get(key)
            .is_some_and(|paths| paths.iter().any(|p| p == path))
        {
            return Err("asset does not belong to action".into());
        }
        let source = self.action_bounds(key)?;
        let animation = self.get(path)?;
        Ok((animation.mapped_bounds(source)?, animation))
    }
    /// Transfer frame ownership to a renderer without duplicating the cache budget.
    pub fn take_for_action(&mut self, key: &str, path: &Path) -> Result<(Rect, Animation), String> {
        let (bounds, _) = self.get_for_action(key, path)?;
        let entry = self
            .cache
            .remove(path)
            .ok_or("animation disappeared from cache")?;
        self.bytes -= entry.animation.bytes();
        Ok((bounds, entry.animation))
    }
    pub fn resident_bytes(&self) -> usize {
        self.bytes
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    #[ignore = "full real-asset audit; run explicitly with --ignored"]
    fn real_assets_union_contains_every_frame_and_is_stable() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../assets/pets/chars");
        for character in ["xiaobai", "xiaojimao", "shared"] {
            let mut c = Catalog::load(&root.join(character)).unwrap();
            let keys: Vec<_> = c.actions.keys().cloned().collect();
            for key in keys {
                let bounds = c.action_bounds(&key).unwrap();
                let table = c.action_box_table(&key).unwrap();
                let stable = table
                    .visual_rect(Rect::new(17, -23, 256, 256), 96, &key)
                    .unwrap();
                for path in &c.actions[&key] {
                    visit(path, |image, _| {
                        if let Some(b) = pixel_bounds(&image) {
                            assert!(bounds.contains(&b), "{}", path.display());
                        }
                        assert_eq!(
                            table
                                .visual_rect(Rect::new(17, -23, 256, 256), 96, &key)
                                .unwrap(),
                            stable
                        );
                        Ok(())
                    })
                    .unwrap();
                }
            }
        }
    }
    #[test]
    fn representative_gifs_have_stable_bounds() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../assets/pets/chars/xiaobai");
        let catalog = Catalog::load(&root).unwrap();
        for key in ["idle", "walk", "pet"] {
            let mut bounds = None;
            let path = &catalog.actions[key][0];
            visit(path, |image, _| {
                if let Some(b) = pixel_bounds(&image) {
                    bounds = Some(union(bounds, b));
                }
                Ok(())
            })
            .unwrap();
            let bounds = bounds.unwrap();
            visit(path, |image, _| {
                if let Some(b) = pixel_bounds(&image) {
                    assert!(bounds.contains(&b));
                }
                Ok(())
            })
            .unwrap();
        }
    }
    #[test]
    fn transferring_frames_releases_catalog_accounting() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../assets/pets/chars/xiaobai");
        let mut catalog = Catalog::load(&root).unwrap();
        let path = catalog.actions["walk"][0].clone();
        // Avoid a full action scan while checking ownership transfer.
        catalog
            .bounds
            .insert("walk".into(), Rect::new(0, 0, 240, 240));
        let (bounds, animation) = catalog.take_for_action("walk", &path).unwrap();
        assert_eq!(catalog.resident_bytes(), 0);
        assert!(animation.bytes() <= FRAME_CACHE_LIMIT);
        for frame in &animation.frames {
            if let Some(b) = frame.bounds {
                assert!(bounds.contains(&b));
            }
        }
    }
    #[test]
    #[ignore = "full representative-action scan; run explicitly with --ignored"]
    fn representative_actions_have_stable_union() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../assets/pets/chars/xiaobai");
        let mut catalog = Catalog::load(&root).unwrap();
        for key in ["idle", "walk", "pet"] {
            let bounds = catalog.action_bounds(key).unwrap();
            let table = catalog.action_box_table(key).unwrap();
            let canvas = Rect::new(17, -23, 256, 256);
            let stable = table.visual_rect(canvas, 96, key).unwrap();
            for path in &catalog.actions[key] {
                visit(path, |image, _| {
                    if let Some(frame_bounds) = pixel_bounds(&image) {
                        assert!(bounds.contains(&frame_bounds));
                    }
                    assert_eq!(table.visual_rect(canvas, 96, key), Some(stable));
                    Ok(())
                })
                .unwrap();
            }
        }
    }
    #[test]
    fn oversized_gif_is_downscaled_to_fit() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../assets/pets/chars/xiaobai");
        let mut c = Catalog::load(&root).unwrap();
        c.limit = 256 * 1024;
        let path = c.actions["walk"][0].clone();
        let animation = c.get(&path).unwrap();
        assert!(!animation.frames.is_empty());
        assert!(animation.frames[0].width <= 256);
        assert!(c.resident_bytes() <= c.limit);
    }
    #[test]
    fn real_large_gif_fits_default_cache() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../assets/pets/chars/shared");
        let mut catalog = Catalog::load(&root).unwrap();
        let path = root.join("happy/love2.gif");
        let animation = catalog.get(&path).unwrap();
        assert_eq!(animation.frames.len(), 17);
        assert!(animation.frames[0].width < 540);
        let mapped = animation.mapped_bounds(Rect::new(0, 0, 540, 539)).unwrap();
        for frame in &animation.frames {
            if let Some(b) = frame.bounds {
                assert!(mapped.contains(&b));
            }
        }
        assert!(catalog.resident_bytes() <= FRAME_CACHE_LIMIT);
    }
    #[test]
    fn lru_limit_and_eviction_over_real_gifs() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../assets/pets/chars/xiaobai");
        let mut c = Catalog::load(&root).unwrap();
        c.limit = 5 * 1024 * 1024;
        let actions: Vec<_> = c.actions.values().cloned().collect();
        let mut successes = 0;
        let mut evicted = false;
        for paths in actions {
            for path in paths {
                if c.get(&path).is_ok() {
                    successes += 1;
                    assert!(c.resident_bytes() <= c.limit);
                    if successes > c.cache.len() {
                        evicted = true;
                    }
                    break;
                }
            }
            if successes >= 10 {
                break;
            }
        }
        assert!(successes >= 10);
        assert!(evicted);
    }
    #[test]
    fn premultiplication() {
        let f = frame(
            image::RgbaImage::from_pixel(1, 1, image::Rgba([200, 100, 50, 128])),
            100,
        );
        assert_eq!(f.bgra, [25, 50, 100, 128]);
        assert_eq!(f.alpha, [128]);
    }
    #[test]
    fn mapped_bounds_round_outward_and_include_filter_pixels() {
        let mut image = image::RgbaImage::new(50, 50);
        image.put_pixel(3, 3, image::Rgba([1, 1, 1, 255]));
        let animation = Animation {
            path: PathBuf::new(),
            frames: vec![frame(image, 100)],
            source_size: (100, 100),
        };
        let mapped = animation.mapped_bounds(Rect::new(9, 11, 11, 11)).unwrap();
        assert_eq!(mapped, Rect::new(3, 3, 7, 8));
        assert!(mapped.contains(&animation.frames[0].bounds.unwrap()));
    }
}
