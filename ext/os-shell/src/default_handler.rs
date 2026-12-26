//! Per-user Windows Shell folder handler, Win+E and desktop "This PC" integration
//! (HKCU, zero UAC, reversible).

use nsh_core::prelude::*;

/// Current Windows Shell integration state for VeloFiles.
#[derive(Debug, Clone, PartialEq, JsObject)]
pub struct ShellIntegrationStatus {
    /// True when running as a packaged standalone VeloFiles executable on Windows.
    pub available: bool,
    /// Full path to the current executable.
    pub exe_path: String,
    /// True when HKCU registers this executable as the default folder handler.
    pub default_folder_handler: bool,
    /// True when HKCU routes Win+E / File Explorer taskbar icon to this executable.
    pub win_e_handler: bool,
    /// True when HKCU routes the desktop "This PC" icon to this executable.
    pub this_pc_handler: bool,
}

/// Canonical `HKCU\...\Run` value name written by VeloFiles on Windows.
pub(crate) const AUTOSTART_VALUE_NAME: &str = "VeloFiles";
/// Legacy `HKCU\...\Run` value name previously written using the bundle identifier.
pub(crate) const LEGACY_AUTOSTART_VALUE_NAME: &str = "io.github.shixiaozhong.velofiles";
/// Command-line flag passed when Windows launches VeloFiles automatically at user sign-in.
pub(crate) const AUTOSTART_FLAG: &str = "--autostart";
/// Command-line flag passed when Windows launches VeloFiles from the desktop "This PC" icon.
pub(crate) const THIS_PC_FLAG: &str = "--this-pc";

/// Formats the Windows `Run` registry command line for login auto-start.
pub(crate) fn format_autostart_command(exe_path: &str) -> String {
    format!("\"{exe_path}\" {AUTOSTART_FLAG}")
}

/// Formats the Windows shell verb command line for the desktop "This PC" icon.
pub(crate) fn format_this_pc_command(exe_path: &str) -> String {
    format!("\"{exe_path}\" {THIS_PC_FLAG}")
}

/// Extracts the leading executable path token from a Windows command line (quoted or unquoted).
fn extract_command_executable(cmd: &str) -> &str {
    let trimmed = cmd.trim();
    if let Some(rest) = trimmed.strip_prefix('"') {
        if let Some(end) = rest.find('"') {
            return &rest[..end];
        }
        return rest;
    }
    trimmed.split_whitespace().next().unwrap_or("")
}

/// Returns true when a Windows command line targets `exe_path` (case-insensitive).
pub(crate) fn command_targets_exe(cmd: &str, exe_path: &str) -> bool {
    if exe_path.is_empty() {
        return false;
    }
    let cmd_exe = extract_command_executable(cmd);
    if cmd_exe.is_empty() {
        return false;
    }
    cmd_exe.eq_ignore_ascii_case(exe_path)
}

/// Returns true when `cmd` already passes `--autostart` (or `/autostart` / `-autostart`).
pub(crate) fn command_has_autostart_flag(cmd: &str) -> bool {
    let trimmed = cmd.trim();
    let after_exe = if let Some(rest) = trimmed.strip_prefix('"') {
        rest.find('"').map(|i| &rest[i + 1..]).unwrap_or("")
    } else {
        trimmed
            .find(char::is_whitespace)
            .map(|i| &trimmed[i..])
            .unwrap_or("")
    };
    after_exe.split_whitespace().any(|tok| {
        let cleaned = tok.trim_matches('"');
        cleaned.eq_ignore_ascii_case(AUTOSTART_FLAG)
            || cleaned.eq_ignore_ascii_case("/autostart")
            || cleaned.eq_ignore_ascii_case("-autostart")
    })
}

/// Returns true when a `HKCU\...\Run` entry belongs to VeloFiles (either matching the current
/// executable path or using one of VeloFiles' own value names pointing at `velofiles.exe`).
pub(crate) fn is_velofiles_run_entry(value_name: &str, cmd: &str, exe_path: &str) -> bool {
    if command_targets_exe(cmd, exe_path) {
        return true;
    }
    if value_name.eq_ignore_ascii_case(AUTOSTART_VALUE_NAME)
        || value_name.eq_ignore_ascii_case(LEGACY_AUTOSTART_VALUE_NAME)
    {
        let cmd_exe = extract_command_executable(cmd);
        let lower = cmd_exe.to_ascii_lowercase();
        return lower.ends_with("velofiles.exe") || lower.ends_with("velofiles");
    }
    false
}

