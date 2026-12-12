# ADB Hub for OpenChamber

[Русский](README.ru.md) | English

ADB Hub lets you launch, force-stop, and restart Android apps, inspect app details and permissions, open links in a selected app, install APKs, capture screenshots, and view Logcat. It requires OpenChamber 2.8.0 or newer, Android Platform Tools (`adb`) on the OpenChamber host, and an Android device or emulator. For Wi-Fi setup, see [Connect over Wi-Fi](#connect-over-wi-fi).

## Install

In **Settings → Extensions**, add ADB Hub using this repository URL:

<https://github.com/ilyasshafigin/openchamber-extension-adb-hub>

To install from a local checkout instead, add the extension directory—the folder containing `package.json`—in **Settings → Extensions**. Confirm the local service launch and requested permissions.

If you are moving an existing ADB Hub installation, choose **Replace** for that extension and approve its permissions again.

ADB commands run on the OpenChamber host, not on the device running the OpenChamber client. The Android device or emulator must be reachable from that host and authorized for ADB. The service requests permission to execute `adb` and `osascript`; the latter is used to copy a captured PNG to the host computer's clipboard on macOS.

## Use ADB Hub

- Open **ADB Hub**, select a device, and search third-party installed apps by package name. **Work Status → ADB** can switch between configured project apps on the selected device. Use the main panel to switch devices or choose a different installed app.
- The selected device and app are saved in the current OpenChamber profile and shared by sessions and worktrees of the same registered project. A selection remains saved while its device is disconnected; actions are unavailable until that same target is available again. **Refresh** rescans connected devices and installed apps.
- **Restart ADB server** beside **Refresh** is available even when no devices are listed. After confirmation, it runs `adb kill-server` and `adb start-server` on the OpenChamber host, then rescans. Restarting the server can interrupt Logcat and other ADB operations, including ones outside OpenChamber.
- When an offline device is present, **Reconnect offline** appears above the device list. It runs `adb reconnect offline` for offline and unauthorized connections globally, not just one device, then rescans. An unauthorized device still requires authorization on the device. The saved selection is preserved; this does not guarantee reconnection, including for wireless devices.
- The main panel shows the app version and version code. **App details** lists the minimum and target SDK levels and the activities, services, receivers, and providers reported by Android. Older devices may not return a component list. Android Simulator does not expose these app details over ADB.
- **Clear data** and **Uninstall** are separate from the launch controls. Before confirming, check the package, device, and Android user. Clearing data removes that app's data for the selected user; uninstalling removes the app and its data for that user. If the Android user or ADB transport changes, or you restart the ADB server from ADB Hub, start the action again and review the target. Neither action changes the saved target, project configuration, or source of an active Logcat capture.
- **Deep Links → Open in app** sends an HTTP(S) or custom-scheme link to the selected app. If that package cannot handle the link, ADB Hub reports a failure instead of opening another app. The link field is not saved.

### Connect over Wi-Fi

ADB Hub can pair and connect an Android device over Wi-Fi from the **Device** section of the main panel. Android Platform Tools (`adb`) still need to be installed on the OpenChamber host, but you do not need to run `adb` yourself or use a terminal or Android Studio.

The phone must be reachable from the OpenChamber host. Being on the same network as a remote OpenChamber client is not enough if the phone cannot be reached from the host.

For a new pairing on Android 11 or later:

1. Enable **Wireless debugging** on the phone and choose **Pair device with pairing code**.
2. In ADB Hub, select **Device → Connect over Wi-Fi**. Enter the pairing IP address and port shown by Android, along with the six-digit pairing code, then select **Pair with code**.
3. After pairing, ADB on the OpenChamber host may connect to the phone automatically. If it does not, follow the manual connection steps below.

If the phone did not connect automatically after pairing, or was paired earlier but was not discovered, select **Connect by address**, enter the IP address and port from the main **Wireless debugging** screen, and select **Connect**. This connection port is different from the pairing port. ADB handles automatic discovery and connection; it can fail, for example if the network blocks mDNS. Pairing or connecting here does not guarantee automatic reconnection later.

<a href="assets/adb-hub.png"><img src="assets/adb-hub.png" width="540" alt="ADB Hub panel showing app controls and the device and app lists"></a>

### Permissions

Open **Permissions** in the main panel to see permissions requested by the selected app and their recorded grant state for the current Android user. **Grant** and **Revoke** are available only when ADB Hub can verify that the runtime permission is changeable; each action asks you to confirm the app, device, and user. **Unknown** does not mean denied. Use **Open system settings** for permissions ADB Hub cannot change. Other Android controls can still affect access.

ADB Hub cannot read or manage app permissions on Android Simulator over ADB.

### Device tools

Open **Device tools** for the selected device:

- **Capture screenshot** previews the full device screen in the panel; **Clear** removes the preview. The panel does not offer saving or downloading the image. Protected Android content may appear blank. **Copy PNG** puts the latest capture on the macOS clipboard of the computer running the OpenChamber service. For copying, the service temporarily writes the PNG to disk and removes the temporary file after the copy attempt. This requires the `osascript` permission. Capture again if the image is no longer available to copy.
- **Install APK** accepts one local `.apk` file up to 128 MiB. Check the device and Android user before installing. If Android reports that the same package is installed, choose **Replace installed app** to update it or **Cancel** to keep the existing version. Android Simulator keeps only one third-party app: installing another APK replaces the previous app without this confirmation, even if their application IDs differ. ADB Hub does not request downgrades or automatically grant permissions. Leaving the panel can stop an upload, but cannot undo an installation already sent to Android. If ADB Hub cannot confirm the result, check the device before trying again. Installing an APK does not change the selected app.

**Clear data**, **Uninstall**, and **Install APK** require `adb` on the OpenChamber host to report a transport ID for the selected device. If ADB Hub says the ID is unavailable, update Android SDK Platform Tools on that host. This check does not verify the device's physical identity or detect every ADB server restart performed outside ADB Hub.

### Project apps

To put commonly used apps first, commit a `.openchamber/adb-hub.json` file at the root of a project:

```json
{
  "apps": [
    { "label": "Example Debug", "applicationId": "com.example.debug" },
    { "label": "Example Release", "applicationId": "com.example.app" }
  ]
}
```

Use each app's exact Android application ID. Entries appear in file order under **Project apps**. A configured app that is not installed on the selected device cannot be selected. Other third-party installed apps remain searchable in the main panel; **Work Status** offers actions only for configured project apps.

In the main panel, use **Add to project** beside an installed app to choose a label and save it to the project checkout shown in the form. This requires OpenChamber popover support and the **Files** permission. It creates a missing configuration file, but does not overwrite invalid JSON or add a duplicate entry. Changes are local until committed. ADB Hub does not share your last selected app or device through this file. Use **Refresh** to pick up manual changes to the app list.

<a href="assets/work-status.png"><img src="assets/work-status.png" width="380" alt="ADB section in Work Status with quick actions for the selected project app"></a>

### Logcat

Open **Logcat** in the ADB Hub panel and select **Start**. A capture stays pinned to the selected device and app; it does not start or switch sources automatically. To change the source, select **Stop**, choose the new target, and start again. **Work Status** actions always use the current project target and can be used while Logcat is running.

**Back to target**, closing the panel, or switching projects does not stop a capture. Switching projects shows the new project's target; reopening Logcat shows the original capture source and recent entries. On physical devices and ordinary Android emulators, restarting the app keeps the capture and updates its process filter when the new process appears. Disabling the extension or restarting its service ends the capture without automatically restarting it.

[Android Simulator](https://github.com/yschimke/android-simulator) sessions started with `--adb` on the OpenChamber host appear as **Android Simulator** in the device list. Logcat needs Simulator 0.42.0 or later and follows the app's current simulator process only. If an APK install or another operation replaces that process, select **Stop**, then **Start** to capture from the new process.

Logcat keeps a bounded buffer in memory. **More → Clear buffer** clears that buffer, not the device's Logcat buffer. The capture filters by app process, not by Android user; it may include entries from the same package in both personal and work profiles. Logs may contain sensitive information; take care before copying or sharing them. Favorites set in ADB Hub stay in the local OpenChamber profile; favorites from the standalone Logcat are not imported.

<a href="assets/logcat.png"><img src="assets/logcat.png" width="680" alt="ADB Hub Logcat capturing entries filtered by the Choreographer tag"></a>

## Development

Use Bun and run these commands from this extension directory:

```sh
bun install --frozen-lockfile
bun run check
bun test
bun run build
bun run guest-check
```

Tests use fake host and command inputs rather than real Android devices. OpenChamber loads the built files and does not compile TypeScript during installation. After changing source files, run the build and include the updated `ui/main.js` and `service/main.js` bundles with the package.

## License

ADB Hub is licensed under the [MIT License](LICENSE). See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for the bundled OpenChamber SDK license.
