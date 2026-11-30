# ADB Hub extension

These instructions apply to this extension directory and should remain useful when it is maintained in an independent repository.

## Source of truth

- Treat the extension manifest, implementation, and tests as the source of truth for behavior and compatibility. Do not document unsupported OpenChamber APIs, permissions, host behavior, or platform guarantees.
- Keep `README.md` and `README.ru.md` aligned when user-visible behavior or setup instructions change. Each README links to the other language version.
- Keep documentation and examples generic to Android applications. Do not add assumptions about a particular product, organization, application ID, or surrounding repository.
- Document installation from the repository URL and from a local checkout.
- Distinguish host-side ADB service execution from the OpenChamber client, and distinguish user confirmation from actions that have already been sent to Android.
- Do not add claims about licensing, releases, continuous integration, or supported platforms unless confirmed by repository sources.

## Development

- Use Bun from this extension directory: `bun install --frozen-lockfile`, `bun run check`, `bun test`, `bun run build`, and `bun run guest-check`.
- Preserve the declared OpenChamber SDK dependency, manifest permissions, and engine compatibility unless a deliberate compatibility change has been made and verified.
- OpenChamber loads the built `ui/main.js` and `service/main.js` bundles; it does not compile TypeScript during installation. When source changes affect these bundles, run the build and include the updated bundles.
- Do not treat tests as real-device validation. Check their fixtures and dependencies before describing what they cover.

## Documentation

- Maintain user-facing documentation in English and Russian. Preserve exact command names, UI labels, paths, identifiers, and configuration keys.
- Keep instructions self-contained within this extension; do not rely on another repository's scripts, files, or setup.
- Project app examples must use neutral labels and generic Android application IDs.
