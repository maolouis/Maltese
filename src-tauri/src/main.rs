// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    // 必须在创建任何线程、COM、Tauri Builder 或读取路径前修正工作目录与 DLL 搜索目录，
    // 阻断 Windows 开机自启（cwd=C:\Windows\System32）引起的路径/DLL/初始化异常。
    let _ = maltese_assistant_lib::init_early_process_env();
    maltese_assistant_lib::run()
}
