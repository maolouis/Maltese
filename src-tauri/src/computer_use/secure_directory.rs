//! Handle-relative directory creation for the closed computer-use prototype.
use std::{
    ffi::c_void,
    fs::{File, OpenOptions},
    os::windows::{
        ffi::OsStrExt,
        fs::OpenOptionsExt,
        io::{AsRawHandle, FromRawHandle},
    },
    path::Path,
    ptr,
};
use windows::Win32::{
    Foundation::HANDLE,
    Storage::FileSystem::{
        FileDispositionInfo, GetFileInformationByHandle, SetFileInformationByHandle,
        BY_HANDLE_FILE_INFORMATION, FILE_DISPOSITION_INFO,
    },
};

#[repr(C)]
struct UnicodeString {
    length: u16,
    maximum_length: u16,
    buffer: *mut u16,
}
#[repr(C)]
struct ObjectAttributes {
    length: u32,
    root: *mut c_void,
    name: *const UnicodeString,
    attributes: u32,
    security: *const c_void,
    qos: *const c_void,
}
#[repr(C)]
struct IoStatus {
    status: usize,
    information: usize,
}

#[link(name = "ntdll")]
extern "system" {
    fn NtCreateFile(
        handle: *mut *mut c_void,
        access: u32,
        attributes: *const ObjectAttributes,
        status: *mut IoStatus,
        allocation: *const i64,
        file_attributes: u32,
        share: u32,
        disposition: u32,
        options: u32,
        ea: *const c_void,
        ea_len: u32,
    ) -> i32;
}
#[link(name = "advapi32")]
extern "system" {
    fn GetTokenInformation(
        token: *mut c_void,
        class: u32,
        data: *mut c_void,
        length: u32,
        needed: *mut u32,
    ) -> i32;
    fn ConvertSidToStringSidW(sid: *mut c_void, text: *mut *mut u16) -> i32;
    fn ConvertStringSecurityDescriptorToSecurityDescriptorW(
        text: *const u16,
        revision: u32,
        descriptor: *mut *mut c_void,
        length: *mut u32,
    ) -> i32;
    fn ConvertSecurityDescriptorToStringSecurityDescriptorW(
        descriptor: *mut c_void,
        revision: u32,
        info: u32,
        text: *mut *mut u16,
        length: *mut u32,
    ) -> i32;
    fn GetSecurityInfo(
        handle: *mut c_void,
        kind: u32,
        info: u32,
        owner: *mut *mut c_void,
        group: *mut *mut c_void,
        dacl: *mut *mut c_void,
        sacl: *mut *mut c_void,
        descriptor: *mut *mut c_void,
    ) -> u32;
}
#[link(name = "kernel32")]
extern "system" {
    fn LocalFree(memory: *mut c_void) -> *mut c_void;
}

struct Local(*mut c_void);
impl Drop for Local {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe {
                LocalFree(self.0);
            }
        }
    }
}

fn local_string(value: *mut u16) -> Result<String, &'static str> {
    if value.is_null() {
        return Err("security_invalid");
    }
    let owned = Local(value.cast());
    let mut len = 0usize;
    unsafe {
        while *value.add(len) != 0 {
            len += 1;
            if len > 32768 {
                return Err("security_invalid");
            }
        }
    }
    let result = String::from_utf16(unsafe { std::slice::from_raw_parts(value, len) })
        .map_err(|_| "security_invalid");
    drop(owned);
    result
}

pub struct Security {
    descriptor: Local,
    canonical: String,
}
impl Security {
    #[cfg(test)]
    pub fn invalidate_expected_for_test(&mut self) {
        self.canonical.push('!');
    }

