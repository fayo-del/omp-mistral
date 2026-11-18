# PSX2 Android APK — build delivery

Built from source: [izzy2lost/PSX2](https://github.com/izzy2lost/PSX2) (the OSS Android port of PCSX2), `master` @ `ab05626` ("bump version"), plus the two patches in `patches/`.

## APK

| | |
|---|---|
| File | `PSX2_34_202611141225-release.apk` |
| Package | `com.izzy2lost.psx2` v1.3.2 (versionCode 34) |
| ABI | `arm64-v8a` only |
| Min SDK | 26 (Android 8.0) |
| Target SDK | 36 |
| Size | ~20 MB |
| Signing | Debug key (no release keystore configured) — installable, not Play-Store signed |
| SHA-256 | see `PSX2_apk.sha256` |

`apksigner verify` passes. Requires a legally-dumped PS2 BIOS (not included) and ARM64 hardware.

## Patches applied on top of upstream

1. **`0001-Fix-PiP-broadcast-receiver-leak.patch`** — the Picture-in-Picture `TOGGLE_PAUSE` broadcast receiver in `MainActivity` was registered anonymously and never unregistered, leaking the Activity on every destroy. It is now a field, double-registration is guarded, and it is unregistered in `onDestroy()`.
2. **`0002-Exclude-RetroAchievements-credentials-from-backups.patch`** — the app stores RetroAchievements credentials (session token and a saved password) in the `RetroAchievements` SharedPreferences while `allowBackup="true"` was set with empty template backup rules, so credentials were included in Android cloud backups and device transfers. Both `backup_rules.xml` and `data_extraction_rules.xml` now exclude `RetroAchievements.xml`.

Apply with `git apply patches/*.patch` from the PSX2 repo root.

## How it was built

JDK 21 (Corretto), Android SDK with platform 37 / build-tools 36.1.0 / CMake 3.22.1, NDK 30.0.15729638-beta2 — the exact versions pinned by the project. Command: `./gradlew :app:assembleRelease` (falls back to debug signing when no `keystore.properties` is present).