/// Decodes a Windows `StartupApproved\Run` `REG_BINARY` payload: an odd first byte (`0x03`, `0x05`,
/// etc.) indicates the user disabled the item in Task Manager or Windows Settings → Startup.
pub(crate) fn is_startup_approved_disabled(bytes: &[u8]) -> bool {
    bytes.first().map(|b| (b & 1) == 1).unwrap_or(false)
}

#[cfg(windows)]
mod imp {
    use super::{
        AUTOSTART_VALUE_NAME, ShellIntegrationStatus, command_has_autostart_flag,
        command_targets_exe, format_autostart_command, format_this_pc_command,
        is_startup_approved_disabled, is_velofiles_run_entry,
    };
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use std::path::Path;
    use windows::Win32::Foundation::{ERROR_MORE_DATA, ERROR_NO_MORE_ITEMS, ERROR_SUCCESS};
    use windows::Win32::System::Registry::{
        HKEY, HKEY_CURRENT_USER, KEY_QUERY_VALUE, KEY_READ, KEY_SET_VALUE, REG_BINARY,
        REG_EXPAND_SZ, REG_SZ, REG_VALUE_TYPE, RegCloseKey, RegCreateKeyW, RegDeleteKeyW,
        RegDeleteValueW, RegEnumValueW, RegOpenKeyExW, RegQueryValueExW, RegSetValueExW,
    };
    use windows::Win32::UI::Shell::{SHCNE_ASSOCCHANGED, SHCNF_IDLIST, SHChangeNotify};
    use windows::core::{PCWSTR, PWSTR};

    const FOLDER_CMD_KEY: &str = r"Software\Classes\Folder\shell\open\command";
    const FOLDER_EXPLORE_CMD_KEY: &str = r"Software\Classes\Folder\shell\explore\command";
    const DIRECTORY_CMD_KEY: &str = r"Software\Classes\Directory\shell\open\command";
    const DRIVE_CMD_KEY: &str = r"Software\Classes\Drive\shell\open\command";
    const WIN_E_CMD_KEY: &str =
        r"Software\Classes\CLSID\{52205fd8-5dfb-447d-801a-d0b52f2e83e1}\shell\opennewwindow\command";
    // Double-clicking the desktop "This PC" item runs its DEFAULT shell verb, and the `open` verb
    // is supplied by the namespace extension itself, so `shell\open\command` is never consulted.
    // Register a dedicated verb and name it as the default instead.
    const THIS_PC_VERB: &str = "velofiles";
    const THIS_PC_SHELL_KEY: &str =
        r"Software\Classes\CLSID\{20D04FE0-3AEA-1069-A2D8-08002B30309D}\shell";
    const THIS_PC_VERB_KEY: &str =
        r"Software\Classes\CLSID\{20D04FE0-3AEA-1069-A2D8-08002B30309D}\shell\velofiles";
    const THIS_PC_CMD_KEY: &str =
        r"Software\Classes\CLSID\{20D04FE0-3AEA-1069-A2D8-08002B30309D}\shell\velofiles\command";
    const RUN_KEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";
    const STARTUP_APPROVED_RUN_KEY: &str =
        r"Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run";

    fn to_wide(s: &str) -> Vec<u16> {
        OsStr::new(s).encode_wide().chain(std::iter::once(0)).collect()
    }

    fn current_exe_info() -> (bool, String) {
        let Ok(path) = std::env::current_exe() else {
            return (false, String::new());
        };
        let exe_str = path.to_string_lossy().to_string();
        let stem = path
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        let is_dev_host = stem.is_empty()
            || stem == "nsh"
            || stem.starts_with("nsh-")
            || stem.starts_with("nsh_")
            || stem == "cargo"
            || stem.contains("test")
            || stem.contains("runner");
        (!is_dev_host && Path::new(&exe_str).is_file(), exe_str)
    }

