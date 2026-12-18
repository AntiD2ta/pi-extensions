# Upstream provenance

This directory is a maintained source copy of [MasuRii/pi-tool-display](https://github.com/MasuRii/pi-tool-display) at [v0.5.0](https://github.com/MasuRii/pi-tool-display/releases/tag/v0.5.0), commit [91cef7580078371f8dc49a8607222807ad6a424d](https://github.com/MasuRii/pi-tool-display/commit/91cef7580078371f8dc49a8607222807ad6a424d). It does not retain the upstream Git history.

The copied source is MIT-licensed. Preserve [LICENSE](LICENSE), [NOTICE](NOTICE), this file, upstream attribution, and the upstream changelog when updating.

## Update procedure

1. Verify the selected upstream tag, commit, license, and notices directly from MasuRii/pi-tool-display.
2. Stream the selected GitHub source archive directly into a fresh package directory. Do not copy a temporary clone or generated output.
3. Restore this package's peer range, local provenance records, and monorepo installation guidance.
4. Run upstream tests and Pi 0.85.x compatibility tests against a clean local Pi build.
5. Run the combined visual trial with `pi-visual-profile` before changing the compatibility claim.

## Visual trial record

Pi 1.9.1: Miguel signed off the card visual trials, run with `pi-tool-display` and `pi-visual-profile` loaded. They count as the combined visual trial of step 5 for the `>=0.85.0 <1.10.0` compatibility claim. Recorded 2026-12-14 (PI-93).
