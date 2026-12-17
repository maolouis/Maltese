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
    _handles: Vec<File>,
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
    let mut handles = pin_chain(base)?;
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
    let root_handle = super::secure_directory::create(&parent, &name, &root, &security)?;
    validate(&root, &forbidden)?;
    let profile = root.join("profile");
    let cache = root.join("cache");
    let downloads = root.join("downloads");
    for (name, directory) in [
        ("profile", &profile),
        ("cache", &cache),
        ("downloads", &downloads),
    ] {
        let handle = super::secure_directory::create(&root_handle, name, directory, &security)?;
        validate(directory, &forbidden)?;
        handles.push(handle);
    }
    handles.push(root_handle);
    Ok(CandidateDirs {
        root,
        profile,
        cache,
        downloads,
        _handles: handles,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn acl_sddl(path: &Path) -> Vec<u8> {
        let output = std::process::Command::new("powershell.exe")
            .args([
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                "(Get-Acl -LiteralPath $env:T58_ACL_PATH).Sddl",
            ])
            .env("T58_ACL_PATH", path)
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
            Some("identity_mismatch")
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
