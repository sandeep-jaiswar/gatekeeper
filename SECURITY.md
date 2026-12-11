# Security Policy

## Supported versions

| Version | Supported |
| ------- | --------- |
| 1.x     | yes       |

Security fixes are made on `main` and released as a new 1.x version.

## Reporting a vulnerability

Please **do not** open a public issue for a security problem.

Report it privately through GitHub: open the repository's **Security** tab and choose **Report a
vulnerability**. Include what you found, how to reproduce it, and the output of `gatekeeper doctor`.

You can expect an acknowledgement within a week. Once the problem is confirmed, a fix is prepared and
released, and the report is credited in the release notes unless you prefer otherwise.

## Scope

Relevant reports include, for example:

- a spec, IR file or trace file that makes Gatekeeper run commands or write files outside the directories it
  was given;
- the HTTP adapter leaking secrets (headers, `${env:...}` values) into output or reports;
- a way to make a failing proof or a diverging implementation produce a passing result.

Gatekeeper runs the adapter command you give it (`--sut`) and the tools it installs (elan, Lean, npm). Running
a command you chose is not a vulnerability in Gatekeeper.
