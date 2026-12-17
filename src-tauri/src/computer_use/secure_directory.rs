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
    Storage::FileSystem::{GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION},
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

fn identity(file: &File) -> Result<(u32, u32, u32), &'static str> {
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

pub fn create(
    parent: &File,
    name: &str,
    path: &Path,
    security: &Security,
) -> Result<File, &'static str> {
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
    if identity(&reopened)? != identity(&file)? {
        return Err("identity_mismatch");
    }
    Ok(file)
}