    fn read_default_reg_sz(subkey: &str) -> Option<String> {
        let wide_key = to_wide(subkey);
        let mut hkey = HKEY::default();
        let rc = unsafe {
            RegOpenKeyExW(
                HKEY_CURRENT_USER,
                PCWSTR(wide_key.as_ptr()),
                0,
                KEY_QUERY_VALUE,
                &mut hkey,
            )
        };
        if rc != ERROR_SUCCESS {
            return None;
        }
        let mut reg_type = REG_VALUE_TYPE(0);
        let mut byte_len = 0u32;
        let rc_len = unsafe {
            RegQueryValueExW(
                hkey,
                PCWSTR::null(),
                None,
                Some(&mut reg_type),
                None,
                Some(&mut byte_len),
            )
        };
        if rc_len != ERROR_SUCCESS || byte_len < 2 || reg_type != REG_SZ {
            unsafe {
                let _ = RegCloseKey(hkey);
            }
            return None;
        }
        let mut buf = vec![0u16; (byte_len as usize).div_ceil(2)];
        let rc_val = unsafe {
            RegQueryValueExW(
                hkey,
                PCWSTR::null(),
                None,
                Some(&mut reg_type),
                Some(buf.as_mut_ptr() as *mut u8),
                Some(&mut byte_len),
            )
        };
        unsafe {
            let _ = RegCloseKey(hkey);
        }
        if rc_val != ERROR_SUCCESS {
            return None;
        }
        while buf.last() == Some(&0) {
            buf.pop();
        }
        Some(String::from_utf16_lossy(&buf))
    }

    fn write_command_key(subkey: &str, command: &str) -> Result<(), String> {
        let wide_key = to_wide(subkey);
        let mut hkey = HKEY::default();
        let rc = unsafe { RegCreateKeyW(HKEY_CURRENT_USER, PCWSTR(wide_key.as_ptr()), &mut hkey) };
        if rc != ERROR_SUCCESS {
            return Err(format!("Failed to create registry key {subkey}: {rc:?}"));
        }

        let wide_cmd = to_wide(command);
        let cmd_bytes = unsafe {
            std::slice::from_raw_parts(wide_cmd.as_ptr() as *const u8, wide_cmd.len() * 2)
        };
        let rc_cmd = unsafe { RegSetValueExW(hkey, PCWSTR::null(), 0, REG_SZ, Some(cmd_bytes)) };

        // Set empty DelegateExecute so Windows Shell executes our command instead of delegating to Explorer.
        let wide_delegate = to_wide("DelegateExecute");
        let empty_wide: [u16; 1] = [0];
        let empty_bytes =
            unsafe { std::slice::from_raw_parts(empty_wide.as_ptr() as *const u8, 2) };
        let rc_del = unsafe {
            RegSetValueExW(
                hkey,
                PCWSTR(wide_delegate.as_ptr()),
                0,
                REG_SZ,
                Some(empty_bytes),
            )
        };

        unsafe {
            let _ = RegCloseKey(hkey);
        }

        if rc_cmd != ERROR_SUCCESS {
            return Err(format!("Failed to set command value for {subkey}: {rc_cmd:?}"));
        }
        if rc_del != ERROR_SUCCESS {
            return Err(format!("Failed to set DelegateExecute for {subkey}: {rc_del:?}"));
        }
        Ok(())
    }

    fn delete_key_if_exists(subkey: &str) {
        let wide_key = to_wide(subkey);
        unsafe {
            // RegDeleteKeyW only deletes empty keys, so pruning parent keys is safe and never
            // removes unrelated user registrations.
            let _ = RegDeleteKeyW(HKEY_CURRENT_USER, PCWSTR(wide_key.as_ptr()));
        }
    }

    fn notify_shell_assoc_changed() {
        unsafe {
            SHChangeNotify(SHCNE_ASSOCCHANGED, SHCNF_IDLIST, None, None);
        }
    }

    fn command_matches_exe(cmd: Option<String>, exe_path: &str) -> bool {
        if exe_path.is_empty() {
            return false;
        }
        cmd.map(|v| v.to_ascii_lowercase().contains(&exe_path.to_ascii_lowercase()))
            .unwrap_or(false)
    }

