//! Candidate session directories. This does not provide network isolation.
use std::{
    fs::{self, File, OpenOptions},
    os::windows::{
        fs::{MetadataExt, OpenOptionsExt},
        io::AsRawHandle,
    },
    path::{Component, Path, PathBuf},
};
use windows::Security::Cryptography::CryptographicBuffer;
use windows::Win32::{
    Foundation::HANDLE,
    Storage::FileSystem::{GetFinalPathNameByHandleW, FILE_NAME_NORMALIZED},
};

const REPARSE_POINT: u32 = 0x400;

pub struct CandidateDirs {
    pub root: PathBuf,
    pub profile: PathBuf,
    pub cache: PathBuf,
    pub downloads: PathBuf,
    owned: super::secure_directory::OwnedDirectories,
    _handles: Vec<File>,
}

impl CandidateDirs {
    /// Reclaim only directories exclusively created by this candidate whose
    /// handle identity and attributes still match and which are empty.
    pub fn cleanup(&mut self) -> Result<(), &'static str> {
        self.owned.cleanup()
    }

    #[cfg(test)]
    pub fn corrupt_first_identity_for_test(&mut self) {
        self.owned.corrupt_first_identity_for_test();
    }
}

/// Open every ancestor without following reparse points and hold handles without
/// FILE_SHARE_DELETE. This is a partial guard, not a substitute for secure ACLs.
fn pin_chain(path: &Path) -> Result<Vec<File>, &'static str> {
    if !path.is_absolute()
        || path
            .components()
            .any(|c| matches!(c, Component::ParentDir | Component::CurDir))
    {
        return Err("invalid_path");
    }
    let ancestors: Vec<_> = path.ancestors().collect();
    let mut handles = Vec::new();
    for ancestor in ancestors.into_iter().rev() {
        let handle = OpenOptions::new()
            .read(true)
            .share_mode(0x1 | 0x2)
            .custom_flags(0x02000000 | 0x00200000)
            .open(ancestor)
            .map_err(|_| "open_failed")?;
        let metadata = handle.metadata().map_err(|_| "metadata_failed")?;
        if metadata.file_attributes() & REPARSE_POINT != 0 || !metadata.is_dir() {
            return Err("reparse_or_not_directory");
        }
        let mut final_path = vec![0u16; 32768];
        let count = unsafe {
            GetFinalPathNameByHandleW(
                HANDLE(handle.as_raw_handle()),
                &mut final_path,
                FILE_NAME_NORMALIZED,
            )
        } as usize;
        if count == 0 || count >= final_path.len() {
            return Err("final_path_failed");
        }
        let resolved = PathBuf::from(
            String::from_utf16(&final_path[..count]).map_err(|_| "final_path_failed")?,
        );
        if !crate::agent_permission::path_within(ancestor, &resolved)
            || !crate::agent_permission::path_within(&resolved, ancestor)
        {
            return Err("final_path_mismatch");
        }
        handles.push(handle);
    }
    Ok(handles)
}

fn check_chain(path: &Path) -> Result<(), &'static str> {
    if !path.is_absolute()
        || path
            .components()
            .any(|c| matches!(c, Component::ParentDir | Component::CurDir))
    {
        return Err("invalid_path");
    }
    for ancestor in path.ancestors() {
        let metadata = fs::symlink_metadata(ancestor).map_err(|_| "path_unavailable")?;
        if metadata.file_attributes() & REPARSE_POINT != 0 || !metadata.is_dir() {
            return Err("reparse_or_not_directory");
        }
    }
    Ok(())
}

fn validate(path: &Path, forbidden: &[PathBuf]) -> Result<(), &'static str> {
    check_chain(path)?;
    let path = fs::canonicalize(path).map_err(|_| "path_unavailable")?;
    if forbidden
        .iter()
        .any(|root| crate::agent_permission::path_within(root, &path))
    {
        return Err("protected_path");
    }
    Ok(())
}

/// Inputs are trusted host paths only. Production browser launch remains closed.
pub fn create_candidate(
    base: &Path,
    project: &Path,
    data: &Path,
) -> Result<CandidateDirs, &'static str> {
    create_candidate_inner(base, project, data, |_, _| Ok(()))
}