    pub fn current_user() -> Result<Self, &'static str> {
        let token = (-4isize) as *mut c_void; // GetCurrentProcessToken pseudo-handle
        let mut needed = 0;
        unsafe {
            GetTokenInformation(token, 1, ptr::null_mut(), 0, &mut needed);
        }
        if needed == 0 || needed > 65536 {
            return Err("token_unavailable");
        }
        let mut buffer = vec![
            0usize;
            (needed as usize + std::mem::size_of::<usize>() - 1)
                / std::mem::size_of::<usize>()
        ];
        if unsafe { GetTokenInformation(token, 1, buffer.as_mut_ptr().cast(), needed, &mut needed) }
            == 0
        {
            return Err("token_unavailable");
        }
        let sid = unsafe { *(buffer.as_ptr() as *const *mut c_void) };
        let mut sid_text = ptr::null_mut();
        if unsafe { ConvertSidToStringSidW(sid, &mut sid_text) } == 0 {
            return Err("sid_unavailable");
        }
        let sid = local_string(sid_text)?;
        let sddl = format!("O:{sid}D:P(A;OICI;FA;;;{sid})(A;OICI;FA;;;SY)");
        let wide: Vec<u16> = sddl.encode_utf16().chain(Some(0)).collect();
        let mut descriptor = ptr::null_mut();
        if unsafe {
            ConvertStringSecurityDescriptorToSecurityDescriptorW(
                wide.as_ptr(),
                1,
                &mut descriptor,
                ptr::null_mut(),
            )
        } == 0
        {
            return Err("security_unavailable");
        }
        let descriptor = Local(descriptor);
        let canonical = Self::render(descriptor.0)?;
        Ok(Self {
            descriptor,
            canonical,
        })
    }
    fn render(descriptor: *mut c_void) -> Result<String, &'static str> {
        let mut value = ptr::null_mut();
        if unsafe {
            ConvertSecurityDescriptorToStringSecurityDescriptorW(
                descriptor,
                1,
                5,
                &mut value,
                ptr::null_mut(),
            )
        } == 0
        {
            return Err("security_unavailable");
        }
        local_string(value)
    }
    fn verify(&self, directory: &File) -> Result<(), &'static str> {
        let mut descriptor = ptr::null_mut();
        if unsafe {
            GetSecurityInfo(
                directory.as_raw_handle(),
                1,
                5,
                ptr::null_mut(),
                ptr::null_mut(),
                ptr::null_mut(),
                ptr::null_mut(),
                &mut descriptor,
            )
        } != 0
        {
            return Err("security_unavailable");
        }
        let descriptor = Local(descriptor);
        if Self::render(descriptor.0)? != self.canonical {
            return Err("security_mismatch");
        }
        Ok(())
    }
}

type Identity = (u32, u32, u32);
fn identity(file: &File) -> Result<Identity, &'static str> {
    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    unsafe { GetFileInformationByHandle(HANDLE(file.as_raw_handle()), &mut info) }
        .map_err(|_| "identity_unavailable")?;
    Ok((
        info.dwVolumeSerialNumber,
        info.nFileIndexHigh,
        info.nFileIndexLow,
    ))
}

pub fn writable_parent(path: &Path, pinned: &File) -> Result<File, &'static str> {
    let parent = OpenOptions::new()
        .access_mode(0x0012_0084)
        .share_mode(3)
        .custom_flags(0x0220_0000)
        .open(path)
        .map_err(|_| "parent_unavailable")?;
    if identity(&parent)? != identity(pinned)? {
        return Err("identity_mismatch");
    }
    Ok(parent)
}

struct OwnedDirectory {
    file: File,
    identity: Option<Identity>,
    retain: bool,
}

/// Holds only handles returned by successful FILE_CREATE calls in this initialization.
pub struct OwnedDirectories {
    entries: Vec<OwnedDirectory>,
    cleanup_error: Option<&'static str>,
    cleanup_on_drop: bool,
}

impl OwnedDirectories {
    pub fn new() -> Self {
        Self {
            entries: Vec::new(),
            cleanup_error: None,
            cleanup_on_drop: true,
        }
    }

    /// Transfer ownership to a live session. Dropping the session must not
    /// implicitly delete directories; cleanup is an explicit, verified step.
    pub fn into_retained(mut self) -> Self {
        self.cleanup_on_drop = false;
        self
    }

    #[cfg(test)]
    pub fn corrupt_first_identity_for_test(&mut self) {
        if let Some(entry) = self.entries.first_mut() {
            entry.identity = Some((0, 0, 0));
        }
    }

    pub fn create(
        &mut self,
        external_parent: &File,
        parent_index: Option<usize>,
        name: &str,
        path: &Path,
        security: &Security,
    ) -> Result<usize, &'static str> {
        let parent = match parent_index {
            Some(index) => &self.entries.get(index).ok_or("parent_unavailable")?.file,
            None => external_parent,
        };
        let file = create_raw(parent, name, security)?;
        let initial_identity = identity(&file).ok();
        self.entries.push(OwnedDirectory {
            file,
            identity: initial_identity,
            retain: false,
        });
        let index = self.entries.len() - 1;
        let result = verify_created(&self.entries[index].file, path, security, initial_identity);
        if matches!(
            result,
            Err("identity_mismatch" | "reparse_or_not_directory")
        ) {
            self.entries[index].retain = true;
        }
        result?;
        Ok(index)
    }

    pub fn cleanup(&mut self) -> Result<(), &'static str> {
        while let Some(entry) = self.entries.pop() {
            let result = cleanup_one(&entry);
            if let Err(error) = result {
                self.cleanup_error.get_or_insert(error);
            }
            // Closing each child before its parent is essential on Windows.
            drop(entry);
        }
        match self.cleanup_error {
            Some(error) => Err(error),
            None => Ok(()),
        }
    }

    pub fn into_handles(mut self) -> Vec<File> {
        std::mem::take(&mut self.entries)
            .into_iter()
            .map(|entry| entry.file)
            .collect()
    }
}
impl Drop for OwnedDirectories {
    fn drop(&mut self) {
        if self.cleanup_on_drop {
            let _ = self.cleanup();
        }
    }
}