    pub fn status() -> ShellIntegrationStatus {
        let (available, exe_path) = current_exe_info();
        let default_folder_handler =
            command_matches_exe(read_default_reg_sz(FOLDER_CMD_KEY), &exe_path);
        let win_e_handler = command_matches_exe(read_default_reg_sz(WIN_E_CMD_KEY), &exe_path);
        let this_pc_handler = command_matches_exe(read_default_reg_sz(THIS_PC_CMD_KEY), &exe_path);
        ShellIntegrationStatus {
            available,
            exe_path,
            default_folder_handler,
            win_e_handler,
            this_pc_handler,
        }
    }

    /// Returns command-line arguments passed to the packaged VeloFiles executable on cold start
    /// (excluding argv[0]), or an empty list when running inside the `nsh` dev/test runner.
    pub fn launch_args() -> Vec<String> {
        let (available, _) = current_exe_info();
        if !available {
            return Vec::new();
        }
        std::env::args().skip(1).collect()
    }

    pub fn set_default_folder_handler(enabled: bool) -> Result<bool, String> {
        let (available, exe_path) = current_exe_info();
        if enabled {
            if !available {
                return Err("UNAVAILABLE: packaged release build required".to_owned());
            }
            let cmd = format!("\"{exe_path}\" \"%1\"");
            write_command_key(FOLDER_CMD_KEY, &cmd)?;
            write_command_key(FOLDER_EXPLORE_CMD_KEY, &cmd)?;
            write_command_key(DIRECTORY_CMD_KEY, &cmd)?;
            // A drive root ends in a backslash, which would escape the closing
            // quote in a quoted "%1". Drive letters contain no whitespace.
            write_command_key(DRIVE_CMD_KEY, &format!("\"{exe_path}\" %1"))?;
            notify_shell_assoc_changed();
            Ok(true)
        } else {
            delete_key_if_exists(FOLDER_CMD_KEY);
            delete_key_if_exists(r"Software\Classes\Folder\shell\open");
            delete_key_if_exists(FOLDER_EXPLORE_CMD_KEY);
            delete_key_if_exists(r"Software\Classes\Folder\shell\explore");
            delete_key_if_exists(r"Software\Classes\Folder\shell");
            delete_key_if_exists(r"Software\Classes\Folder");

            if command_matches_exe(read_default_reg_sz(DRIVE_CMD_KEY), &exe_path) {
                delete_key_if_exists(DRIVE_CMD_KEY);
                delete_key_if_exists(r"Software\Classes\Drive\shell\open");
            }
            delete_key_if_exists(DIRECTORY_CMD_KEY);
            delete_key_if_exists(r"Software\Classes\Directory\shell\open");
            delete_key_if_exists(r"Software\Classes\Directory\shell");
            delete_key_if_exists(r"Software\Classes\Directory");

            notify_shell_assoc_changed();
            Ok(false)
        }
    }