fn create_candidate_inner(
    base: &Path,
    project: &Path,
    data: &Path,
    mut hook: impl FnMut(&str, &Path) -> Result<(), &'static str>,
) -> Result<CandidateDirs, &'static str> {
    let mut forbidden = vec![project.to_path_buf(), data.to_path_buf()];
    for key in ["WINDIR", "PROGRAMFILES", "PROGRAMFILES(X86)", "PROGRAMDATA"] {
        let value = std::env::var_os(key).ok_or("protected_root_unavailable")?;
        forbidden.push(PathBuf::from(value));
    }
    let local =
        PathBuf::from(std::env::var_os("LOCALAPPDATA").ok_or("protected_root_unavailable")?);
    forbidden.push(local.join("Google/Chrome/User Data"));
    forbidden.push(local.join("Microsoft/Edge/User Data"));
    validate(base, &forbidden)?;
    let handles = pin_chain(base)?;
    let mut name = String::from("maltese-computer-");
    for _ in 0..4 {
        let value =
            CryptographicBuffer::GenerateRandomNumber().map_err(|_| "random_unavailable")?;
        name.push_str(&format!("{value:08x}"));
    }
    let parent = super::secure_directory::writable_parent(
        base,
        handles.last().ok_or("parent_unavailable")?,
    )?;
    let security = super::secure_directory::Security::current_user()?;
    let root = base.join(&name);
    let profile = root.join("profile");
    let cache = root.join("cache");
    let downloads = root.join("downloads");
    let mut owned = super::secure_directory::OwnedDirectories::new();
    let outcome = (|| {
        let root_index = owned.create(&parent, None, &name, &root, &security)?;
        hook("root", &root)?;
        validate(&root, &forbidden)?;
        for (name, directory) in [
            ("profile", &profile),
            ("cache", &cache),
            ("downloads", &downloads),
        ] {
            owned.create(&parent, Some(root_index), name, directory, &security)?;
            hook(name, directory)?;
            validate(directory, &forbidden)?;
        }
        Ok::<(), &'static str>(())
    })();
    if let Err(error) = outcome {
        return match owned.cleanup() {
            Ok(()) => Err(error),
            Err(cleanup_error) => Err(cleanup_error),
        };
    }
    let owned = owned.into_retained();
    Ok(CandidateDirs {
        root,
        profile,
        cache,
        downloads,
        owned,
        _handles: handles,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::windows::process::CommandExt;
    use std::process::Stdio;

    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    fn isolated_base(label: &str) -> PathBuf {
        let base = std::env::temp_dir().join(format!("f988-{label}-{}", std::process::id()));
        fs::create_dir(&base).unwrap();
        base
    }

    #[test]
    fn failure_after_each_creation_removes_only_owned_empty_directories() {
        let base = isolated_base("stages");
        let project = base.join("protected-project");
        let data = base.join("protected-data");
        for stage in ["root", "profile", "cache", "downloads"] {
            let mut root = None;
            let result = create_candidate_inner(&base, &project, &data, |name, path| {
                if name == "root" {
                    root = Some(path.to_path_buf());
                }
                if name == stage {
                    return Err("injected_failure");
                }
                Ok(())
            });
            assert_eq!(result.err(), Some("injected_failure"));
            assert!(!root.unwrap().exists(), "owned directories must be removed");
        }
        let success = create_candidate(&base, &project, &data).unwrap();
        let root = success.root.clone();
        assert!(root.join("downloads").is_dir());
        drop(success);
        assert!(
            root.join("downloads").is_dir(),
            "success transfers ownership"
        );
    }

    #[test]
    fn collision_and_nonempty_cleanup_preserve_existing_sentinel() {
        let base = isolated_base("collision");
        let project = base.join("protected-project");
        let data = base.join("protected-data");
        let mut root = None;
        let result = create_candidate_inner(&base, &project, &data, |stage, path| {
            if stage == "root" {
                root = Some(path.to_path_buf());
                let existing = path.join("profile");
                fs::create_dir(&existing).unwrap();
                fs::write(existing.join("sentinel"), b"keep").unwrap();
            }
            Ok(())
        });
        assert_eq!(result.err(), Some("cleanup_not_empty_or_busy"));
        assert_eq!(
            fs::read(root.unwrap().join("profile/sentinel")).unwrap(),
            b"keep"
        );
    }

    #[test]
    fn junction_collision_does_not_touch_target() {
        let base = isolated_base("junction");
        let target = base.join("target");
        fs::create_dir(&target).unwrap();
        fs::write(target.join("sentinel"), b"keep").unwrap();
        let mut root = None;
        let result = create_candidate_inner(
            &base,
            &base.join("project"),
            &base.join("data"),
            |stage, path| {
                if stage == "root" {
                    root = Some(path.to_path_buf());
                    let status = std::process::Command::new("cmd.exe")
                        .args(["/d", "/c", "mklink", "/J"])
                        .arg(path.join("profile"))
                        .arg(&target)
                        .stdin(Stdio::null())
                        .stdout(Stdio::null())
                        .stderr(Stdio::null())
                        .creation_flags(CREATE_NO_WINDOW)
                        .status()
                        .unwrap();
                    assert!(status.success());
                }
                Ok(())
            },
        );
        assert_eq!(result.err(), Some("cleanup_not_empty_or_busy"));
        assert_eq!(fs::read(target.join("sentinel")).unwrap(), b"keep");
        assert!(
            fs::symlink_metadata(root.unwrap().join("profile"))
                .unwrap()
                .file_attributes()
                & REPARSE_POINT
                != 0
        );
    }

    #[test]
    fn cleanup_is_repeatable_and_retains_nonempty_directory() {
        let base = isolated_base("repeat");
        let pinned = pin_chain(&base).unwrap();
        let parent =
            super::super::secure_directory::writable_parent(&base, pinned.last().unwrap()).unwrap();
        let security = super::super::secure_directory::Security::current_user().unwrap();
        let mut owned = super::super::secure_directory::OwnedDirectories::new();
        let empty = base.join("empty");
        owned
            .create(&parent, None, "empty", &empty, &security)
            .unwrap();
        assert_eq!(owned.cleanup(), Ok(()));
        assert_eq!(owned.cleanup(), Ok(()));
        assert!(!empty.exists());
        let mut occupied = super::super::secure_directory::OwnedDirectories::new();
        let path = base.join("occupied");
        occupied
            .create(&parent, None, "occupied", &path, &security)
            .unwrap();
        fs::write(path.join("sentinel"), b"keep").unwrap();
        assert_eq!(occupied.cleanup(), Err("cleanup_not_empty_or_busy"));
        assert_eq!(occupied.cleanup(), Err("cleanup_not_empty_or_busy"));
        assert_eq!(fs::read(path.join("sentinel")).unwrap(), b"keep");
    }

    fn acl_sddl(path: &Path) -> Vec<u8> {
        let output = std::process::Command::new("powershell.exe")
            .args([
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                "(Get-Acl -LiteralPath $env:T58_ACL_PATH).Sddl",
            ])
            .env("T58_ACL_PATH", path)
            .stdin(Stdio::null())
            .creation_flags(CREATE_NO_WINDOW)
            .output()
            .unwrap();
        assert!(output.status.success());
        output.stdout
    }

    #[test]
    fn collision_and_identity_failure_preserve_existing_objects_and_acl() {
        let base = std::env::temp_dir().join(format!("t58-collision-{}", std::process::id()));
        fs::create_dir(&base).unwrap();
        let existing = base.join("existing");
        fs::create_dir(&existing).unwrap();
        fs::write(existing.join("sentinel"), b"unchanged").unwrap();
        let base_acl = acl_sddl(&base);
        let existing_acl = acl_sddl(&existing);
        let pinned = pin_chain(&base).unwrap();
        let parent =
            super::super::secure_directory::writable_parent(&base, pinned.last().unwrap()).unwrap();
        let security = super::super::secure_directory::Security::current_user().unwrap();
        assert_eq!(
            super::super::secure_directory::create(&parent, "existing", &existing, &security).err(),
            Some("create_failed")
        );
        assert_eq!(
            super::super::secure_directory::create(&parent, "fresh", &existing, &security).err(),
            Some("cleanup_identity_mismatch")
        );
        assert!(
            base.join("fresh").is_dir(),
            "identity mismatch must be retained"
        );
        let mut wrong_acl = super::super::secure_directory::Security::current_user().unwrap();
        wrong_acl.invalidate_expected_for_test();
        assert_eq!(
            super::super::secure_directory::create(
                &parent,
                "bad-acl",
                &base.join("bad-acl"),
                &wrong_acl
            )
            .err(),
            Some("security_mismatch")
        );
        assert!(
            !base.join("bad-acl").exists(),
            "failed ACL verification must clean the owned empty directory"
        );
        assert_eq!(fs::read(existing.join("sentinel")).unwrap(), b"unchanged");
        assert_eq!(acl_sddl(&existing), existing_acl);
        assert_eq!(acl_sddl(&base), base_acl);
    }

    #[test]
    fn candidate_directories_have_protected_user_and_system_acl() {
        let base = std::env::temp_dir();
        let wide_parent = std::process::Command::new("powershell.exe")
            .args(["-NoProfile", "-NonInteractive", "-Command", r#"$a=Get-Acl -LiteralPath $env:T58_ACL_PATH
$m=@($a.Access | Where-Object { $_.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value -eq 'S-1-5-11' -and $_.AccessControlType -eq 'Allow' -and ($_.FileSystemRights -band [System.Security.AccessControl.FileSystemRights]::Modify) })
if ($m.Count -eq 0) { exit 1 }"#])
            .env("T58_ACL_PATH", &base)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(CREATE_NO_WINDOW)
            .status().unwrap();
        assert!(
            wide_parent.success(),
            "test requires a parent granting Authenticated Users modify access"
        );
        let project = base.join("t58-forbidden-project");
        let data = base.join("t58-forbidden-data");
        fs::create_dir_all(&project).unwrap();
        fs::create_dir_all(&data).unwrap();
        let dirs = create_candidate(&base, &project, &data).unwrap();
        for directory in [&dirs.root, &dirs.profile, &dirs.cache, &dirs.downloads] {
            let script = r#"$a=Get-Acl -LiteralPath $env:T58_ACL_PATH
$user=[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
if (-not $a.AreAccessRulesProtected -or $a.Access.Count -ne 2) { exit 1 }
$ids=@($a.Access | ForEach-Object { if ($_.IsInherited -or $_.AccessControlType -ne 'Allow') { exit 2 }; $_.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value })
if (-not ($ids -contains $user) -or -not ($ids -contains 'S-1-5-18')) { exit 3 }"#;
            let status = std::process::Command::new("powershell.exe")
                .args(["-NoProfile", "-NonInteractive", "-Command", script])
                .env("T58_ACL_PATH", directory)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .creation_flags(CREATE_NO_WINDOW)
                .status()
                .unwrap();
            assert!(status.success(), "directory ACL is not restricted");
        }
    }

    #[test]
    fn random_candidates_are_separate_and_protected_paths_rejected() {
        let base = std::env::temp_dir();
        let project = base.join("t58-forbidden-project");
        fs::create_dir_all(&project).unwrap();
        let data = base.join("t58-forbidden-data");
        fs::create_dir_all(&data).unwrap();
        let first = create_candidate(&base, &project, &data).unwrap();
        let second = create_candidate(&base, &project, &data).unwrap();
        assert_ne!(first.root, second.root);
        assert!(first.profile.is_dir() && first.cache.is_dir() && first.downloads.is_dir());
        assert_eq!(
            create_candidate(&project, &project, &data).err(),
            Some("protected_path")
        );
        assert_eq!(
            create_candidate(&data, &project, &data).err(),
            Some("protected_path")
        );
        assert_eq!(
            create_candidate(
                Path::new(&std::env::var_os("WINDIR").unwrap()),
                &project,
                &data
            )
            .err(),
            Some("protected_path")
        );
    }

    #[test]
    fn real_directory_symlink_is_rejected() {
        let base = std::env::temp_dir();
        let target = base.join(format!("t58-link-target-{}", std::process::id()));
        let link = base.join(format!("t58-link-{}", std::process::id()));
        fs::create_dir_all(&target).unwrap();
        fs::write(target.join("sentinel"), b"unchanged").unwrap();
        let target_acl = acl_sddl(&target);
        let status = std::process::Command::new("cmd.exe")
            .args(["/d", "/c", "mklink", "/J"])
            .arg(&link)
            .arg(&target)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(CREATE_NO_WINDOW)
            .status()
            .unwrap();
        assert!(status.success());
        assert_eq!(check_chain(&link), Err("reparse_or_not_directory"));
        assert!(pin_chain(&link).is_err());
        let pinned = pin_chain(&base).unwrap();
        let parent =
            super::super::secure_directory::writable_parent(&base, pinned.last().unwrap()).unwrap();
        let security = super::super::secure_directory::Security::current_user().unwrap();
        assert!(super::super::secure_directory::create(
            &parent,
            link.file_name().unwrap().to_str().unwrap(),
            &link,
            &security
        )
        .is_err());
        assert_eq!(fs::read(target.join("sentinel")).unwrap(), b"unchanged");
        assert_eq!(acl_sddl(&target), target_acl);
    }

    #[test]
    fn held_directory_handle_prevents_rename() {
        let base = std::env::temp_dir();
        let project = base.join("t58-forbidden-project");
        let data = base.join("t58-forbidden-data");
        fs::create_dir_all(&project).unwrap();
        fs::create_dir_all(&data).unwrap();
        let dirs = create_candidate(&base, &project, &data).unwrap();
        let renamed = dirs.root.with_extension("renamed");
        assert!(fs::rename(&dirs.root, &renamed).is_err());
    }
}