fn cleanup_one(entry: &OwnedDirectory) -> Result<(), &'static str> {
    use std::os::windows::fs::MetadataExt;
    if entry.retain {
        return Err("cleanup_identity_mismatch");
    }
    let expected = entry.identity.ok_or("cleanup_identity_unavailable")?;
    let metadata = entry
        .file
        .metadata()
        .map_err(|_| "cleanup_identity_unavailable")?;
    if !metadata.is_dir() || metadata.file_attributes() & 0x400 != 0 {
        return Err("cleanup_reparse_or_not_directory");
    }
    if identity(&entry.file).map_err(|_| "cleanup_identity_unavailable")? != expected {
        return Err("cleanup_identity_mismatch");
    }
    let disposition = FILE_DISPOSITION_INFO { DeleteFile: true };
    unsafe {
        SetFileInformationByHandle(
            HANDLE(entry.file.as_raw_handle()),
            FileDispositionInfo,
            (&disposition as *const FILE_DISPOSITION_INFO).cast(),
            std::mem::size_of::<FILE_DISPOSITION_INFO>() as u32,
        )
    }
    .map_err(|_| "cleanup_not_empty_or_busy")
}

fn create_raw(parent: &File, name: &str, security: &Security) -> Result<File, &'static str> {
    if name.is_empty() || name == "." || name == ".." || name.contains(['/', '\\', ':', '\0']) {
        return Err("invalid_name");
    }
    let mut wide: Vec<u16> = std::ffi::OsStr::new(name).encode_wide().collect();
    let bytes = u16::try_from(wide.len() * 2).map_err(|_| "invalid_name")?;
    let unicode = UnicodeString {
        length: bytes,
        maximum_length: bytes,
        buffer: wide.as_mut_ptr(),
    };
    let attrs = ObjectAttributes {
        length: std::mem::size_of::<ObjectAttributes>() as u32,
        root: parent.as_raw_handle(),
        name: &unicode,
        attributes: 0x40,
        security: security.descriptor.0,
        qos: ptr::null(),
    };
    let mut raw = ptr::null_mut();
    let mut status = IoStatus {
        status: 0,
        information: 0,
    };
    // FILE_CREATE creates exactly one component relative to the pinned parent;
    // FILE_OPEN_REPARSE_POINT prevents following a colliding reparse point.
    // The security descriptor and all name buffers outlive this synchronous call.
    let result = unsafe {
        NtCreateFile(
            &mut raw,
            0x001f_01ff, // FILE_ALL_ACCESS
            &attrs,
            &mut status,
            ptr::null(),
            0x10,
            3,           // FILE_SHARE_READ | FILE_SHARE_WRITE, no delete sharing
            2,           // FILE_CREATE, never open an existing entry
            0x0020_0021, // FILE_OPEN_REPARSE_POINT | FILE_SYNCHRONOUS_IO_NONALERT | FILE_DIRECTORY_FILE
            ptr::null(),
            0,
        )
    };
    if result < 0 || raw.is_null() {
        return Err("create_failed");
    }
    let file = unsafe { File::from_raw_handle(raw) };
    if status.information != 2 {
        return Err("not_created");
    }
    Ok(file)
}

fn verify_created(
    file: &File,
    path: &Path,
    security: &Security,
    initial: Option<Identity>,
) -> Result<(), &'static str> {
    let metadata = file.metadata().map_err(|_| "metadata_failed")?;
    use std::os::windows::fs::MetadataExt;
    if !metadata.is_dir() || metadata.file_attributes() & 0x400 != 0 {
        return Err("reparse_or_not_directory");
    }
    security.verify(&file)?;
    let reopened = OpenOptions::new()
        .read(true)
        .share_mode(7)
        .custom_flags(0x0220_0000)
        .open(path)
        .map_err(|_| "identity_unavailable")?;
    let expected = initial.ok_or("identity_unavailable")?;
    if identity(&reopened)? != expected || identity(file)? != expected {
        return Err("identity_mismatch");
    }
    Ok(())
}

#[cfg(test)]
pub fn create(
    parent: &File,
    name: &str,
    path: &Path,
    security: &Security,
) -> Result<File, &'static str> {
    let mut owned = OwnedDirectories::new();
    match owned.create(parent, None, name, path, security) {
        Ok(_) => Ok(owned.into_handles().pop().unwrap()),
        Err(error) => match owned.cleanup() {
            Ok(()) => Err(error),
            Err(cleanup) => Err(cleanup),
        },
    }
}