    fn enum_run_values() -> Vec<(String, String)> {
        let wide_key = to_wide(RUN_KEY);
        let mut hkey = HKEY::default();
        let rc = unsafe {
            RegOpenKeyExW(
                HKEY_CURRENT_USER,
                PCWSTR(wide_key.as_ptr()),
                0,
                KEY_READ,
                &mut hkey,
            )
        };
        if rc != ERROR_SUCCESS {
            return Vec::new();
        }
        let mut out = Vec::new();
        let mut index = 0u32;
        loop {
            let mut name_buf = vec![0u16; 256];
            let mut name_len = name_buf.len() as u32;
            let mut value_type = 0u32;
            let mut data_buf = vec![0u8; 2048];
            let mut data_len = data_buf.len() as u32;

            let rc_enum = unsafe {
                RegEnumValueW(
                    hkey,
                    index,
                    PWSTR(name_buf.as_mut_ptr()),
                    &mut name_len,
                    None,
                    Some(&mut value_type),
                    Some(data_buf.as_mut_ptr()),
                    Some(&mut data_len),
                )
            };
            if rc_enum == ERROR_NO_MORE_ITEMS {
                break;
            }
            if rc_enum == ERROR_MORE_DATA {
                // Retry once with expanded buffers for unusually long command lines.
                let mut big_name = vec![0u16; (name_len as usize).saturating_add(2).max(512)];
                let mut big_name_len = big_name.len() as u32;
                let mut big_data = vec![0u8; (data_len as usize).saturating_add(4).max(4096)];
                let mut big_data_len = big_data.len() as u32;
                let rc_retry = unsafe {
                    RegEnumValueW(
                        hkey,
                        index,
                        PWSTR(big_name.as_mut_ptr()),
                        &mut big_name_len,
                        None,
                        Some(&mut value_type),
                        Some(big_data.as_mut_ptr()),
                        Some(&mut big_data_len),
                    )
                };
                index += 1;
                if rc_retry != ERROR_SUCCESS {
                    continue;
                }
                name_buf = big_name;
                name_len = big_name_len;
                data_buf = big_data;
                data_len = big_data_len;
            } else {
                index += 1;
                if rc_enum != ERROR_SUCCESS {
                    continue;
                }
            }

            let vtype = REG_VALUE_TYPE(value_type);
            if vtype != REG_SZ && vtype != REG_EXPAND_SZ {
                continue;
            }
            let name = String::from_utf16_lossy(&name_buf[..name_len as usize]);
            let u16_count = (data_len as usize) / 2;
            let mut wide_val = Vec::with_capacity(u16_count);
            for chunk in data_buf[..u16_count * 2].chunks_exact(2) {
                wide_val.push(u16::from_le_bytes([chunk[0], chunk[1]]));
            }
            while wide_val.last() == Some(&0) {
                wide_val.pop();
            }
            out.push((name, String::from_utf16_lossy(&wide_val)));
        }
        unsafe {
            let _ = RegCloseKey(hkey);
        }
        out
    }

    fn is_run_value_disabled_by_windows(value_name: &str) -> bool {
        let wide_key = to_wide(STARTUP_APPROVED_RUN_KEY);
        let mut hkey = HKEY::default();
        let rc = unsafe {
            RegOpenKeyExW(
                HKEY_CURRENT_USER,
                PCWSTR(wide_key.as_ptr()),
                0,
                KEY_QUERY_VALUE,
                &mut hkey,
            )
        };
        if rc != ERROR_SUCCESS {
            return false;
        }
        let wide_name = to_wide(value_name);
        let mut reg_type = REG_VALUE_TYPE(0);
        let mut byte_len = 0u32;
        let rc_len = unsafe {
            RegQueryValueExW(
                hkey,
                PCWSTR(wide_name.as_ptr()),
                None,
                Some(&mut reg_type),
                None,
                Some(&mut byte_len),
            )
        };
        if rc_len != ERROR_SUCCESS || byte_len == 0 || reg_type != REG_BINARY {
            unsafe {
                let _ = RegCloseKey(hkey);
            }
            return false;
        }
        let mut buf = vec![0u8; byte_len as usize];
        let rc_val = unsafe {
            RegQueryValueExW(
                hkey,
                PCWSTR(wide_name.as_ptr()),
                None,
                Some(&mut reg_type),
                Some(buf.as_mut_ptr()),
                Some(&mut byte_len),
            )
        };
        unsafe {
            let _ = RegCloseKey(hkey);
        }
        if rc_val != ERROR_SUCCESS {
            return false;
        }
        is_startup_approved_disabled(&buf[..byte_len as usize])
    }

    fn write_named_reg_sz(subkey: &str, value_name: &str, value: &str) -> Result<(), String> {
        let wide_key = to_wide(subkey);
        let mut hkey = HKEY::default();
        let rc = unsafe { RegCreateKeyW(HKEY_CURRENT_USER, PCWSTR(wide_key.as_ptr()), &mut hkey) };
        if rc != ERROR_SUCCESS {
            return Err(format!("Failed to create registry key {subkey}: {rc:?}"));
        }
        let wide_name = to_wide(value_name);
        let wide_val = to_wide(value);
        let val_bytes = unsafe {
            std::slice::from_raw_parts(wide_val.as_ptr() as *const u8, wide_val.len() * 2)
        };
        let rc_set = unsafe {
            RegSetValueExW(
                hkey,
                PCWSTR(wide_name.as_ptr()),
                0,
                REG_SZ,
                Some(val_bytes),
            )
        };
        unsafe {
            let _ = RegCloseKey(hkey);
        }
        if rc_set != ERROR_SUCCESS {
            return Err(format!(
                "Failed to write registry value {subkey}\\{value_name}: {rc_set:?}"
            ));
        }
        Ok(())
    }

