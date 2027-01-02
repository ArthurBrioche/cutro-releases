# Cadre install and activation test

`.github/workflows/install-activation-test.yml` checks the buyer path on fresh
GitHub-hosted machines (macOS 15 on Apple silicon, Windows Server 2025 x64):

1. Follow the download button on https://cadre.cam (or, for a `release` event,
   the new release asset).
2. Prove the file is a published release of this repository: its SHA-256 must
   equal the digest GitHub recorded for a release asset.
3. Mac: check the disk image and the installed app are signed, notarized and
   accepted by Gatekeeper. Windows: install silently, check the `cadre://`
   link is registered, report the Authenticode status.
4. Open Cadre. The local Agent API (`agent-api.json` on Mac,
   `agent-api\connection.json` on Windows) must answer with the expected version, and
   the main window must be up.
5. With the `CADRE_TEST_LICENSE_KEY` and `CADRE_TEST_LICENSE_EMAIL` repository
   secrets set: open `cadre://activate?key=…&email=…` (the link in the
   purchase email), wait until the app reports a live Pro license, then call
   the app's own Deactivate so the test frees its device slot.

## Without repository secrets: the encrypted handshake

A manual run can take the license from its owner without storing it in
GitHub. Start the workflow with `handshake_issue` set to the handshake issue's
number, then, on a machine signed in to `gh` as the owner, run:

```sh
node .github/install-test/handshake-respond.mjs --repo ArthurBrioche/cutro-releases \
  --issue <N> --run <run id> --license /path/to/license.json
```

`license.json` is `{"key": "CADRE-…", "email": "…"}`. Each job posts a
single-use X25519 public key on the issue; the responder answers with the
license sealed to it (HKDF-SHA256 + AES-256-GCM, bound to the run, attempt
and job). The job accepts replies only from the owner, a member or a
collaborator, decrypts in memory, masks the values, and deletes both
comments. The private key never leaves the runner, so the ciphertext is
useless once the job ends.

## Device slots

The two jobs share one concurrency group, so only one runner holds a device
slot at a time. Screenshots are uploaded as artifacts, taken only before
activation and after the slot is freed, because this repository's logs and
artifacts are public. The key and email are masked and never printed.

Run it from the Actions tab ("Cadre install and activation test" → Run
workflow). It also runs on every published release and on pull requests that
change it. The Monday 06:23 UTC run is off since 2 January 2027. To turn it on
again, uncomment `schedule:` in the workflow file. Standard runners cost
nothing in a public repository.

`cadre-probe.mjs` holds the logic (Node 22, no dependencies). It uses only
interfaces the shipped app already has: the Agent API connection file in the
app's user-data folder, and Chromium's DevTools protocol when Cadre is opened
with `--remote-debugging-port`.
