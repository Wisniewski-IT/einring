# Changelog

All notable changes to this project are documented here. Format: [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) (`+wit/common/conventions/changelog.md`); versions follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.4.0](https://github.com/Wisniewski-IT/einring/compare/einring-v0.3.3...einring-v0.4.0) (2026-12-30)


### Features

* **desktop:** activate the Tauri shell and add transcription spike ([7c75010](https://github.com/Wisniewski-IT/einring/commit/7c75010774afc8f34ab3a6366be5644a03806a01))
* **desktop:** add transcription module and dictation support ([d349925](https://github.com/Wisniewski-IT/einring/commit/d3499250d18710c2ef6b58835a22c6687e4e9280))
* **transcribe,desktop:** add speaker renaming and server configuration ([5772d86](https://github.com/Wisniewski-IT/einring/commit/5772d86ca0c9569514029131bd644f129c7842b3))
* **transcribe:** add localized default titles to saved transcripts ([eb99217](https://github.com/Wisniewski-IT/einring/commit/eb99217d51079cf45c7abf3e7ca8ec08d7bcb5c5))


### Bug Fixes

* add per-user module visibility checks and hide aufmass when no tables are readable; support reusable whitelabel APK builds with repo icons and configurable icon backgrounds, and document customer variants ([c9604e6](https://github.com/Wisniewski-IT/einring/commit/c9604e6eeb3b3490a44ed630d622ef0c93618eb5))
* **auth:** enable refresh-token renewal for native and desktop OIDC ([f8be6ef](https://github.com/Wisniewski-IT/einring/commit/f8be6ef4b0138d01fa8e062b43c74fdd170782da))
* **bff:** stop echoing raw error messages on 5xx responses ([87fa08a](https://github.com/Wisniewski-IT/einring/commit/87fa08a10f464205173ddd255cf028be157de822))
* **desktop:** tolerate conflicting dictation hotkeys ([2cc022e](https://github.com/Wisniewski-IT/einring/commit/2cc022e0ffdfea680e2844bf471c15d272635ccf))
* **einnote:** wire the GitLab backend through EinNote and restore a green lint/typecheck baseline ([25cc91c](https://github.com/Wisniewski-IT/einring/commit/25cc91c3f3488a44f3548a98a06eb0e6d0b2fd22))

## [Unreleased]

### Added

- Android MDM managed configuration: `einring_api_url` restriction schema (`res/xml/app_restrictions.xml` + `APP_RESTRICTIONS` manifest hook) and an `AppConfig` Capacitor plugin; a value pushed by the MDM overrides the baked `VITE_API_URL` at startup, unset keeps the build default — verified target is Samsung Knox Manage (spec `+wit/specs/common/android-appconfig/`, A50).

## [<version>] - <YYYY-MM-DD>

### Added

### Changed

### Deprecated

### Removed

### Fixed

### Security