    fn delete_named_reg_value(subkey: &str, value_name: &str) {
        let wide_key = to_wide(subkey);
        let mut hkey = HKEY::default();
        let rc = unsafe {
            RegOpenKeyExW(
                HKEY_CURRENT_USER,
                PCWSTR(wide_key.as_ptr()),
                0,
                KEY_SET_VALUE,
                &mut hkey,
            )
        };
        if rc != ERROR_SUCCESS {
            return;
        }
        let wide_name = to_wide(value_name);
        unsafe {
            let _ = RegDeleteValueW(hkey, PCWSTR(wide_name.as_ptr()));
            let _ = RegCloseKey(hkey);
        }
    }

    /// Inspects Windows `HKCU\...\Run` for VeloFiles, migrating any enabled legacy entry to include
    /// `--autostart` under the canonical `VeloFiles` value name without overriding a Task Manager
    /// disable state. Returns `"enabled"`, `"disabled_by_os"`, or `"absent"`.
    pub fn sync_windows_launch_at_login() -> String {
        let (available, exe_path) = current_exe_info();
        if !available {
            return "absent".to_owned();
        }
        let matches: Vec<(String, String)> = enum_run_values()
            .into_iter()
            .filter(|(name, cmd)| is_velofiles_run_entry(name, cmd, &exe_path))
            .collect();
        if matches.is_empty() {
            return "absent".to_owned();
        }
        let enabled_matches: Vec<&(String, String)> = matches
            .iter()
            .filter(|(name, _)| !is_run_value_disabled_by_windows(name))
            .collect();
        if enabled_matches.is_empty() {
            return "disabled_by_os".to_owned();
        }

        let already_canonical = matches.len() == 1
            && matches[0].0 == AUTOSTART_VALUE_NAME
            && command_targets_exe(&matches[0].1, &exe_path)
            && command_has_autostart_flag(&matches[0].1);

        if !already_canonical {
            let desired = format_autostart_command(&exe_path);
            if write_named_reg_sz(RUN_KEY, AUTOSTART_VALUE_NAME, &desired).is_ok() {
                for (name, _) in &matches {
                    if name != AUTOSTART_VALUE_NAME {
                        delete_named_reg_value(RUN_KEY, name);
                        delete_named_reg_value(STARTUP_APPROVED_RUN_KEY, name);
                    }
                }
            }
        }
        "enabled".to_owned()
    }

    /// Enables or disables VeloFiles' Windows login auto-start entry (`HKCU\...\Run\VeloFiles`),
    /// always passing `--autostart` and removing any duplicate legacy entries.
    pub fn set_windows_launch_at_login(enabled: bool) -> Result<bool, String> {
        let (available, exe_path) = current_exe_info();
        if !available {
            return Err("UNAVAILABLE: packaged release build required".to_owned());
        }
        let matches: Vec<(String, String)> = enum_run_values()
            .into_iter()
            .filter(|(name, cmd)| is_velofiles_run_entry(name, cmd, &exe_path))
            .collect();

        if enabled {
            let desired = format_autostart_command(&exe_path);
            write_named_reg_sz(RUN_KEY, AUTOSTART_VALUE_NAME, &desired)?;
            // Clear any prior Windows Task Manager disabled flag for our entry since the user
            // explicitly turned launch-at-login on inside VeloFiles Settings.
            delete_named_reg_value(STARTUP_APPROVED_RUN_KEY, AUTOSTART_VALUE_NAME);
            for (name, _) in &matches {
                if name != AUTOSTART_VALUE_NAME {
                    delete_named_reg_value(RUN_KEY, name);
                    delete_named_reg_value(STARTUP_APPROVED_RUN_KEY, name);
                }
            }
            Ok(true)
        } else {
            for (name, _) in &matches {
                delete_named_reg_value(RUN_KEY, name);
                delete_named_reg_value(STARTUP_APPROVED_RUN_KEY, name);
            }
            delete_named_reg_value(RUN_KEY, AUTOSTART_VALUE_NAME);
            delete_named_reg_value(STARTUP_APPROVED_RUN_KEY, AUTOSTART_VALUE_NAME);
            Ok(false)
        }
    }

