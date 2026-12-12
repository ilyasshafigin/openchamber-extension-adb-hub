# Changelog

## [0.6.0]

### Added

- Warn before installing an APK on Android Simulator that it replaces the currently installed third-party app, even if their application IDs differ.

### Fixed

- Explain that **App details** and **Permissions** are unavailable over ADB on Android Simulator instead of offering to retry.
- Show a single project-context message in **Work Status → ADB** when no project can be identified, instead of disabled controls and a misleading Refresh prompt.

## [0.5.0]

### Added

- Detect Android Simulator sessions launched with `--adb` and support Logcat for the current app process on Android Simulator 0.42.0 or later.
- Add **Clear** to remove the screenshot preview.

### Changed

- Confirm APK replacement on physical devices and standard Android emulators when the same package is already installed. Android Simulator installs do not show this confirmation.
- Move **Copy PNG** above the screenshot preview, beside **Clear**.

## [0.4.1]

### Added

- Enable the ADB Hub panel on mobile.

## [0.4.0]

### Added

- Pair and connect Android devices over Wi-Fi.

### Fixed

- Bind protected ADB actions to a snapshot of the selected device transport.

## [0.3.0]

### Added

- Add ADB recovery controls for restarting the ADB server and reconnecting offline devices.

## [0.2.0]

### Added

- App lifecycle controls, app details and permissions, and deep links.
- Project apps and Work Status actions, APK installation, and filtered Logcat.
- Screenshot capture with macOS clipboard copying.
