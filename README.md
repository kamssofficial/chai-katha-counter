# Chai Katha Counter

Native Windows counter app for Chai Katha: wraps https://chai-katha.surge.sh/?station=1 in a normal window with silent thermal printing (replaces Chrome --kiosk/--kiosk-printing) and auto-updates via GitHub Releases.

- Tag `v*` pushes build the NSIS installer on GitHub Actions and publish a release with `latest.yml`.
- Installs per-user, creates a desktop shortcut, starts on Windows login.
