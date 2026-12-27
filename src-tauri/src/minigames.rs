use crate::{plugin_package, plugins};
use base64::{engine::general_purpose::STANDARD, Engine};
use std::{collections::BTreeMap, path::Path};

const ID: &str = "douyin-minigames";

fn read_game(root: &Path, id: &str) -> Result<BTreeMap<String, String>, String> {
    // The compiled catalog is the allowlist. No caller-supplied path is ever joined.
    let catalog: serde_json::Value = serde_json::from_str(include_str!(
        "../../examples/plugins/douyin-minigames/games.json"
    ))
    .map_err(|_| "catalog")?;
    let game = catalog["games"]
        .as_array()
        .ok_or("catalog")?
        .iter()
        .find(|g| g["id"] == id)
        .ok_or("unknown game")?;
    let mut files = BTreeMap::new();
    let mut remaining = 16usize * 1024 * 1024;
    for name in game["files"].as_array().ok_or("files")? {
        let name = name.as_str().ok_or("name")?;
        let mut path = root.to_path_buf();
        for part in ["games", id].into_iter().chain(name.split('/')) {
            if part.is_empty() || part.starts_with('.') || part.contains([':', '\\']) {
                return Err("invalid segment".into());
            }
            path.push(part);
            if plugin_package::is_reparse_entry(&path) {
                return Err("linked resource".into());
            }
        }
        let bytes = std::fs::read(path).map_err(|_| "missing resource")?;
        remaining = remaining.checked_sub(bytes.len()).ok_or("oversize")?;
        files.insert(name.to_owned(), STANDARD.encode(bytes));
    }
    Ok(files)
}

#[tauri::command]
pub async fn read_minigame(
    app: tauri::AppHandle,
    game_id: String,
) -> Result<BTreeMap<String, String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let roots = plugins::production_roots(&app);
        let directory = plugins::verified_minigames_dir(&roots)?;
        let baseline: serde_json::Value = serde_json::from_str(include_str!(
            "../../examples/preset-baseline/preset-baseline.json"
        ))
        .map_err(|_| "baseline")?;
        if baseline["plugins"][ID]["treeSha256"]
            != plugin_package::compute_tree_sha256(&directory).map_err(|_| "integrity")?
        {
            return Err("unexpected game bundle".into());
        }
        read_game(&directory, &game_id)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn preset_games_are_complete_and_paths_are_rejected() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../examples/plugins")
            .join(ID);
        for bad in ["../", "ep01-parkour/..", "__proto__", ""] {
            assert!(read_game(&root, bad).is_err());
        }
        let catalog: serde_json::Value = serde_json::from_str(include_str!(
            "../../examples/plugins/douyin-minigames/games.json"
        ))
        .unwrap();
        for game in catalog["games"].as_array().unwrap() {
            let data = read_game(&root, game["id"].as_str().unwrap()).unwrap();
            if let Some(out) = std::env::var_os("MALTESE_GAME_SMOKE_DIR") {
                let name = format!("{}.json", game["id"].as_str().unwrap());
                std::fs::write(
                    Path::new(&out).join(name),
                    serde_json::to_vec(&data).unwrap(),
                )
                .unwrap();
            }
            assert!(data.contains_key("index.html") && data.contains_key("main.js"));
        }
    }
}
