fn main() {
    println!("cargo:rerun-if-env-changed=ML_API_BASE");
    tauri_build::build()
}
