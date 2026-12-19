# Publishing Cadre for Windows

`.github/workflows/publish-windows-release.yml` creates the release
`windows-v<version>` in this repository from a build of the private application
repository (`ArthurBrioche/cadre-windows`, workflow "Windows unsigned release
build"). Nobody uploads an installer by hand.

## What you give it

| Input | Where it comes from |
| --- | --- |
| `run_id` | The build run in `cadre-windows` (the number in its URL). |
| `version` | The version that run built, for example `1.1.4`. |
| `installer_sha256` | The installer's SHA-256, printed in that run's summary. |
| `acceptance_run_id` | Only when a later run installed the installer again. Empty otherwise. |
| `allow_unconfirmed_recording` | Only after you have read why the recording check did not pass. |

`<version>.md` in this directory holds the words of the release notes: what
changed for the person who installs it. The workflow adds the hashes, the
acceptance results, the limitations and the source commit from the build's own
records, so those cannot drift from what was built.

## What it refuses

- A run that is not the release workflow, did not succeed, is not on the
  release branch, or is a pull-request rehearsal.
- An installer whose SHA-256 is not the one named, or that its own
  `release-verification.json` does not describe.
- An installer without an acceptance record of that same file: the proof that
  it was installed and opened on a clean runner, with every required check
  passed.
- An installer whose screen recording check on the runner did not pass, unless
  `allow_unconfirmed_recording` is set. A hosted runner cannot always record,
  so this one is a decision, not a rule; read the result first.
- A version that is already published. A published installer is never replaced.

The release is never marked "latest": the Mac app reads its update feed from
the latest release.

## The one secret

`CADRE_BUILD_ARTIFACTS_TOKEN`: a fine-grained token with read-only access to
Actions on `cadre-windows`. It fetches the build's artifacts and does nothing
else. It cannot read code, write anything or publish.

## After publication

The download button on cadre.cam does not move by itself. It follows
`website/windows-release.json` in the site's repository, which is prepared from
the published files and refuses an unsigned installer without the acceptance
record.