    pub fn set_win_e_handler(enabled: bool) -> Result<bool, String> {
        let (available, exe_path) = current_exe_info();
        if enabled {
            if !available {
                return Err("UNAVAILABLE: packaged release build required".to_owned());
            }
            let cmd = format!("\"{exe_path}\"");
            write_command_key(WIN_E_CMD_KEY, &cmd)?;
            notify_shell_assoc_changed();
            Ok(true)
        } else {
            delete_key_if_exists(WIN_E_CMD_KEY);
            delete_key_if_exists(
                r"Software\Classes\CLSID\{52205fd8-5dfb-447d-801a-d0b52f2e83e1}\shell\opennewwindow",
            );
            delete_key_if_exists(
                r"Software\Classes\CLSID\{52205fd8-5dfb-447d-801a-d0b52f2e83e1}\shell",
            );
            delete_key_if_exists(
                r"Software\Classes\CLSID\{52205fd8-5dfb-447d-801a-d0b52f2e83e1}",
            );
            notify_shell_assoc_changed();
            Ok(false)
        }
    }

    pub fn set_this_pc_handler(enabled: bool) -> Result<bool, String> {
        let (available, exe_path) = current_exe_info();
        if enabled {
            if !available {
                return Err("UNAVAILABLE: packaged release build required".to_owned());
            }
            write_named_reg_sz(THIS_PC_CMD_KEY, "", &format_this_pc_command(&exe_path))?;
            write_named_reg_sz(THIS_PC_VERB_KEY, "", "VeloFiles")?;
            write_named_reg_sz(THIS_PC_SHELL_KEY, "", THIS_PC_VERB)?;
            notify_shell_assoc_changed();
            Ok(true)
        } else {
            // Only drop the default verb when it is ours, then prune the keys we created.
            if read_default_reg_sz(THIS_PC_SHELL_KEY).as_deref() == Some(THIS_PC_VERB) {
                delete_named_reg_value(THIS_PC_SHELL_KEY, "");
            }
            delete_key_if_exists(THIS_PC_CMD_KEY);
            delete_key_if_exists(THIS_PC_VERB_KEY);
            delete_key_if_exists(THIS_PC_SHELL_KEY);
            delete_key_if_exists(
                r"Software\Classes\CLSID\{20D04FE0-3AEA-1069-A2D8-08002B30309D}",
            );
            notify_shell_assoc_changed();
            Ok(false)
        }
    }
}

#[cfg(not(windows))]
mod imp {
    use super::ShellIntegrationStatus;

    pub fn status() -> ShellIntegrationStatus {
        ShellIntegrationStatus {
            available: false,
            exe_path: String::new(),
            default_folder_handler: false,
            win_e_handler: false,
            this_pc_handler: false,
        }
    }

    pub fn launch_args() -> Vec<String> {
        Vec::new()
    }

    pub fn set_default_folder_handler(_enabled: bool) -> Result<bool, String> {
        Err("UNAVAILABLE: Windows only".to_owned())
    }

    pub fn set_win_e_handler(_enabled: bool) -> Result<bool, String> {
        Err("UNAVAILABLE: Windows only".to_owned())
    }

    pub fn set_this_pc_handler(_enabled: bool) -> Result<bool, String> {
        Err("UNAVAILABLE: Windows only".to_owned())
    }

    pub fn sync_windows_launch_at_login() -> String {
        "absent".to_owned()
    }

    pub fn set_windows_launch_at_login(_enabled: bool) -> Result<bool, String> {
        Err("UNAVAILABLE: Windows only".to_owned())
    }
}

pub use imp::{
    launch_args, set_default_folder_handler, set_this_pc_handler, set_win_e_handler,
    set_windows_launch_at_login, status, sync_windows_launch_at_login,
};
