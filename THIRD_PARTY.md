# Dependencies and notices

The project license covers this repository's original files. No third-party
binary, font, SDK, APK, compiled JavaScript dependency, or Android signing key
is committed.

- [KaTeX](https://github.com/KaTeX/KaTeX), MIT. The optional asset setup obtains the official npm package, verifies its pinned SHA-512, and installs the distribution's license along with its JS, CSS and fonts. No CDN runs in a reader session.
- [Tailcat](https://github.com/tailscale/tailcat), BSD-3-Clause, an optional transport for the Android companion. Install the desktop CLI from the upstream release. Android preparation accepts only the pinned upstream arm64 archive and preserves its license. Binary redistribution is subject to upstream and transitive dependency notices; use upstream's distribution when in doubt.
- PDF import/preview invokes separately installed Poppler command-line programs. They are not redistributed. Python, the Android SDK, Gradle and Android Gradle Plugin retain their own licenses.
- The optional review worker invokes a separately installed Antigravity sidecar command. No Google SDK, service account, credential, access entitlement or proprietary agent executable is distributed. This is an independent project, not an official Google or Tailscale product.
